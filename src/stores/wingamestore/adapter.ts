import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer, ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseWingamestoreListing, parseWingamestorePage, parseWingamestoreProduct, wingamestoreProductData } from "./parse";
import {
  WINGAMESTORE_ORIGIN,
  WINGAMESTORE_PRODUCT_ID,
  WINGAMESTORE_REGIONS,
  wingamestoreDetailEntry,
  wingamestorePageEntry,
  wingamestoreProductUrl,
} from "./plan";

/** Live 2026-12-03: 8,624 products, 3,393 of them on sale. */
const CANARY_MIN_PRODUCTS = 5000;
const CANARY_MIN_SPECIALS = 500;
/** Priced entries page 1 of each listing must hold (100 a page). */
const CANARY_MIN_PRICED = 80;
/** Product pages the canary tries in turn: a sale can end between the listing and the page read. */
const CANARY_PAGE_TRIES = 3;
const CANARY_SLOT_MS = 6 * HOUR_MS;

/**
 * Product page reads one listing page may ask for per sweep. The first sweeps read every product
 * once (~8.6k pages, 40 per page x 87 pages a sweep: about a day); after that only new or changed
 * products and the 28-day revalidation are read.
 */
export const WINGAMESTORE_DETAILS_PER_PAGE = 40;

/**
 * Store calls: page 1 of the Specials and of every product, then a discounted product's own page.
 * Both listings must parse cleanly with enough priced products and their usual size, and the
 * product page must agree with the Specials page on the price now and show a higher regular price:
 * that proves the route the written prices come from.
 */
export async function wingamestoreCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const us = WINGAMESTORE_REGIONS[0];
  const failures: string[] = [];
  const specials = parseWingamestorePage(await read(wingamestorePageEntry(us, "hot", 1)), us);
  const all = parseWingamestorePage(await read(wingamestorePageEntry(us, "full", 1)), us);
  let storeCalls = 2;
  if (specials.total < CANARY_MIN_SPECIALS) failures.push(`only ${specials.total} products on sale`);
  if (all.total < CANARY_MIN_PRODUCTS) failures.push(`only ${all.total} products`);
  const discounted = specials.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && offer.discountPercent > 0);
  if (discounted.length < CANARY_MIN_PRICED) failures.push(`only ${discounted.length} discounted prices on Specials page 1`);
  const priced = all.offers.filter((offer) => offer.status === "priced").length;
  if (priced < CANARY_MIN_PRICED) failures.push(`only ${priced} priced products on page 1`);
  const rejected = [...specials.rejected, ...all.rejected];
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);

  // A different sample each 6 h slot (the same for every request of one run).
  const start = discounted.length === 0 ? 0 : Math.floor(now / CANARY_SLOT_MS) % discounted.length;
  const sample = [...discounted.slice(start), ...discounted.slice(0, start)].slice(0, CANARY_PAGE_TRIES);
  const pageFailures: string[] = [];
  let validated = false;
  for (const listed of sample) {
    const entry = wingamestoreDetailEntry(listed.productId, us);
    storeCalls += 1;
    const page = parseWingamestoreProduct(await read(entry), us, entry);
    const [offer] = page.offers;
    if (offer?.status !== "priced") {
      pageFailures.push(`${listed.productId}: ${page.rejected[0]?.reason ?? `page says ${offer?.status ?? "nothing"}`}`);
    } else if (offer.finalMinor !== listed.finalMinor || offer.initialMinor <= offer.finalMinor) {
      pageFailures.push(`${listed.productId}: page ${offer.initialMinor}->${offer.finalMinor}, Specials ${listed.finalMinor}`);
    } else {
      validated = true;
      break;
    }
  }
  if (!validated) failures.push(`no product page validated (${pageFailures.join("; ") || "no discounted product to read"})`);
  return { failures, storeCalls, productsChecked: specials.offers.length + all.offers.length + rejected.length + storeCalls - 2 };
}

/**
 * A listing or product page is ok; a rate limit, a server error or a page without listing or
 * product data (a challenge) is a block. An unknown or removed product redirects to the home page
 * (or answers 404): empty, so the product is not validated and goes stale.
 */
export function classifyWingamestore(response: { status: number; location: string | null; body: string }): ResponseClass {
  const { status, location, body } = response;
  if (status === 403 || status === 429 || status >= 500) return "blocked";
  if (status >= 300 && status < 400) {
    return location === `${WINGAMESTORE_ORIGIN}/` || location === "/" ? "empty" : "blocked";
  }
  if (status === 404 || status === 410) return "empty";
  if (status !== 200) return "broken";
  return body.includes('<span id="list-results-total">') || wingamestoreProductData(body) !== null ? "ok" : "blocked";
}

/**
 * WinGameStore: server-rendered listing and product pages, read by the Worker itself (plain reads
 * from our server worked 2026-12-03). USD only. The listing shows only the price now and the
 * discount percent, so its entries are change signals (`listingIsSignalOnly`): every new or changed
 * product is read from its own page, which has the regular price and a timed sale's end, and only
 * that page's price is written. Full sweep (87 pages of 100) every 6 h, Specials (34 pages) every 2 h.
 */
export const wingamestoreAdapter: ListingAdapter = {
  store: "wingamestore",
  mode: "listing",
  route: "scrape",
  fetchStep: "direct",
  apiSellable: true,
  regions: WINGAMESTORE_REGIONS,
  productIdPattern: WINGAMESTORE_PRODUCT_ID,
  productUrl: wingamestoreProductUrl,
  classify: classifyWingamestore,
  sweepEveryMs: 6 * HOUR_MS,
  listingPlan: (region) => [wingamestorePageEntry(region, "full", 1)],
  parseListing: parseWingamestoreListing,
  hotListingPlan: (region) => [wingamestorePageEntry(region, "hot", 1)],
  hotSweepEveryMs: 2 * HOUR_MS,
  canary: wingamestoreCanary,
  detailRequest: wingamestoreDetailEntry,
  parseDetail: parseWingamestoreProduct,
  listingIsSignalOnly: true,
  detailsPerPage: WINGAMESTORE_DETAILS_PER_PAGE,
  // Titles are the only evidence: games link by exact title; add-ons and bundles never link.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" || meta.title === undefined) return { productId };
    return { productId, title: meta.title, exactTitle: true };
  },
};
