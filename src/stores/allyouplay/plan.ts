import type { PlanEntry, Region } from "../../prices/types";

/**
 * AllYouPlay's storefront search is an Algolia index whose records carry every currency's price.
 * The site reads a one-hour secured search key from /api/backend/algolia/config (Cloudflare blocks
 * datacenter readers there, so the key is read on the home line); Algolia itself answers the
 * Worker, given the site's Referer. A sweep of one region: the key, then page 0 of every id slice
 * (multi-query, 20 queries per request), then the further pages those slices report.
 * Ids are unique integers, so a slice 1,000 ids wide never passes Algolia's 1,000-hit reach.
 */
export const ALLYOUPLAY_KEY_URL = "https://allyouplay.com/api/backend/algolia/config";
export const ALLYOUPLAY_APP_ID = "R0FZ0A6N9C";
export const ALLYOUPLAY_QUERIES_URL = `https://${ALLYOUPLAY_APP_ID.toLowerCase()}-dsn.algolia.net/1/indexes/*/queries`;
export const ALLYOUPLAY_INDEX = "prod_ayp_products";

/** Each region's own currency; a product is read only where it is sellable in that country. */
export const ALLYOUPLAY_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "pl", currency: "PLN" },
  { code: "au", currency: "AUD" },
];

/** Games, DLC and bundles; gift cards, wallet top-ups, software and subscriptions are not games. */
export const ALLYOUPLAY_CATEGORIES = ["PC", "XBOX", "Bundle"] as const;

/** Algolia's hard cap per page for this index (larger asks return 50). */
export const HITS_PER_PAGE = 50;
export const PAGINATION_LIMIT = 1000;
export const QUERIES_PER_REQUEST = 20;
export const SLICE_WIDTH = 1000;
/** Ids reached 56k on 2026-12-03; the last slice is open-ended and reports an anomaly past the cap. */
export const SLICE_TOP = 80_000;
const OPEN_END = 2_147_483_647;

export type SweepKind = "full" | "hot";

export interface SliceQuery {
  lo: number;
  hi: number;
  page: number;
}

export function sweepSlices(): SliceQuery[] {
  const slices: SliceQuery[] = [];
  for (let lo = 0; lo < SLICE_TOP; lo += SLICE_WIDTH) slices.push({ lo, hi: lo + SLICE_WIDTH, page: 0 });
  slices.push({ lo: SLICE_TOP, hi: OPEN_END, page: 0 });
  return slices;
}

/** `<id>`: the store's numeric product id (its Algolia objectID). */
export const ALLYOUPLAY_PRODUCT_ID = /^[1-9][0-9]{0,9}$/;

/** The store resolves a product's slug at the site root; the listing always carries it. */
export function allyouplayProductUrl(slug?: string | null): string {
  return slug ? `https://allyouplay.com/${encodeURIComponent(slug)}` : "https://allyouplay.com/";
}

const ATTRIBUTES = (currency: string) => [
  "id",
  "name",
  "seName",
  "edition",
  "isDlc",
  "isBundle",
  "categories",
  "isOutOfStock",
  `prices.${currency}`,
];

export function queryParams(region: Region, sweep: SweepKind, slice: SliceQuery): string {
  const numericFilters = [`id>=${slice.lo}`, `id<${slice.hi}`];
  if (sweep === "hot") numericFilters.push(`prices.${region.currency}.discountPercentage>0`);
  return new URLSearchParams({
    query: "",
    hitsPerPage: String(HITS_PER_PAGE),
    page: String(slice.page),
    facetFilters: JSON.stringify([
      ALLYOUPLAY_CATEGORIES.map((category) => `categories:${category}`),
      `sellableCountries:${region.code.toUpperCase()}`,
    ]),
    numericFilters: JSON.stringify(numericFilters),
    attributesToRetrieve: JSON.stringify(ATTRIBUTES(region.currency)),
    attributesToHighlight: "[]",
    attributesToSnippet: "[]",
    // Only what the parser reads, so an unchanged page hashes the same between sweeps.
    responseFields: JSON.stringify(["hits", "nbHits", "nbPages", "page"]),
    analytics: "false",
    clickAnalytics: "false",
  }).toString();
}

export function sliceOf(params: string): SliceQuery {
  const search = new URLSearchParams(params);
  const numeric = JSON.parse(search.get("numericFilters") ?? "[]") as unknown;
  const page = Number(search.get("page"));
  const lo = Array.isArray(numeric) ? /^id>=(\d+)$/.exec(String(numeric[0]))?.[1] : undefined;
  const hi = Array.isArray(numeric) ? /^id<(\d+)$/.exec(String(numeric[1]))?.[1] : undefined;
  if (lo === undefined || hi === undefined || !Number.isSafeInteger(page) || page < 0) {
    throw new Error(`not an allyouplay slice query: ${params.slice(0, 200)}`);
  }
  return { lo: Number(lo), hi: Number(hi), page };
}

export function keyEntry(region: Region, sweep: SweepKind): PlanEntry {
  return { key: `allyouplay:${region.code}:${sweep}:key`, url: ALLYOUPLAY_KEY_URL };
}

/** Parses `allyouplay:<region>:<sweep>:<rest>`. */
export function entryKind(key: string): { region: string; sweep: SweepKind; isKey: boolean } {
  const [store, region, sweep, rest] = key.split(":");
  if (store !== "allyouplay" || !region || (sweep !== "full" && sweep !== "hot") || !rest) {
    throw new Error(`not an allyouplay listing key: ${key}`);
  }
  return { region, sweep, isKey: rest === "key" };
}

/**
 * Multi-query requests of QUERIES_PER_REQUEST each. `name` keys them: `q<n>` for the page-0 pass
 * (stable from sweep to sweep), `<parent>.<n>` for the further pages one of those reported.
 */
export function queryEntries(region: Region, sweep: SweepKind, apiKey: string, slices: readonly SliceQuery[], name: (index: number) => string): PlanEntry[] {
  const entries: PlanEntry[] = [];
  for (let start = 0; start < slices.length; start += QUERIES_PER_REQUEST) {
    const chunk = slices.slice(start, start + QUERIES_PER_REQUEST);
    entries.push({
      key: `allyouplay:${region.code}:${sweep}:${name(start / QUERIES_PER_REQUEST)}`,
      url: ALLYOUPLAY_QUERIES_URL,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Referer: "https://allyouplay.com/",
          "x-algolia-application-id": ALLYOUPLAY_APP_ID,
          "x-algolia-api-key": apiKey,
        },
        body: JSON.stringify({
          requests: chunk.map((slice) => ({ indexName: ALLYOUPLAY_INDEX, params: queryParams(region, sweep, slice) })),
        }),
      },
    });
  }
  return entries;
}
