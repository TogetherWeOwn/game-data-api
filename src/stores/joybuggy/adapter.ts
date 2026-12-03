import { majorToMinor } from "../../prices/money";
import type { CanaryResult, ListingAdapter, PlanEntry } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { classifyJoyBuggy, parseJoyBuggyDetail, parseJoyBuggyListing, parseJoyBuggyPage } from "./parse";
import { JOYBUGGY_PRODUCT_ID, JOYBUGGY_REGIONS, joyBuggyDetailEntry, joyBuggyPageEntry, joyBuggyProductUrl } from "./plan";

/** A live page 1 held 200 products on 2026-12-03, 131 of them in stock with a worldwide or North American key. */
const CANARY_MIN_PRICED = 100;

/**
 * Two store calls: catalog page 1, then the product endpoint for the first discounted product on
 * it. Passes when the page parses cleanly with enough priced products and the product endpoint
 * shows the same regular and sale price: a second view of the same price.
 */
export async function joyBuggyCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const [us] = JOYBUGGY_REGIONS;
  const failures: string[] = [];
  const page = parseJoyBuggyPage(await read({ ...joyBuggyPageEntry(us, 1), key: "joybuggy:canary:page" }), us);
  const priced = page.offers.filter((offer) => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on page 1`);
  if (page.rejected.length > 0) failures.push(`${page.rejected.length} rejected (${page.rejected[0].reason})`);
  const probe = priced.find((offer) => offer.finalMinor < offer.initialMinor);
  if (probe === undefined) {
    failures.push("no discounted product on page 1");
    return { failures, storeCalls: 1, productsChecked: page.offers.length };
  }
  const platforms = parseJoyBuggyDetail(await read(joyBuggyDetailEntry(probe.productId)));
  const agrees = platforms.some(
    (platform) =>
      majorToMinor(platform.price, us.currency) === probe.initialMinor &&
      platform.salePrice !== null &&
      majorToMinor(platform.salePrice, us.currency) === probe.finalMinor,
  );
  if (!agrees) failures.push(`${probe.productId}: listing ${probe.initialMinor}/${probe.finalMinor}, product endpoint ${JSON.stringify(platforms)}`);
  return { failures, storeCalls: 2, productsChecked: page.offers.length };
}

/**
 * JoyBuggy: the storefront's own product API, read by the Worker itself (the API answered plain
 * reads from our server 2026-12-03; the HTML pages sit behind a Cloudflare challenge). One USD
 * price per product, ~23 pages of 200, every 6 h (WARM).
 */
export const joyBuggyAdapter: ListingAdapter = {
  store: "joybuggy",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: JOYBUGGY_REGIONS,
  productIdPattern: JOYBUGGY_PRODUCT_ID,
  productUrl: joyBuggyProductUrl,
  // List pages are JSON arrays, which the default rules (a body must start with "{") would block.
  classify: classifyJoyBuggy,
  sweepEveryMs: 6 * HOUR_MS,
  listingPlan: (region) => [joyBuggyPageEntry(region, 1)],
  parseListing: parseJoyBuggyListing,
  canary: joyBuggyCanary,
};
