import type { CanaryResult, ListingAdapter, PlanEntry } from "../../prices/types";
import { parseGmgProductPage, parseGmgSlice } from "./parse";
import { GMG_PRODUCT_ID, GMG_REGIONS, gmgDetailEntry, gmgListingPlan, gmgProductUrl, gmgSliceEntry } from "./plan";

const HOUR_MS = 3_600_000;
/** Recent ids: 921 products, ~580 priced in the US on 2026-12-03. */
export const GMG_CANARY_ENTRY: PlanEntry = gmgSliceEntry(GMG_REGIONS[0], 58_000, 60_000);
const MIN_PRICED = 200;

/**
 * One store call: the slice of recent GameVariantIds must be complete (not over the cap), parse
 * cleanly and hold enough priced products. The product-page cross-check joins once the home-line
 * collector ingest exists (the Worker's own reads of product pages get 406).
 */
export async function gmgCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const slice = parseGmgSlice(await read(GMG_CANARY_ENTRY), GMG_REGIONS[0], GMG_CANARY_ENTRY);
  const failures: string[] = [];
  if (slice.next !== undefined) failures.push("canary slice is over the hit cap or its count is estimated");
  if (slice.rejected.length > 0) failures.push(`${slice.rejected.length} rejected: ${slice.rejected[0].reason}`);
  const priced = slice.offers.filter((offer) => offer.status === "priced").length;
  if (slice.next === undefined && priced < MIN_PRICED) failures.push(`only ${priced} priced products in the canary slice`);
  return { failures, storeCalls: 1, productsChecked: slice.offers.length + slice.rejected.length };
}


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
  sweepEveryMs: 6 * HOUR_MS,
  canary: gmgCanary,
  productIdPattern: GMG_PRODUCT_ID,
  productUrl: (productId) => gmgProductUrl(productId),
  listingPlan: gmgListingPlan,
  parseListing: parseGmgSlice,
  detailRequest: gmgDetailEntry,
  parseDetail: parseGmgProductPage,
  listingIsSignalOnly: true,
};
