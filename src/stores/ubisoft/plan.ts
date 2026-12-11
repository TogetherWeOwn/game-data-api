import type { PlanEntry, Region } from "../../prices/types";
import { UBISOFT_ALGOLIA_APP_ID, UBISOFT_REGION_SITE, ubisoftIndexName } from "./sites";

/** Algolia's largest page; every Ubisoft site lists under ~820 products, so one page is a sweep. */
export const UBISOFT_HITS_PER_PAGE = 1000;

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

export function ubisoftListingPlan(region: Region): PlanEntry[] {
  siteOf(region);
  return [UBISOFT_CONFIG_ENTRY];
}

export const UBISOFT_PRODUCT_TYPES = ["Games", "DLCs"] as const;

export function ubisoftIndexEntries(region: Region, searchKey: string): PlanEntry[] {
  const site = siteOf(region);
  const init = {
    headers: { "X-Algolia-Application-Id": UBISOFT_ALGOLIA_APP_ID, "X-Algolia-API-Key": searchKey },
  };
  return UBISOFT_PRODUCT_TYPES.map((type) => ({
    key: `ubisoft:${site}:${type}`,
    url: indexUrl(site, type),
    init,
  }));
}

function indexUrl(site: string, productType: string): string {
  const params = new URLSearchParams({
    query: "",
    hitsPerPage: String(UBISOFT_HITS_PER_PAGE),
    page: "0",
    attributesToRetrieve: UBISOFT_ATTRIBUTES.join(","),
    attributesToHighlight: "[]",
    facetFilters: JSON.stringify([`product_type:${productType}`]),
  });
  const host = `https://${UBISOFT_ALGOLIA_APP_ID.toLowerCase()}-dsn.algolia.net`;
  return `${host}/1/indexes/${ubisoftIndexName(site)}?${params}`;
}

export function extractUbisoftSearchConfig(
  html: string,
): { appId: string; searchKey: string } | null {
  const appId = /"ALGOLIA_(?:APP|API)_ID":"([A-Z0-9]+)"/.exec(html)?.[1];
  const searchKey = /"ALGOLIA_API_KEY":"([0-9a-f]{32})"/.exec(html)?.[1];
  return appId && searchKey ? { appId, searchKey } : null;
}
