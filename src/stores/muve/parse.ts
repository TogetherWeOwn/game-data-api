import { currencyExponent, decimalTextToMinor } from "../../prices/money";
import type { KnownProduct, ListingParse, Offer, OfferMeta, PlanEntry, PricedOffer, Region } from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import { MUVE_PRODUCT_ID, muveListingEntry, muvePriceEntry } from "./plan";

const MIN_ANSWERED_SHARE = 0.5;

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
 * One listing page (PC games in stock). Its products are priced by a follow-up read of their
 * prices; page 1 also plans the remaining pages from the page count it reports.
 */
export function parseMuveListing(body: string, region: Region, entry: PlanEntry, page: number): ListingParse {
  const json = parseJson(body);
  if (!isRecord(json) || !Array.isArray(json.data)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable listing page" }] };
  }
  // The API falls back to its default channel (PLN, Poland) for a country or currency it refuses.
  if (!regionalMatches(json, region)) return { offers: [], rejected: [{ productId: entry.key, reason: "answered for another region" }] };
  const known: Record<string, KnownProduct> = {};
  const rejected: ListingParse["rejected"] = [];
  for (const item of json.data) {
    if (!isRecord(item) || item.on_stock !== true) continue;
    const sku = typeof item.sku === "string" ? item.sku : "";
    const title = typeof item.name === "string" ? item.name.trim() : "";
    const slug = typeof item.url_key === "string" && /^[a-z0-9-]+$/.test(item.url_key) ? item.url_key : undefined;
    if (!MUVE_PRODUCT_ID.test(sku) || title === "") {
      rejected.push({ productId: sku || entry.key, reason: "product without sku or name" });
      continue;
    }
    known[sku] = { id: sku, title, slug };
  }
  const pagination = isRecord(json.pagination) ? json.pagination : {};
  const next: PlanEntry[] = [];
  if (page === 1 && typeof pagination.pages === "number") {
    for (let later = 2; later <= pagination.pages; later += 1) next.push(muveListingEntry(region, later));
  }
  if (Object.keys(known).length > 0) next.push(muvePriceEntry(region, page, known));
  return { offers: [], rejected, next, total: typeof pagination.count === "number" ? pagination.count : undefined };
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

/** A price read for one listing page's skus. A sku the read leaves out is no longer sold here. */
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
  // A sku left out has no price in this country (the listing shows it without one): 76 of 100
  // answered on the German first page on 2026-12-03, every one in Poland. Fewer than half is a
  // cut answer, not a catalog change, so its missing skus are rejected instead.
  const short = answered.size < Object.keys(known).length * MIN_ANSWERED_SHARE;
  for (const [sku, product] of Object.entries(known)) {
    if (answered.has(sku)) continue;
    if (short) rejected.push({ productId: sku, reason: "prices answered short" });
    else offers.push({ productId: sku, status: "unavailable", meta: meta(product) });
  }
  return { offers, rejected };
}

export function parseMuve(body: string, region: Region, entry: PlanEntry, kind: "page" | "prices", page: number): ListingParse {
  return kind === "page" ? parseMuveListing(body, region, entry, page) : parseMuvePrices(body, region, entry);
}
