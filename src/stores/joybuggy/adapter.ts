import { majorToMinor } from "../../prices/money";
import type { CanaryResult, ListingAdapter, PlanEntry } from "../../prices/types";
import { HOUR_MS, isRecord } from "../shared";
import {
  classifyJoyBuggy,
  parseJoyBuggyDetail,
  parseJoyBuggyListing,
  parseJoyBuggyPage,
} from "./parse";
import {
  JOYBUGGY_PRODUCT_ID,
  JOYBUGGY_REGIONS,
  joyBuggyDetailEntry,
  joyBuggyPageEntry,
  joyBuggyProductUrl,
} from "./plan";

const CANARY_MIN_PRICED = 100;

function unflaggedSales(body: string): number {
  const rows: unknown = JSON.parse(body);
  if (!Array.isArray(rows)) return 0;
  return rows.filter(
    (row) =>
      isRecord(row) &&
      row.isSaleActive !== true &&
      typeof row.salePrice === "number" &&
      typeof row.price === "number" &&
      row.salePrice < row.price,
  ).length;
}

export async function joyBuggyCanary(
  read: (entry: PlanEntry) => Promise<string>,
): Promise<CanaryResult> {
  const [us] = JOYBUGGY_REGIONS;
  const failures: string[] = [];
  const body = await read({ ...joyBuggyPageEntry(us, 1), key: "joybuggy:canary:page" });
  const page = parseJoyBuggyPage(body, us);
  const priced = page.offers.filter((offer) => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced products on page 1`);
  if (page.rejected.length > 0)
    failures.push(`${page.rejected.length} rejected (${page.rejected[0].reason})`);
  // The listing clears salePrice outside a sale (0 of 4,610 rows on 2026-12-05). A discount without
  // the sale flag means the flag changed, and every sale would be written at full price.
  const unflagged = unflaggedSales(body);
  if (unflagged > 0) failures.push(`${unflagged} discounted without isSaleActive on page 1`);
  const probe = priced.find((offer) => offer.finalMinor < offer.initialMinor) ?? priced[0];
  if (probe === undefined) {
    failures.push("no priced product on page 1");
    return { failures, storeCalls: 1, productsChecked: page.offers.length };
  }
  const onSale = probe.finalMinor < probe.initialMinor;
  const platforms = parseJoyBuggyDetail(await read(joyBuggyDetailEntry(probe.productId)));
  const agrees = platforms.some(
    (platform) =>
      majorToMinor(platform.price, us.currency) === probe.initialMinor &&
      (onSale
        ? platform.salePrice !== null &&
          majorToMinor(platform.salePrice, us.currency) === probe.finalMinor
        : platform.salePrice === null),
  );
  if (!agrees)
    failures.push(
      `${probe.productId}: listing ${probe.initialMinor}/${probe.finalMinor}, product endpoint ${JSON.stringify(platforms)}`,
    );
  return { failures, storeCalls: 2, productsChecked: page.offers.length };
}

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
