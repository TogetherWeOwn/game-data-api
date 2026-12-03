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
 * The full sweep for one region: a single GET of the site's search index (the store's own
 * public search, credentials as query parameters so the URL alone is the request).
 * Regions on one site get an identical entry (key and URL), so the listing runner groups them
 * and fetches the page once per sweep, then parses it once per region.
 */
export function ubisoftListingPlan(region: Region, searchKey: string): PlanEntry[] {
  const entry = UBISOFT_REGION_SITE[region.code];
  if (entry === undefined || entry.currency !== region.currency) {
    throw new Error(`ubisoft: no site for region ${region.code}/${region.currency}`);
  }
  return [{ key: `ubisoft:${entry.site}`, url: indexUrl(entry.site, searchKey) }];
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
    return { key: `${entry.key}:${type}`, url: slice.toString() };
  });
}

function indexUrl(site: string, searchKey: string): string {
  const params = new URLSearchParams({
    query: "",
    hitsPerPage: String(UBISOFT_HITS_PER_PAGE),
    page: "0",
    attributesToRetrieve: UBISOFT_ATTRIBUTES.join(","),
    attributesToHighlight: "[]",
    "x-algolia-application-id": UBISOFT_ALGOLIA_APP_ID,
    "x-algolia-api-key": searchKey,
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
