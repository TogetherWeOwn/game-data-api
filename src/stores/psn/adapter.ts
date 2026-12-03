// PRICE-PSN as a GAME-PRICE-CORE ListingAdapter. Wraps the pure plan/parse
// modules; the engine owns fetching, change detection, storage and back-off.

import type {
  CanaryResult,
  ListingAdapter,
  ListingParse,
  Offer,
  OfferMeta,
  ParseResult,
  PlanEntry,
  Region,
  ResponseClass,
} from "../../prices/types";
import type { FetchRequest, NormalizedOffer, ParseResult as StoreParse } from "../types";
import { FetchFailure } from "../../prices/types";
import { classifyResponse, parseGrid, parseProduct, productUrl, validPageInfo } from "./parse";
import { gridRequest, parseKey, PSN_CATEGORIES, PSN_GRID_MAX_OFFSET, PSN_GRID_MAX_PAGE, PSN_PRODUCT_ID, productRequests, psnRegion } from "./plan";
import { isValidMinor } from "../money";

/** Regions verified live (2026-12-02). */
export const PSN_ADAPTER_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "jp", currency: "JPY" },
  { code: "kr", currency: "KRW" },
];

function toEntry(r: FetchRequest): PlanEntry {
  return { key: r.key, url: r.url, init: { method: r.method ?? "GET", headers: r.headers, body: r.body } };
}

const META_KINDS = new Set(["game", "dlc", "bundle", "edition", "currency"]);

function meta(n: NormalizedOffer): OfferMeta {
  const m: OfferMeta = { title: n.title };
  if (META_KINDS.has(n.kind)) m.kind = n.kind as OfferMeta["kind"];
  if (n.edition) m.edition = n.edition;
  if (n.subscriptions?.length) m.subscriptions = n.subscriptions;
  return m;
}

const toMs = (iso: string | undefined): number | null => (iso ? Date.parse(iso) : null);

/**
 * Grid reads carry no sale end and no member price, so both stay `undefined`
 * (the engine keeps the stored values). Product reads are authoritative: an
 * absent sale end or member price there is an explicit `null`.
 */
export function toCoreOffer(n: NormalizedOffer, fromProduct: boolean): Offer {
  if (n.isFree || n.unpriced) return { productId: n.storeProductId, status: "no_price", meta: meta(n) };
  return {
    productId: n.storeProductId,
    status: "priced",
    currency: n.currency,
    initialMinor: n.basePriceMinor,
    finalMinor: n.priceMinor,
    discountPercent: n.discountPercent,
    saleEndsAt: fromProduct ? toMs(n.saleEndsAt) : undefined,
    member: fromProduct
      ? n.subscriptionPriceMinor !== undefined
        ? { program: n.subscriptionProgram ?? "PS_PLUS", priceMinor: n.subscriptionPriceMinor, endsAt: toMs(n.subscriptionPriceEndsAt) }
        : // A member offer whose amount could not be read: unknown, so the stored one stays.
          n.memberUpsell === "discount"
          ? undefined
          : null
      : // The grid can say "no member price" outright; a member discount's amount needs a product read.
        n.memberUpsell === "none"
        ? null
        : undefined,
    meta: meta(n),
  };
}

/** Last check before the engine: every amount a bounded non-negative integer
 * and the discount consistent with them. */
export function validOffer(o: Offer): boolean {
  if (!PSN_PRODUCT_ID.test(o.productId)) return false;
  if (o.status !== "priced") return true;
  const { initialMinor, finalMinor, discountPercent, saleEndsAt, member } = o;
  if (!isValidMinor(initialMinor) || !isValidMinor(finalMinor) || finalMinor > initialMinor) return false;
  if (!Number.isSafeInteger(discountPercent) || discountPercent < 0 || discountPercent > 100) return false;
  // The stated discount must match the amounts (the store rounds, so within 1 point).
  const implied = initialMinor === 0 ? 0 : Math.round((1 - finalMinor / initialMinor) * 100);
  // Within one point, or within one minor unit of the stated percentage (a 50%
  // sale on €0.25 is €0.12, which is 52%).
  const consistent = Math.abs(implied - discountPercent) <= 1 || Math.abs(finalMinor - initialMinor * (1 - discountPercent / 100)) <= 1;
  if (!consistent || (discountPercent > 0) !== (finalMinor < initialMinor)) return false;
  if (saleEndsAt != null && !Number.isSafeInteger(saleEndsAt)) return false;
  if (member) {
    if (!/^[A-Z_]{1,32}$/.test(member.program) || !isValidMinor(member.priceMinor) || member.priceMinor >= finalMinor) return false;
    if (member.endsAt !== null && !Number.isSafeInteger(member.endsAt)) return false;
  }
  return true;
}

