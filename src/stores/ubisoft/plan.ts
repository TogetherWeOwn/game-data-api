import type { PlanEntry, Region } from "../../prices/types";
import { UBISOFT_ALGOLIA_APP_ID, UBISOFT_REGION_SITE, ubisoftIndexName } from "./sites";

/** Algolia's largest page; every Ubisoft site lists under ~820 products, so one page is a sweep. */
export const UBISOFT_HITS_PER_PAGE = 1000;

/** Only the fields the parser reads, which keeps a full-site response near 500 KB. */
export const UBISOFT_ATTRIBUTES = [
  "id",
  "MasterID",
  "name",
  "Edition",
  "Game",
  "Platform",
  "product_type",
  "dlcType",
  "price",
  "default_price",
  "promotion_percentage",
  "sale_price_effective_date",
  "partOfUbisoftPlus",
  "partofSubscriptionOffer",
  "availability",
  "preorder",
  "comingSoon",
  "link",
  "release_date",
  "Free_offer",
] as const;

/**
 * The store page the sweep starts from: it carries the public search config, so the search key
 * is read live every sweep (never committed, and a rotated key is picked up on the next sweep).
 * One entry for every region, so the runner's region grouping reads it once.
 */
export const UBISOFT_CONFIG_ENTRY: PlanEntry = {
  key: "ubisoft:config",
  url: "https://store.ubisoft.com/us/home",
  init: { headers: { Accept: "text/html" } },
};

function siteOf(region: Region): string {
  const entry = UBISOFT_REGION_SITE[region.code];
  if (entry === undefined || entry.currency !== region.currency) {
    throw new Error(`ubisoft: no site for region ${region.code}/${region.currency}`);
  }
  return entry.site;
}

/**
 * The sweep for one region: the config page, whose parse returns the region's site index as
 * `next` (`ubisoftIndexEntry`).
 */
export function ubisoftListingPlan(region: Region): PlanEntry[] {
  siteOf(region);
  return [UBISOFT_CONFIG_ENTRY];
}

/**
 * A single GET of the region's site search index (the store's own public search). The search key
 * travels in Algolia's auth headers, so it stays out of the URL the runner archives and traces.
 * Regions on one site get an identical entry, so a runner that groups regions can share the read.
 */
export function ubisoftIndexEntry(region: Region, searchKey: string): PlanEntry {
  const site = siteOf(region);
  return {
    key: `ubisoft:${site}`,
    url: indexUrl(site),
    init: { headers: { "X-Algolia-Application-Id": UBISOFT_ALGOLIA_APP_ID, "X-Algolia-API-Key": searchKey } },
  };
}

/** Product types the store files every product under; a site over the hit cap is swept per type. */
export const UBISOFT_PRODUCT_TYPES = ["Games", "DLCs"] as const;

/**
 * Follow-up requests for a site index that holds more than one page can return: the same index
 * sliced by product type. Returns [] for an entry that is already a slice.
 */
export function ubisoftSlices(entry: PlanEntry): PlanEntry[] {
  const url = new URL(entry.url);
  if (url.searchParams.has("facetFilters")) {
    return [];
  }
  return UBISOFT_PRODUCT_TYPES.map((type) => {
    const slice = new URL(url);
    slice.searchParams.set("facetFilters", JSON.stringify([`product_type:${type}`]));
    return { key: `${entry.key}:${type}`, url: slice.toString(), init: entry.init };
  });
}

function indexUrl(site: string): string {
  const params = new URLSearchParams({
    query: "",
    hitsPerPage: String(UBISOFT_HITS_PER_PAGE),
    page: "0",
    attributesToRetrieve: UBISOFT_ATTRIBUTES.join(","),
    attributesToHighlight: "[]",
  });
  const host = `https://${UBISOFT_ALGOLIA_APP_ID.toLowerCase()}-dsn.algolia.net`;
  return `${host}/1/indexes/${ubisoftIndexName(site)}?${params}`;
}

/**
 * Reads the store's public Algolia search config from any store.ubisoft.com page, so a rotated
 * search key is picked up from the live store instead of a hard-coded value.
 */
export function extractUbisoftSearchConfig(html: string): { appId: string; searchKey: string } | null {
  const appId = /"ALGOLIA_(?:APP|API)_ID":"([A-Z0-9]+)"/.exec(html)?.[1];
  const searchKey = /"ALGOLIA_API_KEY":"([0-9a-f]{32})"/.exec(html)?.[1];
  return appId && searchKey ? { appId, searchKey } : null;
}
