import type { ListingAdapter } from "../../prices/types";
import { parseGmgProductPage, parseGmgSlice } from "./parse";
import { GMG_PRODUCT_ID, GMG_REGIONS, gmgDetailEntry, gmgListingPlan, gmgProductUrl } from "./plan";

/**
 * Green Man Gaming. Change signal: the store's own Algolia product index (13,595 products in the
 * US index, 2026-12-03), read by the Worker itself in GameVariantId slices: 33 requests per sweep
 * (measured; no slice hit the 1,000-hit cap), <= ~390 KB each. The index is rebuilt about daily
 * (on 3 Dec it still listed a Black Friday $50.39 the page had raised to $61.59), so its rows
 * are signals only (`listingIsSignalOnly`): every new or changed entry is confirmed by its
 * product page, read over the owner home line (www.greenmangaming.com answers our server 406),
 * and only that page's price and sale end are written. US only: the home line sees USD pages.
 *
 * Not registered in ADAPTERS until the shared listing runner honours `listingIsSignalOnly`, the
 * home-line detail path exists and the 24 h canary gate passes (#9).
 */
export const gmgAdapter: ListingAdapter = {
  store: "gmg",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: GMG_REGIONS,
  productIdPattern: GMG_PRODUCT_ID,
  productUrl: (productId) => gmgProductUrl(productId),
  listingPlan: gmgListingPlan,
  parseListing: parseGmgSlice,
  detailRequest: gmgDetailEntry,
  parseDetail: parseGmgProductPage,
  listingIsSignalOnly: true,
};
