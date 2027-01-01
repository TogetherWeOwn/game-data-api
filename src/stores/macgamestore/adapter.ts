import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer } from "../../prices/types";
import { HOUR_MS } from "../shared";
import {
  AGE_GATE,
  classifyMacGameStore,
  parseMacGameStoreListing,
  parseMacGameStoreProduct,
} from "./parse";
import {
  MACGAMESTORE_DETAILS_PER_PAGE,
  MACGAMESTORE_DETAIL_PREFIX,
  MACGAMESTORE_PRODUCT_ID,
  MACGAMESTORE_REGIONS,
  macGameStoreDetailEntry,
  macGameStoreListingPlan,
  macGameStorePageEntry,
  macGameStoreProductUrl,
} from "./plan";

const CANARY_MIN_PRICED = 40;
const CANARY_MIN_TOTAL = 100;
const CANARY_MAX_PROBES = 3;

export async function macGameStoreCanary(
  read: (entry: PlanEntry) => Promise<string>,
): Promise<CanaryResult> {
  const [us] = MACGAMESTORE_REGIONS;
  const failures: string[] = [];
  const entry = { ...macGameStorePageEntry(us, 1, 1), key: "macgamestore:us:cat:1:1" };
  const page = parseMacGameStoreListing(
    await read({ ...entry, key: "macgamestore:canary:list" }),
    us,
    entry,
  );
  const priced = page.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced products on Action page 1`);
  if (page.rejected.length > 0)
    failures.push(`${page.rejected.length} rejected (${page.rejected[0].reason})`);
  if ((page.total ?? 0) < CANARY_MIN_TOTAL)
    failures.push(`Action reports ${String(page.total)} products`);
  const discounted = priced.filter((offer) => offer.discountPercent > 0);
  const probes = (discounted.length > 0 ? discounted : priced).slice(0, CANARY_MAX_PROBES);
  let storeCalls = 1;
  for (const probe of probes) {
    const detailEntry = macGameStoreDetailEntry(probe.productId, us);
    const detail = parseMacGameStoreProduct(await read(detailEntry), us, detailEntry);
    storeCalls += 1;
    if (detail.rejected[0]?.reason === AGE_GATE) {
      if (probe === probes.at(-1))
        failures.push(`${probes.length} probed product pages all behind the age gate`);
      continue;
    }
    const offer = detail.offers[0];
    if (offer?.status !== "priced") {
      failures.push(
        `${probe.productId}: product page ${offer?.status ?? detail.rejected[0]?.reason}`,
      );
    } else if (
      offer.finalMinor !== probe.finalMinor ||
      Math.abs(offer.discountPercent - probe.discountPercent) > 1
    ) {
      failures.push(
        `${probe.productId}: listing ${probe.finalMinor} -${probe.discountPercent}%, product page ${offer.finalMinor} -${offer.discountPercent}%`,
      );
    }
    break;
  }
  if (probes.length === 0) failures.push("no priced product to probe");
  return { failures, storeCalls, productsChecked: page.offers.length + storeCalls - 1 };
}

export const macGameStoreAdapter: ListingAdapter = {
  store: "macgamestore",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: MACGAMESTORE_REGIONS,
  productIdPattern: MACGAMESTORE_PRODUCT_ID,
  productUrl: (productId) => macGameStoreProductUrl(productId),
  classify: classifyMacGameStore,
  emptyRedirectNeedsBody: true,
  sweepEveryMs: 12 * HOUR_MS,
  listingPlan: macGameStoreListingPlan,
  parseListing: parseMacGameStoreListing,
  listingIsSignalOnly: true,
  detailsPerPage: MACGAMESTORE_DETAILS_PER_PAGE,
  detailRequest: macGameStoreDetailEntry,
  detailKeyPrefix: MACGAMESTORE_DETAIL_PREFIX,
  parseDetail: parseMacGameStoreProduct,
  canary: macGameStoreCanary,
};
