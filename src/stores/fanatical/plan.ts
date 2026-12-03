import type { PlanEntry, Region } from "../../prices/types";

/**
 * Fanatical's storefront search is an Algolia index. The site fetches a short-lived (10 min)
 * search-only key from /api/algolia/key, bound by the caller's IP country, and queries Algolia
 * with it. One sweep per region: read a fresh key, then ask for every page of every release-date
 * slice in multi-query requests (`/1/indexes/*\/queries`, 20 queries of 100 hits each per
 * request), all planned at once from the key read so they run well inside the key's life.
 * The plan never depends on the data, so every request keeps the same check row from sweep to
 * sweep. Algolia never pages past 1,000 hits; a slice over that is reported as an anomaly.
 */
export const FANATICAL_KEY_URL = "https://www.fanatical.com/api/algolia/key";
export const FANATICAL_APP_ID = "W2M9492DDV";
export const FANATICAL_QUERIES_URL = `https://${FANATICAL_APP_ID.toLowerCase()}-dsn.algolia.net/1/indexes/*/queries`;
/** Sorted by name, so pages of a slice stay stable while a sweep reads them. */
export const FANATICAL_INDEX = "fan_name";

/**
 * The store's own currencies that have exact prices. JPY and RUB are left out: their discounted
 * prices come back fractional (JPY 1670.9) and are never rounded into a plausible wrong price.
 */
export const FANATICAL_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "ca", currency: "CAD" },
  { code: "au", currency: "AUD" },
];

/** Product types this API prices; books, comics, audio, software and gift cards are not games. */
export const FANATICAL_TYPES = ["game", "dlc", "bundle"] as const;
export type FanaticalType = (typeof FANATICAL_TYPES)[number];

export const HITS_PER_PAGE = 100;
/** Algolia's pagination limit: hits past it are unreachable without a narrower filter. */
export const PAGINATION_LIMIT = 1000;
export const QUERIES_PER_REQUEST = 20;
/** Pages read per slice: all of Algolia's 1,000-hit reach. */
export const PAGES_PER_SLICE = PAGINATION_LIMIT / HITS_PER_PAGE;

export type SweepKind = "full" | "hot";

/** One Algolia query: a release-date slice `[lo, hi)` of a region, at one page. */
export interface SliceQuery {
  lo: number;
  hi: number;
  page: number;
}

/**
 * Release-date slice edges (unix seconds): everything before 2010, then half years to 2028, then
 * everything after. The busiest half year held 691 US games, DLC and bundles on 2026-12-03,
 * against the 1,000-hit limit.
 */
export const SLICE_EDGES: readonly number[] = (() => {
  const edges = [0];
  for (let year = 2010; year <= 2028; year += 1) {
    edges.push(Date.UTC(year, 0, 1) / 1000, Date.UTC(year, 6, 1) / 1000);
  }
  edges.push(4_102_444_800);
  return edges;
})();

/** Every page of every slice, in slice order. */
export function sweepQueries(): SliceQuery[] {
  return SLICE_EDGES.slice(0, -1).flatMap((lo, index) =>
    Array.from({ length: PAGES_PER_SLICE }, (_, page) => ({ lo, hi: SLICE_EDGES[index + 1], page })),
  );
}

export function fanaticalProductUrl(productId: string): string {
  return `https://www.fanatical.com/en/${productId}`;
}

/** `<type>/<slug>`: the store's own URL path, so a price links straight to its product page. */
export const FANATICAL_PRODUCT_ID = /^(?:game|dlc|bundle)\/[a-z0-9](?:[a-z0-9-]{0,198}[a-z0-9])?$/;

const ATTRIBUTES = (currency: string) => [
  "product_id",
  "name",
  "slug",
  "parent_slug",
  "type",
  `price.${currency}`,
  `fullPrice.${currency}`,
  "discount_percent",
  "on_sale",
  "available_valid_until",
  "free_to_play",
  "hide_price",
  "pay_what_you_want",
];

export function queryParams(region: Region, sweep: SweepKind, slice: SliceQuery): string {
  const facetFilters: (string | string[])[] = [
    FANATICAL_TYPES.map((type) => `type:${type}`),
    `included_regions:${region.code.toUpperCase()}`,
  ];
  if (sweep === "hot") facetFilters.push("on_sale:true");
  return new URLSearchParams({
    query: "",
    hitsPerPage: String(HITS_PER_PAGE),
    page: String(slice.page),
    facetFilters: JSON.stringify(facetFilters),
    numericFilters: JSON.stringify([`release_date>=${slice.lo}`, `release_date<${slice.hi}`]),
    attributesToRetrieve: JSON.stringify(ATTRIBUTES(region.currency)),
    attributesToHighlight: "[]",
    attributesToSnippet: "[]",
    // Only what the parser reads, so an unchanged page hashes the same between sweeps.
    responseFields: JSON.stringify(["hits", "nbHits", "nbPages", "page"]),
    analytics: "false",
    clickAnalytics: "false",
  }).toString();
}

/** Reads a slice back from the params this module wrote. */
export function sliceOf(params: string): SliceQuery {
  const search = new URLSearchParams(params);
  const numeric = JSON.parse(search.get("numericFilters") ?? "[]") as unknown;
  const page = Number(search.get("page"));
  const lo = Array.isArray(numeric) ? /^release_date>=(\d+)$/.exec(String(numeric[0]))?.[1] : undefined;
  const hi = Array.isArray(numeric) ? /^release_date<(\d+)$/.exec(String(numeric[1]))?.[1] : undefined;
  if (lo === undefined || hi === undefined || !Number.isSafeInteger(page) || page < 0) {
    throw new Error(`not a fanatical slice query: ${params.slice(0, 200)}`);
  }
  return { lo: Number(lo), hi: Number(hi), page };
}

export function keyEntry(region: Region, sweep: SweepKind): PlanEntry {
  return { key: `fanatical:${region.code}:${sweep}:key`, url: FANATICAL_KEY_URL };
}

/** Parses `fanatical:<region>:<sweep>:<rest>`. */
export function entryKind(key: string): { region: string; sweep: SweepKind; isKey: boolean } {
  const [store, region, sweep, rest] = key.split(":");
  if (store !== "fanatical" || !region || (sweep !== "full" && sweep !== "hot") || !rest) {
    throw new Error(`not a fanatical listing key: ${key}`);
  }
  return { region, sweep, isKey: rest === "key" };
}

/** The sweep's multi-query requests, QUERIES_PER_REQUEST each, keyed by position. */
export function queryEntries(region: Region, sweep: SweepKind, apiKey: string, slices: readonly SliceQuery[] = sweepQueries()): PlanEntry[] {
  const entries: PlanEntry[] = [];
  for (let start = 0; start < slices.length; start += QUERIES_PER_REQUEST) {
    const chunk = slices.slice(start, start + QUERIES_PER_REQUEST);
    entries.push({
      key: `fanatical:${region.code}:${sweep}:q${start / QUERIES_PER_REQUEST}`,
      url: FANATICAL_QUERIES_URL,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-algolia-application-id": FANATICAL_APP_ID,
          "x-algolia-api-key": apiKey,
        },
        body: JSON.stringify({
          requests: chunk.map((slice) => ({ indexName: FANATICAL_INDEX, params: queryParams(region, sweep, slice) })),
        }),
      },
    });
  }
  return entries;
}
