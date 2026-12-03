import { FetchFailure, type PlanEntry, type Region } from "../../prices/types";
import seeds from "./seeds.json";

/**
 * Fetch plan for the Nintendo eShop (PRICE-ESHOP). Every source is Nintendo's own:
 *
 * - Americas (US, CA): the Algolia index nintendo.com's store search uses (`store_all_products_<lang>_<cc>`,
 *   app U3B6GR4UA3 with the public search-only key shipped in nintendo.com's own bundle). Hits carry
 *   nsuid, regular and discount price, discount start/end and currency. Algolia returns at most
 *   1,000 hits per query, so the catalog is cut into slices (price range, then facets) that each stay
 *   under that cap, and up to 3 slices go in one multi-query POST. A slice that overflows splits
 *   itself (`splitSlice`); `seeds.json` holds slices measured live so a normal sweep has no overflow.
 * - Europe (GB, DE): Nintendo Europe's Solr search index (`searching.nintendo-europe.com/<lang>/select`).
 *   Regular and discounted prices in the country's currency, 5,000 docs per page, no sale end date.
 * - Sale end dates outside the Americas: `api.ec.nintendo.com/v1/price` (50 nsuids per request). It
 *   blocks our server's address (Akamai 403), so it runs only through the home line (page-read).
 */

const ALGOLIA_APP = "U3B6GR4UA3";
/** Public search-only key from nintendo.com's own JS bundle (not a credential of ours). */
const ALGOLIA_SEARCH_KEY = "a29c6927638bfd8cee23993e51e721c9";
const ALGOLIA_URL = `https://${ALGOLIA_APP.toLowerCase()}-dsn.algolia.net/1/indexes/*/queries`;
export const ALGOLIA_HITS_CAP = 1000;
/**
 * Slices per multi-query POST. A full slice is 1,000 hits of ~270 bytes with the trimmed fields;
 * with 200-character titles of 3-byte characters a hit is ~900 bytes, so 3 full slices stay under
 * the runner's 4 MiB read limit.
 */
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

/**
 * Facets used to cut a single price point, in order. A null value in a slice means "none of these
 * values", so a product missing the facet, or holding a value added later, is still covered.
 * Multi-valued facets (playerCount, gameGenreLabels) can put a product in two slices; the engine's
 * change detection makes the repeat a no-op.
 */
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

/** A slice of one region's catalog: regular price in [lo, hi] minor units, then facet values. */
export interface Slice {
  scope: SliceScope;
  lo: number;
  hi: number;
  facets: (string | null)[];
}

const PRICE_ATTRIBUTE = "eshopDetails.regularPrice";
/** Only the fields the parser reads; the full eshopDetails object nearly doubles each hit. */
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

/** The Algolia `filters` string for a slice. `sliceFromFilters` is its exact inverse. */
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

/** Recovers the slice from the `filters` Algolia echoes back, or null if it is not one of ours. */
export function sliceFromFilters(filters: string): Slice | null {
  const head = /^topLevelCategory:Games( AND topLevelFilters:Deals)? AND eshopDetails\.regularPrice:(\d+\.\d{2}) TO (\d+\.\d{2})/.exec(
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

/**
 * Children of a slice that returned more than the 1,000-hit cap: halve the price range, and once
 * it is a single price, cut by the next facet. Null when no facet is left (reported as an anomaly).
 */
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
  return [...SLICE_FACETS[depth].values, null].map((value) => ({ ...slice, facets: [...slice.facets, value] }));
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

/** Groups slices into multi-query POSTs of at most 10 queries each. */
export function algoliaRequests(region: EshopRegion, slices: readonly Slice[]): PlanEntry[] {
  const { index, code } = algoliaRegion(region);
  const plan: PlanEntry[] = [];
  for (let i = 0; i < slices.length; i += ALGOLIA_QUERIES_PER_REQUEST) {
    const group = slices.slice(i, i + ALGOLIA_QUERIES_PER_REQUEST);
    plan.push({
      key: `eshop:${group[0].scope}:${code}:${sliceKey(group[0])}`,
      url: ALGOLIA_URL,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-algolia-application-id": ALGOLIA_APP,
          "x-algolia-api-key": ALGOLIA_SEARCH_KEY,
        },
        body: JSON.stringify({ requests: group.map((s) => ({ indexName: index, params: algoliaParams(s) })) }),
      },
    });
  }
  return plan;
}

type SeedRow = [number, number, (string | null)[]?];

/** The measured slices for a region and scope (see scripts/eshop-algolia-seed.mjs). */
export function seedSlices(region: EshopRegion, scope: SliceScope): Slice[] {
  const rows = (seeds as unknown as Record<string, Record<SliceScope, SeedRow[]> | undefined>)[region.code]?.[scope];
  if (rows === undefined) {
    // No measurement yet: start from the whole price range and let overflow split it.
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

/** One page of the Nintendo Europe index. `deals` keeps only discounted games and DLC. */
export function solrRequest(region: EshopRegion, scope: SliceScope, page: number): PlanEntry {
  const { lang, code } = solrRegion(region);
  const filter = scope === "deals" ? "type:(GAME OR DLC) AND price_has_discount_b:true" : "type:(GAME OR DLC)";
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

/**
 * Most pages one Solr sweep plans (100,000 docs). GB lists ~35k games and DLC, so a total past
 * this is a broken response; it is reported, never planned.
 */
export const SOLR_MAX_PAGES = 20;

/** Every page after page 0, once page 0 has reported `numFound`. */
export function solrFollowPages(region: EshopRegion, scope: SliceScope, total: number): PlanEntry[] {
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

/** Home-line requests for sale end dates in a Solr region (50 nsuids per request). */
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
    plan.push({ key: `eshop:price:${code}:${batch[0]}`, url: `https://api.ec.nintendo.com/v1/price?${params}` });
  }
  return plan;
}

/**
 * Requests for one sweep of one region with no overflow. `all` is the full catalog (it already
 * carries discounts); `deals` is the smaller sale sweep run on the HOT cadence. `solrTotal` is the
 * scope's `numFound` (Solr regions only).
 */
export function sweepRequestCount(region: EshopRegion, scope: SliceScope, solrTotal = 0): number {
  if (region.source === "algolia") {
    return Math.ceil(seedSlices(region, scope).length / ALGOLIA_QUERIES_PER_REQUEST);
  }
  return Math.max(1, Math.ceil(solrTotal / SOLR_PAGE_SIZE));
}
