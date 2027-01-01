import { FetchFailure, type PlanEntry, type Region } from "../../prices/types";
import seeds from "./seeds.json";

/**
 * Algolia returns at most 1,000 hits per query, so the catalog is cut into slices (price range,
 * then facets) that each stay under that cap, and up to 3 slices go in one multi-query POST.
 *
 * - Sale end dates outside the Americas: `api.ec.nintendo.com/v1/price` (50 nsuids per request). It
 *   blocks our server's address (Akamai 403), so it runs only through the home line (page-read).
 */

const ALGOLIA_APP = "U3B6GR4UA3";
/** Public search-only key from nintendo.com's own JS bundle (not a credential of ours). */
const ALGOLIA_SEARCH_KEY = "a29c6927638bfd8cee23993e51e721c9";
const ALGOLIA_URL = `https://${ALGOLIA_APP.toLowerCase()}-dsn.algolia.net/1/indexes/*/queries`;
export const ALGOLIA_HITS_CAP = 1000;
export const ALGOLIA_QUERIES_PER_REQUEST = 3;

export const SOLR_PAGE_SIZE = 5000;
export const PRICE_API_MAX_BATCH = 50;

export type EshopRegion = Region &
  ({ source: "algolia"; index: string } | { source: "solr"; lang: string; country: string });

export const ESHOP_REGIONS: readonly EshopRegion[] = [
  { code: "us", currency: "USD", source: "algolia", index: "store_all_products_en_us" },
  { code: "ca", currency: "CAD", source: "algolia", index: "store_all_products_en_ca" },
  { code: "gb", currency: "GBP", source: "solr", lang: "en", country: "GB" },
  { code: "de", currency: "EUR", source: "solr", lang: "de", country: "DE" },
];

export type SliceScope = "all" | "deals";

export const SLICE_FACETS: readonly { attribute: string; values: readonly string[] }[] = [
  { attribute: "contentRatingCode", values: ["E", "E10", "T", "M", "RP"] },
  { attribute: "dlcType", values: ["Individual", "ROM Bundle", "Bundle"] },
  { attribute: "corePlatforms", values: ["Nintendo Switch", "Nintendo Switch 2", "iOS / Android"] },
  { attribute: "playerCount", values: ["Single player", "2+", "3+", "4+"] },
  {
    attribute: "gameGenreLabels",
    values: [
      "Action",
      "Adventure",
      "Application",
      "Education",
      "Fighting",
      "Music",
      "Narrative adventure",
      "Party",
      "Pinball",
      "Puzzle",
      "Racing",
      "Role playing",
      "Shooting",
      "Simulation",
      "Sports",
      "Strategy",
      "Tabletop",
      "Training",
    ],
  },
];

export interface Slice {
  scope: SliceScope;
  lo: number;
  hi: number;
  facets: (string | null)[];
}

const PRICE_ATTRIBUTE = "eshopDetails.regularPrice";
const RETRIEVE = [
  "nsuid",
  "title",
  "dlcType",
  "eshopDetails.regularPrice",
  "eshopDetails.discountPrice",
  "eshopDetails.discountPriceStart",
  "eshopDetails.discountPriceEnd",
  "eshopDetails.currency",
  "eshopDetails.isPurchasable",
];

function amount(minor: number): string {
  return (minor / 100).toFixed(2);
}

function quote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function sliceFilters(slice: Slice): string {
  const parts = ["topLevelCategory:Games"];
  if (slice.scope === "deals") {
    parts.push("topLevelFilters:Deals");
  }
  parts.push(`${PRICE_ATTRIBUTE}:${amount(slice.lo)} TO ${amount(slice.hi)}`);
  slice.facets.forEach((value, depth) => {
    const { attribute, values } = SLICE_FACETS[depth];
    parts.push(
      value === null
        ? values.map((v) => `NOT ${attribute}:${quote(v)}`).join(" AND ")
        : `${attribute}:${quote(value)}`,
    );
  });
  return parts.join(" AND ");
}

export function sliceFromFilters(filters: string): Slice | null {
  const head =
    /^topLevelCategory:Games( AND topLevelFilters:Deals)? AND eshopDetails\.regularPrice:(\d+\.\d{2}) TO (\d+\.\d{2})/.exec(
      filters,
    );
  if (head === null) {
    return null;
  }
  const scope: SliceScope = head[1] ? "deals" : "all";
  const lo = Math.round(Number(head[2]) * 100);
  const hi = Math.round(Number(head[3]) * 100);
  let rest = filters.slice(head[0].length);
  const facets: (string | null)[] = [];
  for (const { attribute, values } of SLICE_FACETS) {
    if (rest === "") {
      break;
    }
    const none = ` AND ${values.map((v) => `NOT ${attribute}:${quote(v)}`).join(" AND ")}`;
    if (rest.startsWith(none)) {
      facets.push(null);
      rest = rest.slice(none.length);
      continue;
    }
    const value = values.find((v) => rest.startsWith(` AND ${attribute}:${quote(v)}`));
    if (value === undefined) {
      return null;
    }
    facets.push(value);
    rest = rest.slice(` AND ${attribute}:${quote(value)}`.length);
  }
  if (rest !== "") {
    return null;
  }
  const slice: Slice = { scope, lo, hi, facets };
  return sliceFilters(slice) === filters ? slice : null;
}