function toCore(
  result: StoreParse,
  region: Region,
  fromProduct: boolean,
): ParseResult & { next: PlanEntry[]; memberCheckIds: string[] } {
  const offers: Offer[] = [];
  const rejected = [...(result.rejected ?? [])];
  const memberCheckIds = new Set<string>();
  for (const n of result.offers) {
    if (n.currency !== region.currency) {
      rejected.push({ productId: n.storeProductId, reason: "currency_mismatch" });
      continue;
    }
    const offer = toCoreOffer(n, fromProduct);
    if (!validOffer(offer)) {
      rejected.push({ productId: n.storeProductId, reason: "invalid_amount" });
      continue;
    }
    offers.push(offer);
    // Every priced grid product the grid does not plainly show without a member
    // upsell: a member discount, or an upsell (catalog tier, another service)
    // that could hide one or replace an earlier one.
    if (!fromProduct && offer.status === "priced" && n.memberUpsell !== "none") memberCheckIds.add(n.storeProductId);
  }
  return { offers, rejected, next: result.next.map(toEntry), memberCheckIds: [...memberCheckIds] };
}

function isDealsPage(entry: PlanEntry): boolean {
  const k = parseKey(entry.key);
  return k.type === "grid" && k.categoryId === PSN_CATEGORIES.allDeals;
}

function listingParse(body: string, region: Region, entry: PlanEntry, withMemberChecks: boolean): ListingParse {
  const json = parseJson(body);
  // A partial answer (GraphQL errors beside data) is not a page we can trust.
  const errors = (json as { errors?: unknown } | null)?.errors;
  if (Array.isArray(errors) && errors.length > 0) throw new FetchFailure("broken_psn_graphql_errors", false);
  const grid = (json as { data?: { categoryGridRetrieve?: { products?: unknown; pageInfo?: unknown } | null } } | null)?.data?.categoryGridRetrieve;
  // The page must be the one asked for, with paging we can trust: otherwise a
  // wrong offset or size would end the sweep early or skip products.
  const info = validPageInfo(grid?.pageInfo);
  const key = parseKey(entry.key);
  if (info === null || key.type !== "grid" || info.offset !== key.offset) {
    throw new FetchFailure("broken_psn_page_info", false);
  }
  const count = Array.isArray(grid?.products) ? Math.min(grid.products.length, PSN_GRID_MAX_PAGE) : 0;
  // "Last page" must be where the total says the listing ends (within the offset cap).
  if (info.isLast && info.offset + count < Math.min(info.totalCount, PSN_GRID_MAX_OFFSET)) {
    throw new FetchFailure("broken_psn_page_info", false);
  }
  if (count === 0 && info.offset > 0 && info.offset >= info.totalCount) {
    // A later page past a listing that shrank since page 1 was read: nothing to
    // write, and no total, so it is not taken for a page whose prices vanished.
    return { offers: [], rejected: [] };
  }
  const { memberCheckIds, ...result } = toCore(parseGrid(entry.key, json), region, false);
  return {
    ...result,
    total: info.totalCount,
    // Member amounts only show on product pages: the daily full sweep re-reads
    // every product its deals grid shows with any upsell other than plain
    // "NONE" (a member discount is about 15–20% of deals, measured
    // 2026-12-03), so an undated member price on a deal is never more than a
    // day stale. A grid showing "NONE" clears it outright. Other grids repeat
    // those products, and the 3 h deals sweep does not ask.
    ...(withMemberChecks && memberCheckIds.length > 0 && isDealsPage(entry) ? { detailIds: memberCheckIds } : {}),
  };
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** HOT sweep: the store's all-deals grid, 6 requests per region at 1000/page. */
export function psnHotPlan(region: Region): PlanEntry[] {
  return [toEntry(gridRequest(region.code, PSN_CATEGORIES.allDeals))];
}

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };
/** The canary reads one 100-product deals page, not a full 1000-product one. */
export const PSN_CANARY_GRID: PlanEntry = toEntry(gridRequest("us", PSN_CATEGORIES.allDeals, 0, { size: 100 }));
const CANARY_MIN_PRICED = 50;

