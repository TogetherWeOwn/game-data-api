import { majorToMinor } from "../../prices/money";
import type { Offer, OfferMeta, ParseResult, PlanEntry, Region } from "../../prices/types";
import {
  FANATICAL_PRODUCT_ID,
  FANATICAL_TYPES,
  PAGINATION_LIMIT,
  queryEntries,
  sliceOf,
  type FanaticalType,
  type SweepKind,
} from "./plan";

/**
 * Placeholder full prices the index carries for a currency a product is not sold in (CAD 999,
 * AUD 999, CAD 999.99, GBP 999 on games and DLC, measured 2026-12-03). Only these exact values
 * mean "not sold here": bundles list real values above them (CAD 1582.20 at 99% off).
 */
const NOT_SOLD_PLACEHOLDERS: readonly number[] = [999, 999.99];

/** A sale end further out than this is the index's "no end" value (year 3000), not a date. */
const LATEST_SALE_END_S = 4_102_444_800;

export interface FanaticalKey {
  key: string;
  validUntil: number;
}

export function parseKeyResponse(body: string): FanaticalKey {
  const value = JSON.parse(body) as { key?: unknown; validUntil?: unknown };
  if (
    typeof value.key !== "string" || !/^[A-Za-z0-9+/=]{40,4000}$/.test(value.key) ||
    typeof value.validUntil !== "number" || !Number.isSafeInteger(value.validUntil)
  ) {
    throw new Error("fanatical key response without a key");
  }
  return { key: value.key, validUntil: value.validUntil };
}

interface Hit {
  product_id?: unknown;
  name?: unknown;
  slug?: unknown;
  parent_slug?: unknown;
  type?: unknown;
  price?: Record<string, unknown> | null;
  fullPrice?: Record<string, unknown> | null;
  on_sale?: unknown;
  available_valid_until?: unknown;
  free_to_play?: unknown;
  hide_price?: unknown;
  pay_what_you_want?: unknown;
}

/** The catalog hints for a hit; `parentSlug` names the base game of an edition. */
export interface FanaticalMeta extends OfferMeta {
  parentSlug?: string;
}

function parseHit(hit: Hit, region: Region): Offer | { productId: string; reason: string } | null {
  if (typeof hit.type !== "string" || !(FANATICAL_TYPES as readonly string[]).includes(hit.type)) return null;
  const productId = `${hit.type}/${typeof hit.slug === "string" ? hit.slug : ""}`;
  if (!FANATICAL_PRODUCT_ID.test(productId)) {
    return { productId: String(hit.product_id ?? productId).slice(0, 100), reason: "bad_slug" };
  }
  const meta: FanaticalMeta = { kind: hit.type as FanaticalType };
  if (typeof hit.name === "string" && hit.name.trim()) meta.title = hit.name.trim().slice(0, 512);
  meta.slug = hit.slug as string;
  if (typeof hit.parent_slug === "string" && hit.parent_slug && hit.parent_slug !== hit.slug) meta.parentSlug = hit.parent_slug;

  // Free and pay-what-you-want products, and ones the store hides the price of, are listed unpriced.
  if (hit.free_to_play === true || hit.pay_what_you_want === true || hit.hide_price === true) {
    return { productId, status: "no_price", meta };
  }
  const full = hit.fullPrice?.[region.currency];
  const final = hit.price?.[region.currency];
  if (final === undefined || final === null) return { productId, status: "unavailable", meta };
  // Listed without a list price: price-0 "coming soon" games and mystery bundles.
  if (full === undefined || full === null) return { productId, status: "no_price", meta };
  if (typeof full !== "number" || typeof final !== "number") return { productId, reason: "non_numeric_price" };
  if (NOT_SOLD_PLACEHOLDERS.includes(full)) return { productId, status: "unavailable", meta };

  const initialMinor = majorToMinor(full, region.currency);
  const finalMinor = majorToMinor(final, region.currency);
  if (initialMinor === null || finalMinor === null) return { productId, reason: "inexact_amount" };
  if (finalMinor > initialMinor) return { productId, reason: "final_above_full" };
  if (initialMinor === 0) return { productId, status: "no_price", meta };

  const discounted = finalMinor < initialMinor;
  // Each index record is one price window; a discounted record's window end is the sale end.
  const until = hit.available_valid_until;
  const saleEndsAt =
    discounted && typeof until === "number" && Number.isSafeInteger(until) && until > 0 && until < LATEST_SALE_END_S
      ? until * 1000
      : null;
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor,
    finalMinor,
    // Per currency, from the currency's own amounts (the index's discount_percent is the store-wide
    // one); rounded down, so a paid price never reads as 100% off.
    discountPercent: discounted ? Math.floor((100 * (initialMinor - finalMinor)) / initialMinor) : 0,
    saleEndsAt,
    meta,
  };
}

/** Reads one page of hits into offers, keeping the first record of a product a page repeats. */
export function parseHits(hits: unknown, region: Region): ParseResult {
  if (!Array.isArray(hits)) throw new Error("fanatical result without hits");
  const offers = new Map<string, Offer>();
  const rejected: ParseResult["rejected"] = [];
  for (const raw of hits) {
    const parsed = parseHit((raw ?? {}) as Hit, region);
    if (parsed === null) continue;
    if ("reason" in parsed) rejected.push(parsed);
    else if (!offers.has(parsed.productId)) offers.set(parsed.productId, parsed);
  }
  return { offers: [...offers.values()], rejected };
}

interface QueryResult {
  hits?: unknown;
  nbHits?: unknown;
  page?: unknown;
}

/**
 * Reads one multi-query response. Each slice's page 0 reports the slice's size: a slice over
 * Algolia's 1,000-hit limit is an anomaly (its tail is unreachable; SLICE_EDGES needs a finer
 * cut), never a silent miss.
 */
export function parseQueries(body: string, region: Region, entry: PlanEntry): ParseResult & { total: number } {
  const sent = JSON.parse(entry.init?.body ?? "{}") as { requests?: { params?: string }[] };
  const { results } = JSON.parse(body) as { results?: QueryResult[] };
  if (!Array.isArray(sent.requests) || !Array.isArray(results) || results.length !== sent.requests.length) {
    throw new Error("fanatical multi-query response does not match its request");
  }
  const offers = new Map<string, Offer>();
  const rejected: ParseResult["rejected"] = [];
  let total = 0;
  results.forEach((result, index) => {
    const slice = sliceOf(sent.requests![index].params ?? "");
    const nbHits = typeof result.nbHits === "number" ? result.nbHits : NaN;
    if (!Number.isSafeInteger(nbHits) || result.page !== slice.page) {
      throw new Error(`fanatical result ${index} without hit counts`);
    }
    if (slice.page === 0) {
      total += nbHits;
      if (nbHits > PAGINATION_LIMIT) {
        rejected.push({ productId: `slice:${slice.lo}-${slice.hi}`, reason: `over_cap_${nbHits - PAGINATION_LIMIT}_unreachable` });
      }
    }
    const parsed = parseHits(result.hits, region);
    for (const offer of parsed.offers) if (!offers.has(offer.productId)) offers.set(offer.productId, offer);
    rejected.push(...parsed.rejected);
  });
  return { offers: [...offers.values()], rejected, total };
}

/** A key entry queued before the switch to static sweeps still dispatches its pages. */
export function parseKeyEntry(body: string, region: Region, sweep: SweepKind): ParseResult & { next: PlanEntry[] } {
  parseKeyResponse(body);
  return { offers: [], rejected: [], next: queryEntries(region, sweep) };
}
