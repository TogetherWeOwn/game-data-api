import type { ListingAdapter, Region } from "../../prices/types";
import { classifyUbisoftResponse, parseUbisoftListing } from "./parse";
import { ubisoftListingPlan } from "./plan";
import { UBISOFT_REGIONS, UBISOFT_REGION_SITE } from "./sites";

export { classifyUbisoftResponse, parseUbisoftListing } from "./parse";
export { extractUbisoftSearchConfig, ubisoftListingPlan, ubisoftSlices } from "./plan";
export { UBISOFT_REGIONS, UBISOFT_REGION_SITE } from "./sites";

/**
 * PRICE-UBI: Ubisoft Store prices from the store's own public search index (store_api,
 * fetched directly). One request per storefront site covers every product on it.
 */
export function createUbisoftAdapter(options: {
  searchKey: string;
  regions?: readonly Region[];
}): ListingAdapter {
  return {
    store: "ubisoft",
    route: "store_api",
    fetchStep: "direct",
    apiSellable: true,
    regions: options.regions ?? UBISOFT_REGIONS,
    mode: "listing",
    listingPlan: (region) => ubisoftListingPlan(region, options.searchKey),
    parseListing: parseUbisoftListing,
    classify: classifyUbisoftResponse,
    productIdPattern: UBISOFT_PRODUCT_ID,
    productUrl: ubisoftProductUrl,
  };
}

/** Ubisoft Store product ids are 24-hex-digit catalogue ids. */
export const UBISOFT_PRODUCT_ID = /^[0-9a-f]{24}$/;

/** The region's storefront page; the store redirects `/<site>/<id>.html` to the slugged URL. */
export function ubisoftProductUrl(productId: string, region: string): string {
  const site = UBISOFT_REGION_SITE[region]?.site ?? "us";
  return `https://store.ubisoft.com/${site}/${encodeURIComponent(productId)}.html`;
}
