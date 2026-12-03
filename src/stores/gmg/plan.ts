import type { PlanEntry, Region } from "../../prices/types";

export const GMG_ORIGIN = "https://www.greenmangaming.com";

/**
 * GMG's storefront search runs on Algolia with a public, search-only key that every GMG page
 * ships in `window.GMGSettings` (algoliaAppId / algoliaApiKey). It is the store's client config,
 * not a credential of ours. The key only answers requests that carry a greenmangaming.com
 * Referer. If GMG rotates it, the canary fails as broken and `parseGmgSearchConfig` reads the new
 * one from any GMG page.
 */
export const GMG_ALGOLIA = {
  appId: "SCZIZSP09Z",
  searchKey: "5420d3ea58371da39dacf5a666ee94da",
} as const;

export interface GmgRegion extends Region {
  /** Algolia index suffix and the key of this country's entry in each hit's `Regions`. */
  index: string;
}

/**
 * US only. GMG has two indexes (`prod_ProductSearch_{US,GB}`, checked 2026-12-03; CA, AU, EU, DE,
 * FR and XX do not exist), but the index lags the store by up to a day, so a price is written only
 * after the product page confirms it, and the owner home line sees product pages priced in USD.
 * GB returns when a current GBP source is found. The US index's `XX` (EUR), `A1` and `T1` keys
 * are undocumented and not mapped.
 */
export const GMG_REGIONS: readonly GmgRegion[] = [{ code: "us", currency: "USD", index: "US" }];

export function gmgRegion(region: Region): GmgRegion {
  const found = GMG_REGIONS.find((candidate) => candidate.code === region.code);
  if (found === undefined) {
    throw new Error(`gmg has no region ${region.code}`);
  }
  return found;
}

/** Product ids are the store's own path slug (`/games/<slug>/`); a few legacy ones keep `_` or `.aspx`. */
export const GMG_PRODUCT_ID = /^[a-z0-9][a-z0-9._-]{0,199}$/;

/** Algolia returns at most 1,000 hits per query, so the index is read in GameVariantId slices. */
export const GMG_MAX_HITS = 1000;
/** 2,000 ids per slice keeps most slices under the cap (densest measured: ~1,818 per 5,000). */
export const GMG_SLICE_WIDTH = 2000;
/** Highest GameVariantId seen 2026-12-03 was 61,170; one wide last slice catches growth. */
export const GMG_SLICED_UNTIL = 64_000;
/** The last slice ends here; an over-cap slice is bisected, so a far cluster costs ~log2 reads. */
export const GMG_ID_CEILING = 100_000_000;

const RETRIEVED = ["GameVariantId", "Url", "DisplayName", "SteamAppId", "IsDlc", "IsFreeToPlay"];
const REGION_FIELDS = ["CurrencyCode", "Rrp", "Drp", "IsComingSoon", "ReleaseDateStatus", "IsHideDrp", "IsExcludeFromCurrentCountry"];

export function gmgSearchHeaders(): Record<string, string> {
  return { Referer: `${GMG_ORIGIN}/`, Origin: GMG_ORIGIN };
}

/** One slice `[from, until)` of GameVariantIds. */
export function gmgSliceEntry(region: Region, from: number, until: number): PlanEntry {
  const { index } = gmgRegion(region);
  const url = new URL(`https://${GMG_ALGOLIA.appId.toLowerCase()}-dsn.algolia.net/1/indexes/prod_ProductSearch_${index}`);
  url.searchParams.set("x-algolia-application-id", GMG_ALGOLIA.appId);
  url.searchParams.set("x-algolia-api-key", GMG_ALGOLIA.searchKey);
  url.searchParams.set("hitsPerPage", String(GMG_MAX_HITS));
  url.searchParams.set("attributesToHighlight", "");
  url.searchParams.set("attributesToSnippet", "");
  url.searchParams.set(
    "attributesToRetrieve",
    [...RETRIEVED, ...REGION_FIELDS.map((field) => `Regions.${index}.${field}`)].join(","),
  );
  url.searchParams.set(
    "numericFilters",
    `GameVariantId>=${from},GameVariantId<${until}`,
  );
  return {
    key: `gmg:${region.code}:ids:${from}-${until}`,
    url: url.toString(),
    init: { method: "GET", headers: gmgSearchHeaders() },
  };
}

export function gmgListingPlan(region: Region): PlanEntry[] {
  const plan: PlanEntry[] = [];
  for (let from = 0; from < GMG_SLICED_UNTIL; from += GMG_SLICE_WIDTH) {
    plan.push(gmgSliceEntry(region, from, from + GMG_SLICE_WIDTH));
  }
  plan.push(gmgSliceEntry(region, GMG_SLICED_UNTIL, GMG_ID_CEILING));
  return plan;
}

/** `gmg:<region>:ids:<from>-<until>` → the slice bounds. */
export function gmgSliceOfKey(key: string): { from: number; until: number } | null {
  const match = /^gmg:[a-z]{2}:ids:(\d{1,9})-(\d{1,9})$/.exec(key);
  if (match === null || Number(match[1]) >= Number(match[2])) {
    return null;
  }
  return { from: Number(match[1]), until: Number(match[2]) };
}

export function gmgProductUrl(productId: string): string {
  return `${GMG_ORIGIN}/games/${productId}/`;
}

/** The product page: the authoritative current price and sale end, read over the home line. */
export function gmgDetailEntry(productId: string, region: Region): PlanEntry {
  return { key: `gmg:${region.code}:product:${productId}`, url: gmgProductUrl(productId) };
}