export function splitSlice(slice: Slice): Slice[] | null {
  if (slice.lo < slice.hi) {
    const mid = Math.floor((slice.lo + slice.hi) / 2);
    return [
      { ...slice, hi: mid },
      { ...slice, lo: mid + 1 },
    ];
  }
  const depth = slice.facets.length;
  if (depth >= SLICE_FACETS.length) {
    return null;
  }
  return [...SLICE_FACETS[depth].values, null].map((value) => ({
    ...slice,
    facets: [...slice.facets, value],
  }));
}

export function sliceKey(slice: Slice): string {
  const facets = slice.facets.length === 0 ? "" : `:${slice.facets.map((v) => v ?? "~").join("|")}`;
  return `${slice.lo}-${slice.hi}${facets}`;
}

function algoliaParams(slice: Slice): string {
  return new URLSearchParams({
    query: "",
    hitsPerPage: String(ALGOLIA_HITS_CAP),
    filters: sliceFilters(slice),
    attributesToRetrieve: RETRIEVE.join(","),
    attributesToHighlight: "",
    analytics: "false",
  }).toString();
}

function algoliaRegion(region: EshopRegion): Extract<EshopRegion, { source: "algolia" }> {
  if (region.source !== "algolia") {
    throw new RangeError(`${region.code} is not served by the Algolia index`);
  }
  return region;
}

export function algoliaRequests(region: EshopRegion, slices: readonly Slice[]): PlanEntry[] {
  const { index, code } = algoliaRegion(region);
  const plan: PlanEntry[] = [];
  for (let i = 0; i < slices.length; i += ALGOLIA_QUERIES_PER_REQUEST) {
    const start = slices[i];
    const group = slices.slice(i, i + ALGOLIA_QUERIES_PER_REQUEST);
    plan.push({
      key: `eshop:${start.scope}:${code}:${sliceKey(start)}`,
      url: ALGOLIA_URL,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-algolia-application-id": ALGOLIA_APP,
          "x-algolia-api-key": ALGOLIA_SEARCH_KEY,
        },
        body: JSON.stringify({
          requests: group.map((s) => ({ indexName: index, params: algoliaParams(s) })),
        }),
      },
    });
  }
  return plan;
}

type SeedRow = [number, number, (string | null)[]?];

export function seedSlices(region: EshopRegion, scope: SliceScope): Slice[] {
  const rows = (seeds as unknown as Record<string, Record<SliceScope, SeedRow[]> | undefined>)[
    region.code
  ]?.[scope];
  if (rows === undefined) {
    return [{ scope, lo: 0, hi: 100_000, facets: [] }];
  }
  return rows.map(([lo, hi, facets]) => ({ scope, lo, hi, facets: facets ?? [] }));
}

function solrRegion(region: EshopRegion): Extract<EshopRegion, { source: "solr" }> {
  if (region.source !== "solr") {
    throw new RangeError(`${region.code} is not served by the Nintendo Europe index`);
  }
  return region;
}

const SOLR_FIELDS = [
  "fs_id",
  "nsuid_txt",
  "title",
  "type",
  "price_regular_f",
  "price_discounted_f",
  "price_has_discount_b",
].join(",");

export function solrRequest(region: EshopRegion, scope: SliceScope, page: number): PlanEntry {
  const { lang, code } = solrRegion(region);
  const filter =
    scope === "deals" ? "type:(GAME OR DLC) AND price_has_discount_b:true" : "type:(GAME OR DLC)";
  const params = new URLSearchParams({
    q: "*",
    fq: filter,
    rows: String(SOLR_PAGE_SIZE),
    start: String(page * SOLR_PAGE_SIZE),
    sort: "fs_id asc",
    fl: SOLR_FIELDS,
    wt: "json",
  });
  return {
    key: `eshop:${scope}:${code}:p${page}`,
    url: `https://searching.nintendo-europe.com/${lang}/select?${params}`,
  };
}

export const SOLR_MAX_PAGES = 20;

export function solrFollowPages(
  region: EshopRegion,
  scope: SliceScope,
  total: number,
): PlanEntry[] {
  const count = Math.ceil(total / SOLR_PAGE_SIZE);
  if (!Number.isSafeInteger(total) || total < 0 || count > SOLR_MAX_PAGES) {
    throw new FetchFailure("broken_solr_total", false);
  }
  const pages: PlanEntry[] = [];
  for (let page = 1; page < count; page++) {
    pages.push(solrRequest(region, scope, page));
  }
  return pages;
}

const NSUID = /^7\d{13}$/;

export function priceApiPlan(region: EshopRegion, nsuids: readonly string[]): PlanEntry[] {
  const { lang, country, code } = solrRegion(region);
  const ids = [...new Set(nsuids)].sort();
  const bad = ids.find((id) => !NSUID.test(id));
  if (bad !== undefined) {
    throw new RangeError(`not a Nintendo nsuid: ${bad}`);
  }
  const plan: PlanEntry[] = [];
  for (let i = 0; i < ids.length; i += PRICE_API_MAX_BATCH) {
    const batch = ids.slice(i, i + PRICE_API_MAX_BATCH);
    const params = new URLSearchParams({ country, lang, ids: batch.join(",") });
    plan.push({
      key: `eshop:price:${code}:${batch[0]}`,
      url: `https://api.ec.nintendo.com/v1/price?${params}`,
    });
  }
  return plan;
}

export function sweepRequestCount(region: EshopRegion, scope: SliceScope, solrTotal = 0): number {
  if (region.source === "algolia") {
    return Math.ceil(seedSlices(region, scope).length / ALGOLIA_QUERIES_PER_REQUEST);
  }
  return Math.max(1, Math.ceil(solrTotal / SOLR_PAGE_SIZE));
}
