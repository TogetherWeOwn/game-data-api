import { currencyExponent, decimalTextToMinor } from "../../prices/money";
import type { KnownProduct, ListingParse, Offer, OfferMeta, PlanEntry, PricedOffer, Region } from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import { MUVE_PRODUCT_ID, muveListingEntry, muvePriceEntry } from "./plan";

/** The store's decimal text ("27.99") in major units, exactly or not at all. */
function major(text: unknown, currency: string): number | null {
  const minor = typeof text === "string" ? decimalTextToMinor(text, currency) : null;
  const exponent = currencyExponent(currency);
  return minor === null || exponent === null ? null : minor / 10 ** exponent;
}

function meta(product: KnownProduct): OfferMeta {
  return { title: product.title, slug: product.slug };
}

function regionalMatches(json: Record<string, unknown>, region: Region): boolean {
  const regional = isRecord(json.meta) && isRecord(json.meta.regional) ? json.meta.regional : {};
  return regional.currency === region.currency && regional.country === region.code.toUpperCase();
}

/**
 * One listing page (PC games in stock). A product it shows without a final price ("None") is not
 * sold in this country; the rest are priced by a follow-up read of their prices. Page 1 also plans
 * the remaining pages from the page count it reports. `listed` is the store's count for the canary:
 * not a `total`, because this page may hold no offer of its own.
 */
export function parseMuveListing(body: string, region: Region, entry: PlanEntry, page: number): ListingParse & { listed?: number } {
  const json = parseJson(body);
  if (!isRecord(json) || !Array.isArray(json.data)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable listing page" }] };
  }
  // The API falls back to its default channel (PLN, Poland) for a country or currency it refuses.
  if (!regionalMatches(json, region)) return { offers: [], rejected: [{ productId: entry.key, reason: "answered for another region" }] };
  const known: Record<string, KnownProduct> = {};
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const pagination = isRecord(json.pagination) ? json.pagination : {};
  if (json.data.length === 0 && typeof pagination.pages === "number" && page <= pagination.pages) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "empty page of a listed catalog" }] };
  }
  for (const item of json.data) {
    if (!isRecord(item) || item.on_stock !== true) continue;
    const sku = typeof item.sku === "string" ? item.sku : "";
    // No sku: nothing to price it by. Not a rejection: the runner would count it against a page
    // that prices nothing itself and back the store off. A missing name only costs the title.
    if (!MUVE_PRODUCT_ID.test(sku)) continue;
    const title = typeof item.name === "string" && item.name.trim() !== "" ? item.name.trim() : undefined;
    const slug = typeof item.url_key === "string" && /^[a-z0-9-]+$/.test(item.url_key) ? item.url_key : undefined;
    const product: KnownProduct = { id: sku, title, slug };
    // The store writes "None" (or null) where a product has no price in this country; anything
    // else, readable or not, is left to the price read.
    if (item.final_price === "None" || item.final_price === null) offers.push({ productId: sku, status: "unavailable", meta: meta(product) });
    else known[sku] = product;
  }
  const next: PlanEntry[] = [];
  if (page === 1 && typeof pagination.pages === "number") {
    for (let later = 2; later <= pagination.pages; later += 1) next.push(muveListingEntry(region, later));
  }
  if (Object.keys(known).length > 0) next.push(muvePriceEntry(region, page, known));
  return { offers, rejected, next, listed: typeof pagination.count === "number" ? pagination.count : undefined };
}

/** One sku's price record as an offer, or why not. */
export function muveOffer(record: Record<string, unknown>, product: KnownProduct, region: Region): PricedOffer | string {
  if (record.is_range === true) return "price range";
  const regular = major(record.price, region.currency);
  if (regular === null || regular <= 0) return "unreadable price";
  if (record.has_special_price !== true) return pricedOffer(product.id, region.currency, regular, null, meta(product));
  const special = major(record.special_price, region.currency);
  if (special === null) return "unreadable special price";
  const ends = typeof record.special_to_date === "string" ? Date.parse(record.special_to_date.replace(" ", "T")) : Number.NaN;
  return pricedOffer(product.id, region.currency, regular, { major: special, endsAt: Number.isNaN(ends) ? null : ends }, meta(product));
}

/**
 * A price read for one listing page's priced skus. The listing showed each with a price, so one
 * the read leaves out is a cut answer, not a product gone: it is rejected, not marked unavailable.
 */
export function parseMuvePrices(body: string, region: Region, entry: PlanEntry): ListingParse {
  const json = parseJson(body);
  const known = entry.known ?? {};
  if (!isRecord(json) || !Array.isArray(json.data)) return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable prices" }] };
  if (!regionalMatches(json, region)) return { offers: [], rejected: [{ productId: entry.key, reason: "answered for another region" }] };
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const answered = new Set<string>();
  for (const record of json.data) {
    if (!isRecord(record) || typeof record.sku !== "string" || !Object.hasOwn(known, record.sku) || answered.has(record.sku)) continue;
    answered.add(record.sku);
    const offer = muveOffer(record, known[record.sku], region);
    if (typeof offer === "string") rejected.push({ productId: record.sku, reason: offer });
    else offers.push(offer);
  }
  for (const sku of Object.keys(known)) if (!answered.has(sku)) rejected.push({ productId: sku, reason: "left out of the price answer" });
  return { offers, rejected };
}

export function parseMuve(body: string, region: Region, entry: PlanEntry, kind: "page" | "prices", page: number): ListingParse {
  return kind === "page" ? parseMuveListing(body, region, entry, page) : parseMuvePrices(body, region, entry);
}
