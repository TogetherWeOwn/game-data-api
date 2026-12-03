import { currencyExponent, hundredthsToMinor } from "../../prices/money";
import type { ListingParse, Offer, OfferMeta, PlanEntry, PricedOffer, Region } from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import { DISCOVER_MAX_PAGES, DISCOVER_PAGE_SIZE, DISCOVER_PRODUCT_ID, discoverListingEntry, discoverPageOf } from "./plan";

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
 * Pages in the listing: as reported, else from the product count at the page size the server
 * actually used (`size`, else this page's item count); never fewer than the count needs.
 */
export function discoverPageCount(json: Record<string, unknown>): number {
  const served = typeof json.size === "number" && json.size > 0 ? json.size : Array.isArray(json.content) && json.content.length > 0 ? json.content.length : DISCOVER_PAGE_SIZE;
  const byCount = typeof json.totalElements === "number" ? Math.ceil(json.totalElements / served) : 0;
  return Math.min(DISCOVER_MAX_PAGES, Math.max(byCount, typeof json.totalPages === "number" ? json.totalPages : 0));
}

/** One listing page. Page 0 plans the rest of the sweep from the page count. */
export function parseDiscoverListing(body: string, region: Region, entry: PlanEntry, readAt: number): ListingParse {
  const json = parseJson(body);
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
    const signals = isRecord(item.signals) ? item.signals : {};
    const igdbId = typeof signals.igdbId === "number" && Number.isSafeInteger(signals.igdbId) ? String(signals.igdbId) : undefined;
    const meta: OfferMeta = { title, slug: productId, ...(igdbId ? { igdbId } : {}) };
    if (item.isOutOfStock === true) {
      offers.push({ productId, status: "unavailable", meta });
      continue;
    }
    const offer = discoverOffer(productId, item.pricing, region, meta, readAt);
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

/** The product read's price for the region's country, from the SKU sold there. */
export function parseDiscoverProduct(body: string, productId: string, region: Region, readAt: number): PricedOffer | string {
  const json = parseJson(body);
  const detail = isRecord(json) && isRecord(json.sellableProductDetail) ? json.sellableProductDetail : null;
  if (detail === null || !Array.isArray(detail.skus)) return "unreadable product";
  const country = region.code.toUpperCase();
  const sku = detail.skus.find((candidate) => isRecord(candidate) && Array.isArray(candidate.availableCountries) && candidate.availableCountries.includes(country));
  if (!isRecord(sku)) return `no SKU for ${country}`;
  return discoverOffer(productId, sku.pricing, region, {}, readAt);
}
