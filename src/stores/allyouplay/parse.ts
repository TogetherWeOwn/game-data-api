import { FetchFailure, type Offer, type OfferMeta, type ParseResult, type PlanEntry, type Region } from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import {
  ALLYOUPLAY_PRODUCT_ID,
  HITS_PER_PAGE,
  PAGINATION_LIMIT,
  queryEntries,
  sliceOf,
  sweepSlices,
  type SliceQuery,
  type SweepKind,
} from "./plan";

export interface AllyouplayKey {
  key: string;
  validUntil: number;
}

/** The site's Algolia config: `SecuredApiKey` and its expiry (unix seconds). */
export function parseKeyResponse(body: string): AllyouplayKey {
  const value = parseJson(body);
  if (!isRecord(value)) throw new FetchFailure("allyouplay key response is not JSON", true);
  const key = value.SecuredApiKey;
  if (typeof key !== "string" || !/^[A-Za-z0-9+/=]{40,4000}$/.test(key) || typeof value.SecuredApiKeyValidUntil !== "number") {
    throw new FetchFailure("allyouplay key response without a key", true);
  }
  return { key, validUntil: value.SecuredApiKeyValidUntil };
}

function parseHit(hit: Record<string, unknown>, region: Region): Offer | { productId: string; reason: string } {
  const productId = String(hit.id ?? "");
  if (!ALLYOUPLAY_PRODUCT_ID.test(productId)) return { productId: productId.slice(0, 100) || "?", reason: "bad_id" };
  const categories = Array.isArray(hit.categories) ? hit.categories : [];
  const meta: OfferMeta = {
    kind: hit.isBundle === true || categories.includes("Bundle") ? "bundle" : hit.isDlc === true ? "dlc" : "game",
  };
  if (typeof hit.name === "string" && hit.name.trim()) meta.title = hit.name.trim().slice(0, 512);
  if (typeof hit.seName === "string" && /^[\w-]{1,200}$/.test(hit.seName)) meta.slug = hit.seName;
  if (typeof hit.edition === "string" && hit.edition.trim()) meta.edition = hit.edition.trim().slice(0, 100);

  if (hit.isOutOfStock === true) return { productId, status: "unavailable", meta };
  const prices = isRecord(hit.prices) ? hit.prices : {};
  const price = prices[region.currency];
  // Sellable here, but without its own price in this currency: the site would show a conversion.
  if (price === undefined || price === null) return { productId, status: "no_price", meta };
  if (!isRecord(price) || typeof price.price !== "number" || typeof price.oldPrice !== "number") {
    return { productId, reason: "non_numeric_price" };
  }
  if (price.currencyCode !== region.currency) return { productId, reason: "currency_mismatch" };
  if (price.price <= 0) return { productId, status: "no_price", meta };
  // `hasDiscount` is not per currency (it is set on undiscounted currencies too); the amounts are.
  const discounted = price.oldPrice > price.price;
  const offer = pricedOffer(productId, region.currency, discounted ? price.oldPrice : price.price, discounted ? { major: price.price } : null, meta);
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

/** Reads one page of hits, keeping the first record of a product a page repeats. */
export function parseHits(hits: unknown, region: Region): ParseResult {
  if (!Array.isArray(hits)) throw new FetchFailure("allyouplay result without hits", true);
  const offers = new Map<string, Offer>();
  const rejected: ParseResult["rejected"] = [];
  for (const raw of hits) {
    const parsed = parseHit(isRecord(raw) ? raw : {}, region);
    if ("reason" in parsed) rejected.push(parsed);
    else if (!offers.has(parsed.productId)) offers.set(parsed.productId, parsed);
  }
  return { offers: [...offers.values()], rejected };
}

/**
 * A result must be the page asked for, at the page size the sweep's offsets assume, holding every
 * hit its count says it holds: a short or empty page (a store-side change) would skip products.
 * Fails the read as a block signal, so the runner records it and backs off.
 */
export function checkPage(result: Record<string, unknown>, page: number, name: string): void {
  const nbHits = result.nbHits;
  if (typeof nbHits !== "number" || !Number.isSafeInteger(nbHits) || result.page !== page) {
    throw new FetchFailure(`allyouplay ${name}: not page ${page}`, true);
  }
  // Fixed text and numbers this code computed or validated only: no upstream field reaches the signal.
  if (result.hitsPerPage !== HITS_PER_PAGE) throw new FetchFailure(`allyouplay ${name}: wrong page size`, true);
  const expected = Math.max(0, Math.min(HITS_PER_PAGE, Math.min(nbHits, PAGINATION_LIMIT) - page * HITS_PER_PAGE));
  const hits = Array.isArray(result.hits) ? result.hits.length : -1;
  if (hits !== expected) throw new FetchFailure(`allyouplay ${name} page ${page}: ${hits} hits, expected ${expected}`, true);
}

/**
 * Reads one multi-query response. On the page-0 pass each slice reports its size: its further
 * pages become one `next` request per slice, keyed by the slice (`s<lo>`, at most 19 pages), so a
 * key means the same products from sweep to sweep. A slice over Algolia's 1,000-hit reach is an
 * anomaly. A page that does not hold the hits its slice's count says it holds fails the read.
 */
export function parseQueries(body: string, region: Region, entry: PlanEntry, sweep: SweepKind): ParseResult & { total?: number; next: PlanEntry[] } {
  const sent = JSON.parse(entry.init?.body ?? "{}") as { requests?: { params?: string }[] };
  const apiKey = entry.init?.headers?.["x-algolia-api-key"] ?? "";
  const response = parseJson(body);
  const results = isRecord(response) ? response.results : undefined;
  if (!Array.isArray(sent.requests) || !Array.isArray(results) || results.length !== sent.requests.length) {
    throw new FetchFailure("allyouplay multi-query response does not match its request", true);
  }
  const offers = new Map<string, Offer>();
  const rejected: ParseResult["rejected"] = [];
  const further = new Map<number, SliceQuery[]>();
  let total = 0;
  let firstPass = false;
  results.forEach((result: unknown, index) => {
    const slice = sliceOf(sent.requests![index].params ?? "");
    if (!isRecord(result)) throw new FetchFailure(`allyouplay result ${index} is not a result`, true);
    checkPage(result, slice.page, `slice ${slice.lo}`);
    const nbHits = result.nbHits as number;
    if (slice.page === 0) {
      firstPass = true;
      total += nbHits;
      if (nbHits > PAGINATION_LIMIT) {
        rejected.push({ productId: `slice:${slice.lo}-${slice.hi}`, reason: `over_cap_${nbHits - PAGINATION_LIMIT}_unreachable` });
      }
      const pages = Math.ceil(Math.min(nbHits, PAGINATION_LIMIT) / HITS_PER_PAGE);
      if (pages > 1) further.set(slice.lo, Array.from({ length: pages - 1 }, (_, index) => ({ ...slice, page: index + 1 })));
    }
    const parsed = parseHits(result.hits, region);
    for (const offer of parsed.offers) if (!offers.has(offer.productId)) offers.set(offer.productId, offer);
    rejected.push(...parsed.rejected);
  });
  const next = [...further].flatMap(([lo, pages]) => queryEntries(region, sweep, apiKey, pages, () => `s${lo}`));
  return { offers: [...offers.values()], rejected, next, ...(firstPass ? { total } : {}) };
}

/** The key entry starts a sweep: page 0 of every slice, with the fresh key. */
export function parseKeyEntry(body: string, region: Region, sweep: SweepKind): ParseResult & { next: PlanEntry[] } {
  const { key } = parseKeyResponse(body);
  return { offers: [], rejected: [], next: queryEntries(region, sweep, key, sweepSlices(), (index) => `q${index}`) };
}