/**
 * Pipeline §3a canary: one listing page (US deals, 100 products) and one HOT
 * product read for the first discounted game on it. Fails when the page has
 * too few priced offers or any rejects, or when the product read disagrees
 * with the grid on the price. Two store calls.
 */
export async function psnCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const failures: string[] = [];
  const listing = psnAdapter.parseListing(await read(PSN_CANARY_GRID), US, PSN_CANARY_GRID);
  const priced = listing.offers.filter((o) => o.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced offers on the US deals page`);
  if (listing.rejected.length > 0) failures.push(`${listing.rejected.length} rejected: ${listing.rejected[0].reason}`);
  const hot = priced.find((o) => o.status === "priced" && o.discountPercent > 0);
  if (!hot || hot.status !== "priced") {
    failures.push("no discounted offer on the US deals page");
    return { failures, storeCalls: 1, productsChecked: priced.length };
  }
  const entry = psnAdapter.detailRequest(hot.productId, US);
  const [detail] = psnAdapter.parseDetail(await read(entry), US, entry).offers;
  if (detail?.status !== "priced") {
    failures.push(`${hot.productId}: product read has no price`);
  } else {
    // Every public price field must agree: a systematic grid/product
    // disagreement would make listing and product reads alternate the stored
    // state, so it fails the canary (store degraded + alert) rather than
    // passing on the final price alone. Live 2026-12-03: 30/30 agreed.
    const g = `${hot.productId} ${hot.currency} ${hot.initialMinor}/${hot.finalMinor} -${hot.discountPercent}%`;
    const d = `${detail.productId} ${detail.currency} ${detail.initialMinor}/${detail.finalMinor} -${detail.discountPercent}%`;
    if (g !== d) failures.push(`grid ${g} != product ${d}`);
  }
  return { failures, storeCalls: 2, productsChecked: priced.length + 1 };
}

export const psnAdapter: ListingAdapter & {
  detailRequest(productId: string, region: Region): PlanEntry;
  parseDetail(body: string, region: Region, entry: PlanEntry): ParseResult;
} = {
  store: "psn",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: PSN_ADAPTER_REGIONS,
  productIdPattern: PSN_PRODUCT_ID,
  productUrl: (productId, region) => productUrl(psnRegion(region), productId),
  /** Full sweep daily (46 requests per region); deals every 3 h (6 per region). */
  sweepEveryMs: 24 * HOUR_MS,
  hotListingPlan: psnHotPlan,
  hotSweepEveryMs: 3 * HOUR_MS,
  canary: psnCanary,

  /** Full sweep, page 1 of each grid; later pages come back as `next`. PS4
   * all-games is over the store's 10k offset cap, so it is read in both sort
   * orders; a product seen on two pages has the same change key, so the
   * second read writes nothing. */
  listingPlan(region) {
    const c = region.code;
    return [
      gridRequest(c, PSN_CATEGORIES.allDeals),
      gridRequest(c, PSN_CATEGORIES.allPs5Games),
      gridRequest(c, PSN_CATEGORIES.allPs4Games, 0, { sort: { name: "productReleaseDate", isAscending: false } }),
      gridRequest(c, PSN_CATEGORIES.allPs4Games, 0, { sort: { name: "productReleaseDate", isAscending: true } }),
      gridRequest(c, PSN_CATEGORIES.addOns),
    ].map(toEntry);
  },

  parseListing: (body, region, entry) => listingParse(body, region, entry, true),
  parseHotListing: (body, region, entry) => listingParse(body, region, entry, false),

  /** One product read per new or changed product (sale end, member price, PS Plus catalog). */
  detailRequest(productId, region) {
    return toEntry(productRequests(region.code, [productId])[0]);
  },

  detailKeyPrefix: "psn:product:",

  parseDetail(body, region, entry) {
    const { offers, rejected } = toCore(parseProduct(entry.key, parseJson(body), {}, Date.now()), region, true);
    if (offers.length === 0 && rejected.length === 0) {
      rejected.push({ productId: entry.key.split(":").slice(3).join(":"), reason: "no_outright_price" });
    }
    return { offers, rejected };
  },

  classify({ status, location, body }): ResponseClass {
    return classifyResponse(status, body, location ?? undefined);
  },
};
