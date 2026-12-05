import { currencyExponent, hundredthsToMinor } from "../../prices/money";
import { FetchFailure, type ListingParse, type Offer, type OfferMeta, type PlanEntry, type PricedOffer, type Region } from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import {
  DISCOVER_MAX_PAGES, DISCOVER_PAGE_SIZE, DISCOVER_PRODUCT_ID, DISCOVER_PRODUCT_UUID,
  discoverListingEntry, discoverPageOf, discoverProductEntry, discoverProductOf,
} from "./plan";

function productUuid(value: unknown): string | undefined {
  return typeof value === "string" && DISCOVER_PRODUCT_UUID.test(value) ? value.toLowerCase() : undefined;
}

/** The store's amounts are hundredths of the major unit (`1399` is €13.99). */
function major(hundredths: unknown, currency: string): number | null {
  const minor = typeof hundredths === "number" ? hundredthsToMinor(hundredths, currency) : null;
  const exponent = currencyExponent(currency);
  return minor === null || exponent === null ? null : minor / 10 ** exponent;
}

function epoch(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

/**
 * A `pricing` object (`price`, `finalPrice`, `promotionEndDate`) as an offer, or why not, read at
 * `readAt`. A discount without an end date is open-ended; one whose end has passed is over.
 */
export function discoverOffer(productId: string, pricing: unknown, region: Region, meta: OfferMeta, readAt: number): PricedOffer | string {
  if (!isRecord(pricing)) return "no pricing";
  if (pricing.currency !== region.currency) return `currency ${String(pricing.currency)} for ${region.currency}`;
  const regular = major(pricing.price, region.currency);
  const final = major(pricing.finalPrice, region.currency);
  if (regular === null || final === null) return "unreadable price";
  const endsAt = epoch(pricing.promotionEndDate);
  // The listing keeps showing a promotion for a while after its end; the product's SKU is back at
  // the regular price by then (15 of 15 checked on 2026-12-03), so an ended promotion is ignored.
  const sale = final < regular && (endsAt === null || endsAt > readAt) ? { major: final, endsAt } : null;
  return pricedOffer(productId, region.currency, regular, sale, meta);
}

/**
 * A listing card as a change signal (`listingIsSignalOnly`), never written: the listing prices every
 * card from the SKU of the reader's IP country, converted to the asked currency by the day's
 * exchange rate, and ignores the region it is asked for (a Worker read the rest-of-world SKU,
 * €13.85 where Germany pays €14.99, 2026-12-03). Its amounts therefore move with exchange rates and
 * say nothing about the German price; the discount and its end are the same on every SKU. The
 * signal is those two, so a sale starting, changing or ending triggers the product read that
 * prices the German SKU. A regular-price change outside a sale shows at the adapter's revalidation.
 */
export function discoverSignal(productId: string, pricing: unknown, region: Region, meta: OfferMeta, readAt: number): PricedOffer | string {
  if (!isRecord(pricing)) return "no pricing";
  if (pricing.currency !== region.currency) return `currency ${String(pricing.currency)} for ${region.currency}`;
  const discount = pricing.discount ?? 0;
  if (typeof discount !== "number" || !Number.isFinite(discount) || discount < 0 || discount > 100) return "unreadable discount";
  const endsAt = epoch(pricing.promotionEndDate);
  // An ended promotion the listing still shows is no sale (see discoverOffer).
  const onSale = discount > 0 && (endsAt === null || endsAt > readAt);
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: 0,
    finalMinor: 0,
    discountPercent: onSale ? Math.round(discount) : 0,
    saleEndsAt: onSale ? endsAt : null,
    meta,
  };
}

/**
 * Pages in the listing: as reported, else from the product count at the page size the server
 * actually used (`size`, else this page's item count); never fewer than the count needs.
 */
export function discoverPageCount(json: Record<string, unknown>): number {
  const served = typeof json.size === "number" && json.size > 0 ? json.size : Array.isArray(json.content) && json.content.length > 0 ? json.content.length : DISCOVER_PAGE_SIZE;
  const byCount = typeof json.totalElements === "number" ? Math.ceil(json.totalElements / served) : 0;
  return Math.min(DISCOVER_MAX_PAGES, Math.max(byCount, typeof json.totalPages === "number" ? json.totalPages : 0));
}

/** The API's answer for an id it does not have: 404 `{"status":404,"message":"No value present"}`. */
export function isNotFound(json: unknown): boolean {
  return isRecord(json) && json.status === 404 && json.message === "No value present" && Object.keys(json).length === 2;
}

