import { currencyExponent } from "../../prices/money";
import type { KnownProduct, ListingParse, Offer, OfferMeta, PlanEntry, PricedOffer, Region } from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import { FORTUNA_BATCH, FORTUNA_PRODUCT_ID, fortunaIndexEntry, fortunaPriceEntry } from "./plan";

const KINDS: Readonly<Record<string, OfferMeta["kind"]>> = { base_game: "game", edition: "edition", dlc: "dlc" };

/**
 * The amount the storefront shows: a sale price is stored unrounded (34.99 at 10% off is
 * 31.491), and the page formats it with Intl to the currency's decimals (31.49), flooring
 * zero-decimal currencies. Returned in major units of exactly that precision.
 */
export function fortunaShownMajor(amount: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isFinite(amount) || amount < 0) return null;
  const scale = 10 ** exponent;
  const minor = exponent === 0 ? Math.floor(amount + 1e-6) : Math.round(amount * scale);
  return minor / scale;
}

/**
 * One Algolia page of the catalog. Products out of stock are unavailable everywhere; the rest go to
 * price batches, keyed by title because that is how the store's batch answers. Two products
 * sharing a title cannot be told apart there, so both are rejected.
 */
export function parseFortunaIndex(body: string, region: Region, entry: PlanEntry): ListingParse {
  const json = parseJson(body);
  if (!isRecord(json) || !Array.isArray(json.hits)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable catalog index" }] };
  }
  const page = typeof json.page === "number" ? json.page : 0;
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const byTitle = new Map<string, KnownProduct[]>();
  for (const hit of json.hits) {
    if (!isRecord(hit) || hit.is_active === false) continue;
    const slug = typeof hit.slug === "string" ? hit.slug : "";
    const title = typeof hit.title === "string" ? hit.title.trim() : "";
    if (!FORTUNA_PRODUCT_ID.test(slug) || title === "") {
      rejected.push({ productId: slug || entry.key, reason: "hit without slug or title" });
      continue;
    }
    const product: KnownProduct = { id: slug, title, slug, kind: KINDS[String(hit.product_category)] };
    if (hit.in_stock !== true) {
      offers.push({ productId: slug, status: "unavailable", meta: meta(product) });
      continue;
    }
    byTitle.set(title, [...(byTitle.get(title) ?? []), product]);
  }
  const known: [string, KnownProduct][] = [];
  for (const [title, products] of byTitle) {
    if (products.length === 1) known.push([title, products[0]]);
    else for (const product of products) rejected.push({ productId: product.id, reason: `title shared by ${products.length} products` });
  }
  const next: PlanEntry[] = [];
  if (typeof json.nbPages === "number" && page + 1 < json.nbPages) next.push(fortunaIndexEntry(region, page + 1));
  for (let start = 0; start < known.length; start += FORTUNA_BATCH) {
    next.push(fortunaPriceEntry(region, page, start / FORTUNA_BATCH, Object.fromEntries(known.slice(start, start + FORTUNA_BATCH))));
  }
  return { offers, rejected, next, total: typeof json.nbHits === "number" ? json.nbHits : undefined };
}

function meta(product: KnownProduct): OfferMeta {
  return { title: product.title, slug: product.slug, ...(product.kind ? { kind: product.kind } : {}) };
}

/** One store price record (`/api/pricing/batch`, `/api/pricing/product-price`) as an offer. */
export function fortunaOffer(record: Record<string, unknown>, product: KnownProduct, region: Region): PricedOffer | string {
  if (record.currency_code !== region.currency) return `currency ${String(record.currency_code)} for ${region.currency}`;
  const base = typeof record.base_srp === "number" ? fortunaShownMajor(record.base_srp, region.currency) : null;
  if (base === null || base <= 0) return "missing base price";
  const discounted = record.discounted_srp;
  const onSale = typeof record.discount_rate === "number" && record.discount_rate > 0 && typeof discounted === "number";
  const sale = onSale ? fortunaShownMajor(discounted, region.currency) : null;
  if (onSale && sale === null) return "unreadable sale price";
  // The batch names no sale end; the engine keeps one another read recorded.
  return pricedOffer(product.id, region.currency, base, sale === null ? null : { major: sale }, meta(product));
}

/**
 * A price batch. Titles asked for but not answered are not sold in this country. The store
 * answers each title with its own spelling, so an answer for a title not asked is ignored.
 */
export function parseFortunaPrices(body: string, region: Region, entry: PlanEntry): ListingParse {
  const json = parseJson(body);
  const known = entry.known ?? {};
  if (!Array.isArray(json)) return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable price batch" }] };
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const answered = new Set<string>();
  for (const record of json) {
    if (!isRecord(record) || typeof record.product_title !== "string") continue;
    const product = Object.hasOwn(known, record.product_title) ? known[record.product_title] : undefined;
    if (product === undefined || answered.has(record.product_title)) continue;
    answered.add(record.product_title);
    const offer = fortunaOffer(record, product, region);
    if (typeof offer === "string") rejected.push({ productId: product.id, reason: offer });
    else offers.push(offer);
  }
  // A title left out is not sold in this country (Canada answered under half of some batches on
  // 2026-12-03). An empty answer to a non-empty batch says nothing, so its titles are rejected.
  const empty = answered.size === 0 && Object.keys(known).length > 0;
  for (const [title, product] of Object.entries(known)) {
    if (answered.has(title)) continue;
    if (empty) rejected.push({ productId: product.id, reason: "batch answered empty" });
    else offers.push({ productId: product.id, status: "unavailable", meta: meta(product) });
  }
  return { offers, rejected };
}
