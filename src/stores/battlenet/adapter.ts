import { titleHint } from "../catalog-map";
// PRICE-BNET as a GAME-PRICE-CORE ListingAdapter. Wraps the pure plan/parse
// modules; the engine owns fetching, change detection, storage and back-off.
//
// Runs on the home line (fetchStep home_proxy): anonymous currency follows
// host plus IP location, so reads must come from a fixed exit, not from
// Worker fetches at varying Cloudflare locations.

import type {
  CanaryResult,
  ListingAdapter,
  Offer,
  OfferMeta,
  ParseResult,
  PlanEntry,
  Region,
  ResponseClass,
} from "../../prices/types";
import type { FetchRequest, NormalizedOffer } from "../types";
import { classifyBattlenet } from "./block";
import { BNET_PRODUCT_ID, BNET_SLUG, parseBattlenet } from "./parse";
import { isValidMinor } from "../money";
import { bnetRegion, familyRequest, homeRequest } from "./plan";

/** Shop regions (pipeline: Battle.net prices per shop region, not country). */
export const BNET_ADAPTER_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "eu", currency: "EUR" },
  { code: "kr", currency: "KRW" },
  { code: "tw", currency: "TWD" },
];

/** Plain GETs with no `init`, so the home-line collector reads them through
 * page-read as a browser would. */
function toEntry(r: FetchRequest): PlanEntry {
  return { key: r.key, url: r.url };
}

const META_KINDS = new Set(["game", "dlc", "bundle", "edition", "currency"]);

function meta(n: NormalizedOffer): OfferMeta {
  const m: OfferMeta = { title: n.title };
  if (n.slug && BNET_SLUG.test(n.slug)) m.slug = n.slug;
  if (META_KINDS.has(n.kind)) m.kind = n.kind as OfferMeta["kind"];
  if (n.edition) m.edition = n.edition;
  return m;
}

/** Battle.net rarely publishes a sale end, so an absent one stays
 * `undefined` and the engine keeps the stored value for the same sale. */
export function toCoreOffer(n: NormalizedOffer): Offer {
  if (n.isFree) return { productId: n.storeProductId, status: "no_price", meta: meta(n) };
  return {
    productId: n.storeProductId,
    status: "priced",
    currency: n.currency,
    initialMinor: n.basePriceMinor,
    finalMinor: n.priceMinor,
    discountPercent: n.discountPercent,
    saleEndsAt: n.saleEndsAt ? Date.parse(n.saleEndsAt) : undefined,
    meta: meta(n),
  };
}

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };
export const BNET_CANARY_HOME: PlanEntry = toEntry(homeRequest("US"));
/** A HOT family with several real-money editions. */
export const BNET_CANARY_FAMILY: PlanEntry = toEntry(familyRequest("US", "diablo-iv"));
const CANARY_MIN_FAMILIES = 10;
const CANARY_MIN_PRICED = 3;

/**
 * Pipeline §3a canary on the home line: the US shop home (the family list)
 * and the Diablo IV family page. Fails when the home lists too few families,
 * or the family page has too few USD prices or any rejects. Two store calls.
 */
export async function bnetCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const failures: string[] = [];
  const home = bnetAdapter.parseListing(await read(BNET_CANARY_HOME), US, BNET_CANARY_HOME);
  const families = home.next?.length ?? 0;
  if (families < CANARY_MIN_FAMILIES) failures.push(`only ${families} game families on the US shop home`);
  const family = bnetAdapter.parseListing(await read(BNET_CANARY_FAMILY), US, BNET_CANARY_FAMILY);
  const priced = family.offers.filter((o) => o.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced offers on the Diablo IV page`);
  if (family.rejected.length > 0) failures.push(`${family.rejected.length} rejected: ${family.rejected[0].reason}`);
  return { failures, storeCalls: 2, productsChecked: priced.length };
}

/** Last check before the engine: bounded integer amounts, a consistent discount. */
export function validOffer(o: Offer): boolean {
  if (!BNET_PRODUCT_ID.test(o.productId)) return false;
  if (o.status !== "priced") return true;
  const { initialMinor, finalMinor, discountPercent, saleEndsAt } = o;
  if (!isValidMinor(initialMinor) || !isValidMinor(finalMinor) || finalMinor > initialMinor) return false;
  if (!Number.isSafeInteger(discountPercent) || discountPercent < 0 || discountPercent > 100) return false;
  return saleEndsAt == null || Number.isSafeInteger(saleEndsAt);
}

export const bnetAdapter: ListingAdapter = {
  store: "battlenet",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: BNET_ADAPTER_REGIONS,
  /** Blizzard's numeric product id (`productIds` on cards, `productId` on purchase options). */
  productIdPattern: BNET_PRODUCT_ID,
  /** The product page needs its slug; without one, the region's shop home. */
  productUrl: (productId, region, slug) => {
    const r = bnetRegion(region.toUpperCase());
    const base = `https://${r.host}/${r.locale}`;
    return slug && BNET_SLUG.test(slug) && BNET_PRODUCT_ID.test(productId) ? `${base}/product/${slug}?p=${productId}` : base;
  },
  /** Small catalog: the full sweep is the HOT sweep, every 4 h (row PRICE-BNET). */
  sweepEveryMs: 4 * HOUR_MS,
  canary: bnetCanary,
  // Titles are the only evidence (src/stores/catalog-map.ts).
  catalogHint: titleHint,

  /** Full sweep: the shop home lists every game family (~25); each family
   * page is a complete, unpaged listing; multi-product cards (currency tiers,
   * packs, subscription terms) only show a "From" price there, so their
   * product pages follow in the same sweep. */
  listingPlan(region) {
    return [toEntry(homeRequest(region.code.toUpperCase()))];
  },

  parseListing(body, region, entry): ParseResult & { next: PlanEntry[] } {
    const result = parseBattlenet(entry, body);
    const offers: Offer[] = [];
    const rejected: ParseResult["rejected"] = [...(result.rejected ?? [])];
    for (const n of result.offers) {
      const offer = toCoreOffer(n);
      if (n.currency !== region.currency) rejected.push({ productId: n.storeProductId, reason: "currency_mismatch" });
      else if (!validOffer(offer)) rejected.push({ productId: n.storeProductId, reason: "invalid_amount" });
      else offers.push(offer);
    }
    return { offers, rejected, next: result.next.map(toEntry) };
  },

  classify({ status, location, body }): ResponseClass {
    return classifyBattlenet({ status, location, body });
  },
};