/** One listing page of change signals. Page 0 plans the rest of the sweep from the page count. */
export function parseDiscoverListing(body: string, region: Region, entry: PlanEntry, readAt: number): ListingParse {
  const json = parseJson(body);
  // The not-found answer classifyDiscover lets through for product reads: on a listing page it is a
  // broken route (alert, no back-off), as any other 404 is, not a page that failed to parse.
  if (isNotFound(json)) throw new FetchFailure("broken_404", false);
  if (!isRecord(json) || !Array.isArray(json.content)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable listing page" }] };
  }
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  for (const item of json.content) {
    if (!isRecord(item)) continue;
    const productId = typeof item.alias === "string" ? item.alias : "";
    const title = typeof item.name === "string" ? item.name.trim() : "";
    if (!DISCOVER_PRODUCT_ID.test(productId) || title === "") {
      rejected.push({ productId: productId || entry.key, reason: "item without alias or name" });
      continue;
    }
    const uuid = productUuid(item.productId);
    if (uuid === undefined) {
      rejected.push({ productId, reason: "listing item without a product UUID" });
      continue;
    }
    const signals = isRecord(item.signals) ? item.signals : {};
    const igdbId = typeof signals.igdbId === "number" && Number.isSafeInteger(signals.igdbId) ? String(signals.igdbId) : undefined;
    const meta: OfferMeta = { title, slug: productId, productUuid: uuid, ...(igdbId ? { igdbId } : {}) };
    if (item.isOutOfStock === true) {
      offers.push({ productId, status: "unavailable", meta });
      continue;
    }
    const offer = discoverSignal(productId, item.pricing, region, meta, readAt);
    if (typeof offer === "string") rejected.push({ productId, reason: offer });
    else offers.push(offer);
  }
  const { page } = discoverPageOf(entry.key);
  const next: PlanEntry[] = [];
  if (page === 0) {
    for (let later = 1; later < discoverPageCount(json); later += 1) next.push(discoverListingEntry(region, later));
  }
  return { offers, rejected, next, total: typeof json.totalElements === "number" ? json.totalElements : undefined };
}

/** Recover old queue entries by looking up their exact alias in the official listing. */
export async function resolveDiscoverDetail(
  entry: PlanEntry, region: Region, read: (entry: PlanEntry) => Promise<string | null>,
): Promise<PlanEntry> {
  const productId = discoverProductOf(entry, region);
  if (!DISCOVER_PRODUCT_ID.test(productId)) throw new FetchFailure("broken_discover_detail_key", false);
  if (entry.known !== undefined) return entry;

  let pages = 1;
  for (let page = 0; page < pages; page += 1) {
    const json = parseJson((await read(discoverListingEntry(region, page))) ?? "");
    if (!isRecord(json) || !Array.isArray(json.content)) break;
    const matches = json.content.filter((item) => isRecord(item) && item.alias === productId);
    if (matches.length > 0) {
      const uuid = matches.length === 1 ? productUuid(matches[0].productId) : undefined;
      if (uuid !== undefined) return discoverProductEntry(region, productId, uuid);
      break;
    }
    if (page === 0) pages = discoverPageCount(json);
  }
  throw new FetchFailure("broken_discover_detail_identity_unresolved", false);
}

/** The product read's price for the region's country, from the SKU sold there. */
function discoverSkuOffer(detail: Record<string, unknown>, productId: string, region: Region, readAt: number): PricedOffer | string {
  if (!Array.isArray(detail.skus)) return "unreadable product";
  const country = region.code.toUpperCase();
  const sku = detail.skus.find((candidate) => isRecord(candidate) && Array.isArray(candidate.availableCountries) && candidate.availableCountries.includes(country));
  if (!isRecord(sku)) return `no SKU for ${country}`;
  return discoverOffer(productId, sku.pricing, region, { slug: productId }, readAt);
}

/** A product read as the written price (`parseDetail`): the region's SKU, or unavailable when out of stock. */
export function parseDiscoverDetail(body: string, region: Region, entry: PlanEntry, readAt: number): ListingParse {
  const productId = discoverProductOf(entry, region);
  const json = parseJson(body);
  if (isNotFound(json)) return { offers: [], rejected: [{ productId, reason: "unreadable product" }] };
  const detail = isRecord(json) && isRecord(json.sellableProductDetail) ? json.sellableProductDetail : null;
  const uuid = productUuid(detail?.productId);
  // An identity failure must skip all writes, including the withdrawal of a prior confirmation.
  if (detail === null || uuid === undefined) throw new FetchFailure("broken_discover_detail_identity_missing", false);
  if (!DISCOVER_PRODUCT_ID.test(productId) || entry.known?.[uuid]?.id !== productId) {
    throw new FetchFailure("broken_discover_detail_identity_mismatch", false);
  }
  if (detail.isOutOfStock === true) return { offers: [{ productId, status: "unavailable", meta: { slug: productId } }], rejected: [] };
  const offer = discoverSkuOffer(detail, productId, region, readAt);
  return typeof offer === "string" ? { offers: [], rejected: [{ productId, reason: offer }] } : { offers: [offer], rejected: [] };
}
