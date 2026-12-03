import type { ListingAdapter } from "../../prices/types";
import { parseGmgProductPage, parseGmgSlice } from "./parse";
import { GMG_PRODUCT_ID, GMG_REGIONS, gmgDetailEntry, gmgListingPlan, gmgProductUrl } from "./plan";

/**
 * Green Man Gaming. Bulk source: the store's own Algolia product index (13,595 products in each
 * of the US and GB indexes, 2026-12-03), read by the Worker itself in GameVariantId slices: 33
 * requests per region per sweep (measured; no slice hit the 1,000-hit cap), ≤ ~390 KB each. The
 * index is rebuilt about daily, so product pages (www.greenmangaming.com answers our server 406;
 * the owner home line reads them) are read for products whose index entry changed and give the
 * current price and the sale end. The home line prices in USD, so only `us` takes detail reads.
 *
 * Not registered in ADAPTERS until the shared listing runner, the home-line detail path and the
 * 24 h canary gate land (#9).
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
};
