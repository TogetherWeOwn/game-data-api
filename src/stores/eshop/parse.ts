import { FetchFailure, type Offer, type OfferMeta, type ParseResult } from "../../prices/types";
import { editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import { ALGOLIA_HITS_CAP, sliceFromFilters, splitSlice, type EshopRegion, type Slice } from "./plan";

type OfferKind = NonNullable<OfferMeta["kind"]>;

const NSUID = /^7\d{13}$/;

function metaFor(title: string, kind: OfferKind): OfferMeta {
  const meta: OfferMeta = { title, kind };
  const edition = editionFromTitle(title);
  if (edition !== undefined) {
    meta.edition = edition;
  }
  return meta;
}

function isoTime(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

export interface AlgoliaPage extends ParseResult {
  /** Slices that hit the 1,000-hit cap, split for the same sweep. Their capped hits are kept. */
  next: Slice[];
}

/**
 * A multi-query response from Nintendo's Algolia store index. Each result's slice is recovered
 * from the `filters` Algolia echoes back, so an overflowing slice can be split without the
 * request in hand. A discount counts only between its start and end (`now`).
 *
 * Coverage is checked per result: a result with fewer hits than it reports (up to the cap) throws
 * a retryable failure, and an overflow no facet can split throws a `broken_` failure, so an
 * incomplete slice is never recorded as a successful read.
 */
export function parseAlgoliaResults(
  body: string,
  region: EshopRegion,
  now: number,
  /** The `filters` of each query the request sent, in order; every one must come back. */
  requested?: readonly string[],
): AlgoliaPage {
  const page: AlgoliaPage = { offers: [], rejected: [], next: [] };
  const json = parseJson(body);
  const results = isRecord(json) ? json.results : undefined;
  if (!Array.isArray(results)) {
    page.rejected.push({ productId: "*", reason: "malformed_body" });
    return page;
  }
  if (requested !== undefined) {
    const echoed = results.map((result) =>
      isRecord(result) && typeof result.params === "string" ? new URLSearchParams(result.params).get("filters") : null,
    );
    if (echoed.length !== requested.length || echoed.some((filters, i) => filters !== requested[i])) {
      // A missing or reordered subquery would leave slices unread while the request succeeds.
      throw new FetchFailure("short_result", false);
    }
  }

  for (const result of results) {
    if (!isRecord(result) || !Array.isArray(result.hits) || !Number.isSafeInteger(result.nbHits) || (result.nbHits as number) < 0) {
      throw new FetchFailure("broken_algolia_result", false);
    }
    const nbHits = result.nbHits as number;
    if (result.hits.length < Math.min(nbHits, ALGOLIA_HITS_CAP)) {
      throw new FetchFailure("short_result", false);
    }
    if (nbHits > result.hits.length) {
      const filters = typeof result.params === "string" ? new URLSearchParams(result.params).get("filters") : null;
      const slice = filters === null ? null : sliceFromFilters(filters);
      const children = slice === null ? null : splitSlice(slice);
      if (children === null) {
        throw new FetchFailure("broken_slice_overflow", false);
      }
      page.next.push(...children);
    }
    for (const hit of result.hits) {
      if (!isRecord(hit)) {
        page.rejected.push({ productId: "?", reason: "malformed_hit" });
        continue;
      }
      const productId = typeof hit.nsuid === "string" ? hit.nsuid : "";
      if (!NSUID.test(productId)) {
        page.rejected.push({ productId: productId || "?", reason: "bad_nsuid" });
        continue;
      }
      const outcome = parseAlgoliaHit(productId, hit, region, now);
      if (typeof outcome === "string") {
        page.rejected.push({ productId, reason: outcome });
      } else {
        page.offers.push(outcome);
      }
    }
  }
  return page;
}

function algoliaKind(dlcType: unknown): OfferKind {
  if (dlcType === "Individual") {
    return "dlc";
  }
  return dlcType === "Bundle" || dlcType === "ROM Bundle" ? "bundle" : "game";
}

function parseAlgoliaHit(productId: string, hit: Record<string, unknown>, region: EshopRegion, now: number): Offer | string {
  const title = typeof hit.title === "string" ? hit.title : "";
  const meta = metaFor(title, algoliaKind(hit.dlcType));
  const details = hit.eshopDetails;
  if (!isRecord(details)) {
    return { productId, status: "no_price", meta };
  }
  if (details.isPurchasable === false) {
    return { productId, status: "unavailable", meta };
  }
  const { regularPrice: regular, discountPrice: discount, currency } = details;
  if (regular === null || regular === undefined) {
    return { productId, status: "no_price", meta };
  }
  if (currency !== region.currency) {
    return "currency_mismatch";
  }
  if (typeof regular !== "number" || (discount !== null && discount !== undefined && typeof discount !== "number")) {
    return "non_numeric_price";
  }
  if (regular === 0) {
    return { productId, status: "no_price", meta };
  }
  const start = isoTime(details.discountPriceStart);
  const end = isoTime(details.discountPriceEnd);
  // A date that is present but unreadable could hide an expired sale: reject rather than guess.
  if ((details.discountPriceStart != null && start === null) || (details.discountPriceEnd != null && end === null)) {
    return "bad_sale_date";
  }
  const active = typeof discount === "number" && (start === null || start <= now) && (end === null || end > now);
  return pricedOffer(productId, region.currency, regular, active ? { major: discount, endsAt: end } : null, meta);
}

export interface SolrPage extends ParseResult {
  /** `numFound` for the query, used to plan the remaining pages. */
  total?: number;
  /** Docs on this page before filtering (physical-only and deferred docs included). */
  rawDocs: number;
  /** nsuids from docs whose price cannot be trusted; price them through priceApiPlan. */
  deferred: string[];
}

/**
 * One page of Nintendo Europe's Solr index. Docs without an nsuid are physical-only listings with
 * nothing to buy on the eShop; they are skipped, not counted as anomalies. The index has no sale
 * end date (see priceApiPlan).
 *
 * A doc with several nsuids (a game plus its upgrade pack or bundle, ~1.3% of docs on 2026-12-02)
 * carries one price for the group, not for any one nsuid: Mario Kart 8 Deluxe reads £72.48, and
 * some read a regular price of 0 next to a discounted one. Those nsuids are deferred to the price
 * API instead of being priced from the doc.
 *
 * With `expected` (the start and page size the request asked for), the page is checked before
 * filtering: a wrong start or fewer docs than `numFound` leaves for this page throws a retryable
 * failure, so a short page can never shift the following pages or drop docs.
 */
export function parseSolrPage(body: string, region: EshopRegion, expected?: { start: number; rows: number }): SolrPage {
  const page: SolrPage = { offers: [], rejected: [], deferred: [], rawDocs: 0 };
  const json = parseJson(body);
  const response = isRecord(json) ? json.response : undefined;
  if (!isRecord(response) || !Array.isArray(response.docs) || !Number.isSafeInteger(response.numFound)) {
    page.rejected.push({ productId: "*", reason: "malformed_body" });
    return page;
  }
  const numFound = response.numFound as number;
  page.total = numFound;
  page.rawDocs = response.docs.length;
  if (expected !== undefined) {
    const owed = Math.max(0, Math.min(expected.rows, numFound - expected.start));
    if (response.start !== expected.start || response.docs.length !== owed) {
      throw new FetchFailure("short_page", false);
    }
  }
  for (const doc of response.docs) {
    if (!isRecord(doc)) {
      page.rejected.push({ productId: "?", reason: "malformed_doc" });
      continue;
    }
    const ids = Array.isArray(doc.nsuid_txt) ? doc.nsuid_txt : [];
    const nsuids = ids.filter((id): id is string => typeof id === "string" && NSUID.test(id));
    // Counted before validation: a group doc with one malformed id is still a group price.
    if (ids.length > 1) {
      page.deferred.push(...nsuids);
      continue;
    }
    const nsuid = nsuids[0];
    if (nsuid === undefined) {
      continue;
    }
    const outcome = parseSolrDoc(nsuid, doc, region);
    if (typeof outcome === "string") {
      page.rejected.push({ productId: nsuid, reason: outcome });
    } else {
      page.offers.push(outcome);
    }
  }
  return page;
}

function parseSolrDoc(productId: string, doc: Record<string, unknown>, region: EshopRegion): Offer | string {
  const title = typeof doc.title === "string" ? doc.title : "";
  const meta = metaFor(title, doc.type === "DLC" ? "dlc" : "game");
  const { price_regular_f: regular, price_discounted_f: discounted, price_has_discount_b: hasDiscount } = doc;
  if (regular === undefined || regular === null) {
    return { productId, status: "no_price", meta };
  }
  if (typeof regular !== "number") {
    return "non_numeric_price";
  }
  if (regular === 0) {
    return { productId, status: "no_price", meta };
  }
  if (hasDiscount === true && typeof discounted !== "number") {
    return "non_numeric_price";
  }
  // No end date in this index: left out so the end the price API recorded for the sale is kept.
  const sale = hasDiscount === true && typeof discounted === "number" ? { major: discounted } : null;
  return pricedOffer(productId, region.currency, regular, sale, meta);
}

/**
 * Nintendo's price API (`api.ec.nintendo.com/v1/price`), read through the home line. page-read's
 * browser tier can hand back the JSON inside the viewer's `<pre>`, so the body is unwrapped first.
 */
export function parsePriceApi(body: string, region: EshopRegion, now: number, requested: readonly string[]): ParseResult {
  const result: ParseResult = { offers: [], rejected: [] };
  const pre = body.trimStart().startsWith("<") ? /<pre(?=[\s>])/i.exec(body) : null;
  const start = pre === null ? -1 : body.indexOf(">", pre.index + pre[0].length);
  const close = /<\/pre>/gi;
  close.lastIndex = start + 1;
  const end = start === -1 ? -1 : close.exec(body)?.index ?? -1;
  const json = parseJson(end === -1 ? body : decodeEntities(body.slice(start + 1, end)));
  if (!isRecord(json) || !Array.isArray(json.prices)) {
    result.rejected.push({ productId: "*", reason: "malformed_body" });
    return result;
  }
  if (region.source !== "solr" || json.country !== region.country || json.personalized !== false) {
    result.rejected.push({ productId: "*", reason: "wrong_price_market" });
    return result;
  }
  const expected = new Set(requested);
  const byId = new Map<string, Record<string, unknown> | null>();
  for (const entry of json.prices) {
    if (!isRecord(entry) || (typeof entry.title_id !== "number" && typeof entry.title_id !== "string")) {
      continue;
    }
    const productId = String(entry.title_id);
    if (expected.has(productId)) byId.set(productId, byId.has(productId) ? null : entry);
  }
  for (const [productId, entry] of byId) {
    if (entry === null) {
      result.rejected.push({ productId, reason: "duplicate_id" });
      continue;
    }
    const status = entry.sales_status;
    if (status === "not_found" || status === "unreleased" || status === "sales_termination") {
      result.offers.push({ productId, status: "unavailable" });
      continue;
    }
    if (status !== "onsale" && status !== "preorder") {
      result.rejected.push({ productId, reason: "unknown_sales_status" });
      continue;
    }
    const regular = isRecord(entry.regular_price) ? entry.regular_price : undefined;
    if ((entry.regular_price != null && regular === undefined) || (entry.discount_price != null && !isRecord(entry.discount_price))) {
      result.rejected.push({ productId, reason: "malformed_price" });
      continue;
    }
    if (regular === undefined) {
      result.offers.push({ productId, status: "no_price" });
      continue;
    }
    if (regular.currency !== region.currency) {
      result.rejected.push({ productId, reason: "currency_mismatch" });
      continue;
    }
    const discount = isRecord(entry.discount_price) ? entry.discount_price : undefined;
    if (discount !== undefined && discount.currency !== region.currency) {
      result.rejected.push({ productId, reason: "currency_mismatch" });
      continue;
    }
    const regularMajor = rawPrice(regular.raw_value);
    const discountMajor = discount === undefined ? 0 : rawPrice(discount.raw_value);
    const start = discount ? isoTime(discount.start_datetime) : null;
    const end = discount ? isoTime(discount.end_datetime) : null;
    // A date that is present but unreadable could hide an expired sale: reject rather than guess.
    if (discount !== undefined && ((discount.start_datetime != null && start === null) || (discount.end_datetime != null && end === null))) {
      result.rejected.push({ productId, reason: "bad_sale_date" });
      continue;
    }
    const active = discount !== undefined && (start === null || start <= now) && (end === null || end > now);
    const sale = active ? { major: discountMajor, endsAt: end } : null;
    if (!Number.isFinite(regularMajor) || !Number.isFinite(discountMajor)) {
      result.rejected.push({ productId, reason: "non_numeric_price" });
      continue;
    }
    if (regularMajor === 0) {
      result.offers.push({ productId, status: "no_price" });
      continue;
    }
    const offer = pricedOffer(productId, region.currency, regularMajor, sale, {});
    if (typeof offer === "string") {
      result.rejected.push({ productId, reason: offer });
    } else {
      delete offer.meta;
      result.offers.push(offer);
    }
  }
  return result;
}

function rawPrice(value: unknown): number {
  return typeof value === "string" && /^\d{1,8}(?:\.\d{1,2})?$/.test(value) ? Number(value) : NaN;
}

function decodeEntities(text: string): string {
  return text.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}
