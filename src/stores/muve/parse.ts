import {
  currencyExponent,
  decimalTextToMinor,
  majorToMinor,
  readDecimalPrice,
} from "../../prices/money";
import type {
  KnownProduct,
  ListingParse,
  Offer,
  OfferMeta,
  PlanEntry,
  PricedOffer,
  Region,
} from "../../prices/types";
import { alwaysFreeOffer, isRecord, parseJson, pricedOffer, readSaleFlag } from "../shared";
import { MUVE_PRODUCT_ID, muveListingEntry, muvePriceEntry } from "./plan";

function meta(product: KnownProduct): OfferMeta {
  return { title: product.title, slug: product.slug };
}

function regionalMatches(json: Record<string, unknown>, region: Region): boolean {
  const regional = isRecord(json.meta) && isRecord(json.meta.regional) ? json.meta.regional : {};
  return regional.currency === region.currency && regional.country === region.code.toUpperCase();
}

export function parseMuveListing(
  body: string,
  region: Region,
  entry: PlanEntry,
  page: number,
): ListingParse & { listed?: number; shown?: { sku: string; minor: number }[] } {
  const json = parseJson(body);
  if (!isRecord(json) || !Array.isArray(json.data)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable listing page" }] };
  }
  // The API falls back to its default channel (PLN, Poland) for a country or currency it refuses.
  if (!regionalMatches(json, region))
    return {
      offers: [],
      rejected: [{ productId: entry.key, reason: "answered for another region" }],
    };
  const known: Record<string, KnownProduct> = {};
  const shown: { sku: string; minor: number }[] = [];
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const pagination = isRecord(json.pagination) ? json.pagination : {};
  if (json.data.length === 0 && typeof pagination.pages === "number" && page <= pagination.pages) {
    return {
      offers: [],
      rejected: [{ productId: entry.key, reason: "empty page of a listed catalog" }],
    };
  }
  for (const item of json.data) {
    if (!isRecord(item) || item.on_stock !== true) continue;
    const sku = typeof item.sku === "string" ? item.sku : "";
    if (!MUVE_PRODUCT_ID.test(sku)) continue;
    const title =
      typeof item.name === "string" && item.name.trim() !== "" ? item.name.trim() : undefined;
    const slug =
      typeof item.url_key === "string" && /^[a-z0-9-]+$/.test(item.url_key)
        ? item.url_key
        : undefined;
    const product: KnownProduct = { id: sku, title, slug };
    // The store writes "None" (or null) where a product has no price in this country; anything
    // else, readable or not, is left to the price read.
    if (item.final_price === "None" || item.final_price === null)
      offers.push({ productId: sku, status: "unavailable", meta: meta(product) });
    else {
      const price = item.final_price;
      const minor =
        typeof price === "string"
          ? decimalTextToMinor(price, region.currency)
          : typeof price === "number"
            ? majorToMinor(price, region.currency)
            : null;
      known[sku] = minor === 0 ? { ...product, free: true } : product;
      if (minor !== null) shown.push({ sku, minor });
    }
  }
  const next: PlanEntry[] = [];
  if (page === 1 && typeof pagination.pages === "number") {
    for (let later = 2; later <= pagination.pages; later += 1)
      next.push(muveListingEntry(region, later));
  }
  if (Object.keys(known).length > 0) next.push(muvePriceEntry(region, page, known));
  return {
    offers,
    rejected,
    next,
    shown,
    listed: typeof pagination.count === "number" ? pagination.count : undefined,
  };
}

export function muveOffer(
  record: Record<string, unknown>,
  product: KnownProduct,
  region: Region,
): PricedOffer | string {
  if (record.is_range === true) return "price range";
  const regular = readDecimalPrice(record.price, region.currency);
  const exponent = currencyExponent(region.currency);
  if (regular.kind !== "reported" || exponent === null) return "unreadable price";
  const scale = 10 ** exponent;
  const onSale = readSaleFlag(record.has_special_price, record.special_price);
  if (onSale === undefined) return "unreadable sale flag";
  if (regular.value === 0) {
    // A game that is always free has no discount to state, so the listing has to show zero too.
    return !onSale && product.free === true
      ? alwaysFreeOffer(product.id, region.currency, meta(product))
      : "unconfirmed_free_price";
  }
  if (!onSale)
    return pricedOffer(product.id, region.currency, regular.value / scale, null, meta(product));
  const special = readDecimalPrice(record.special_price, region.currency);
  if (special.kind !== "reported") return "unreadable special price";
  const ends =
    typeof record.special_to_date === "string"
      ? Date.parse(record.special_to_date.replace(" ", "T"))
      : Number.NaN;
  return pricedOffer(
    product.id,
    region.currency,
    regular.value / scale,
    { major: special.value / scale, endsAt: Number.isNaN(ends) ? null : ends },
    meta(product),
    { allowFree: record.promo_badge === "100%" },
  );
}

export function parseMuvePrices(body: string, region: Region, entry: PlanEntry): ListingParse {
  const json = parseJson(body);
  const known = entry.known ?? {};
  if (!isRecord(json) || !Array.isArray(json.data))
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable prices" }] };
  if (!regionalMatches(json, region))
    return {
      offers: [],
      rejected: [{ productId: entry.key, reason: "answered for another region" }],
    };
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const answered = new Set<string>();
  for (const record of json.data) {
    if (
      !isRecord(record) ||
      typeof record.sku !== "string" ||
      !Object.hasOwn(known, record.sku) ||
      answered.has(record.sku)
    )
      continue;
    answered.add(record.sku);
    const offer = muveOffer(record, known[record.sku], region);
    if (typeof offer === "string") rejected.push({ productId: record.sku, reason: offer });
    else offers.push(offer);
  }
  for (const sku of Object.keys(known))
    if (!answered.has(sku))
      rejected.push({ productId: sku, reason: "left out of the price answer" });
  return { offers, rejected };
}

export function parseMuve(
  body: string,
  region: Region,
  entry: PlanEntry,
  kind: "page" | "prices",
  page: number,
): ListingParse {
  return kind === "page"
    ? parseMuveListing(body, region, entry, page)
    : parseMuvePrices(body, region, entry);
}
