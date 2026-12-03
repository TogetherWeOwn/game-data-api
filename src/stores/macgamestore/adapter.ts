import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { classifyMacGameStore, parseMacGameStoreListing, parseMacGameStoreProduct } from "./parse";
import {
  MACGAMESTORE_DETAILS_PER_PAGE, MACGAMESTORE_DETAIL_PREFIX, MACGAMESTORE_PRODUCT_ID, MACGAMESTORE_REGIONS,
  macGameStoreDetailEntry, macGameStoreListingPlan, macGameStorePageEntry, macGameStoreProductUrl,
} from "./plan";

/** Action page 1 held 50 products, all priced, of 338 on 2026-12-03. */
const CANARY_MIN_PRICED = 40;
const CANARY_MIN_TOTAL = 100;

/**
 * Two store calls: Action page 1, then the product page of its first discounted product. Passes
 * when the page parses cleanly, the product page validates as a USD price, and both show the same
 * price now and discount: the route the prices are written from, checked against the listing.
 */
export async function macGameStoreCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const [us] = MACGAMESTORE_REGIONS;
  const failures: string[] = [];
  const entry = { ...macGameStorePageEntry(us, 1, 1), key: "macgamestore:us:cat:1:1" };
  const page = parseMacGameStoreListing(await read({ ...entry, key: "macgamestore:canary:list" }), us, entry);
  const priced = page.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on Action page 1`);
  if (page.rejected.length > 0) failures.push(`${page.rejected.length} rejected (${page.rejected[0].reason})`);
  if ((page.total ?? 0) < CANARY_MIN_TOTAL) failures.push(`Action reports ${String(page.total)} products`);
  const probe = priced.find((offer) => offer.discountPercent > 0) ?? priced[0];
  if (probe === undefined) return { failures, storeCalls: 1, productsChecked: 0 };
  const detail = parseMacGameStoreProduct(await read(macGameStoreDetailEntry(probe.productId, us)), us, macGameStoreDetailEntry(probe.productId, us));
  const offer = detail.offers[0];
  if (offer?.status !== "priced") {
    failures.push(`${probe.productId}: product page ${offer?.status ?? detail.rejected[0]?.reason}`);
  } else if (offer.finalMinor !== probe.finalMinor || Math.abs(offer.discountPercent - probe.discountPercent) > 1) {
    failures.push(`${probe.productId}: listing ${probe.finalMinor} -${probe.discountPercent}%, product page ${offer.finalMinor} -${offer.discountPercent}%`);
  }
  return { failures, storeCalls: 2, productsChecked: page.offers.length + 1 };
}

/**
 * MacGameStore: the store's own category pages and product pages, read by the Worker itself
 * (plain reads from our server worked 2026-12-03). Category pages show the price now and the
 * discount but not the regular price, so they are change signals only; the product page (price,
 * was-price, sale end countdown, JSON-LD) is read for every new or changed product and written.
 * A sweep is ~190 category pages every 6 h, plus product pages on change.
 */
export const macGameStoreAdapter: ListingAdapter = {
  store: "macgamestore",
  mode: "listing",
  route: "scrape",
  fetchStep: "direct",
  apiSellable: true,
  regions: MACGAMESTORE_REGIONS,
  productIdPattern: MACGAMESTORE_PRODUCT_ID,
  productUrl: (productId) => macGameStoreProductUrl(productId),
  classify: classifyMacGameStore,
  sweepEveryMs: 6 * HOUR_MS,
  listingPlan: macGameStoreListingPlan,
  parseListing: parseMacGameStoreListing,
  listingIsSignalOnly: true,
  detailsPerPage: MACGAMESTORE_DETAILS_PER_PAGE,
  detailRequest: macGameStoreDetailEntry,
  detailKeyPrefix: MACGAMESTORE_DETAIL_PREFIX,
  parseDetail: parseMacGameStoreProduct,
  canary: macGameStoreCanary,
};
