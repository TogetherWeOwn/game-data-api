import {
  FetchFailure,
  type CanaryResult,
  type ListingAdapter,
  type PlanEntry,
  type PricedOffer,
  type ResponseClass,
} from "../../prices/types";
import { HOUR_MS } from "../shared";
import {
  parseWingamestoreListing,
  parseWingamestoreProduct,
  wingamestoreProductData,
} from "./parse";
import {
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
 * Product page reads one listing page may ask for per sweep. Listing pages are chained (parse.ts),
 * so a relayed page adds one listing page and at most this many product reads to the collector's
 * queue; with 4 workers, 3 product reads per listing page keeps the queue from growing at any read
 * latency, so no ticket waits long. The first sweeps read every product once (~8.6k pages, about
 * a week); after that only new or changed products and the 28-day revalidation are read.
 */
export const WINGAMESTORE_DETAILS_PER_PAGE = 3;

/**
 * Store calls: page 1 of the Specials and of every product, then a discounted product's own page.
 * Both listings must parse cleanly with enough priced products and their usual size, and the
 * product page must agree with the Specials page on the price now and show a higher regular price:
 * that proves the route the written prices come from.
 */
export async function wingamestoreCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const us = WINGAMESTORE_REGIONS[0];
  const failures: string[] = [];
  // The sweep's own page parser, so the canary fails on whatever would fail a sweep's first page
  // (an oversized page, an absurd page count).
  const hotEntry = wingamestorePageEntry(us, "hot", 1);
  const fullEntry = wingamestorePageEntry(us, "full", 1);
  const specials = parseWingamestoreListing(await read(hotEntry), us, hotEntry);
  const all = parseWingamestoreListing(await read(fullEntry), us, fullEntry);
  let storeCalls = 2;
  if ((specials.total ?? 0) < CANARY_MIN_SPECIALS)
    failures.push(`only ${specials.total ?? 0} products on sale`);
  if ((all.total ?? 0) < CANARY_MIN_PRODUCTS) failures.push(`only ${all.total ?? 0} products`);
  const discounted = specials.offers.filter(
    (offer): offer is PricedOffer => offer.status === "priced" && offer.discountPercent > 0,
  );
  if (discounted.length < CANARY_MIN_PRICED)
    failures.push(`only ${discounted.length} discounted prices on Specials page 1`);
  const priced = all.offers.filter((offer) => offer.status === "priced").length;
  if (priced < CANARY_MIN_PRICED) failures.push(`only ${priced} priced products on page 1`);
  const rejected = [...specials.rejected, ...all.rejected];
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);

  // A different sample each 6 h slot (the same for every request of one run).
  const start = discounted.length === 0 ? 0 : Math.floor(now / CANARY_SLOT_MS) % discounted.length;
  const sample = [...discounted.slice(start), ...discounted.slice(0, start)].slice(
    0,
    CANARY_PAGE_TRIES,
  );
  const pageFailures: string[] = [];
  let validated = false;
  for (const listed of sample) {
    const entry = wingamestoreDetailEntry(listed.productId, us);
    storeCalls += 1;
    let body: string;
    try {
      body = await read(entry);
    } catch (error) {
      // A product that left the store since the listing was built: try the next one. Blocks propagate.
      if (error instanceof FetchFailure && error.signal.startsWith("canary_empty")) {
        pageFailures.push(`${listed.productId}: page gone`);
        continue;
      }
      throw error;
    }
    const page = parseWingamestoreProduct(body, us, entry);
    const [offer] = page.offers;
    if (offer?.status !== "priced") {
      pageFailures.push(
        `${listed.productId}: ${page.rejected[0]?.reason ?? `page says ${offer?.status ?? "nothing"}`}`,
      );
    } else if (offer.finalMinor !== listed.finalMinor || offer.initialMinor <= offer.finalMinor) {
      pageFailures.push(
        `${listed.productId}: page ${offer.initialMinor}->${offer.finalMinor}, Specials ${listed.finalMinor}`,
      );
    } else {
      validated = true;
      break;
    }
  }
  if (!validated)
    failures.push(
      `no product page validated (${pageFailures.join("; ") || "no discounted product to read"})`,
    );
  return {
    failures,
    storeCalls,
    productsChecked: specials.offers.length + all.offers.length + rejected.length + storeCalls - 2,
  };
}

/**
 * The collector relays page-read's answer (the browser has followed any redirect). A listing page,
 * a product page or the store's home page is a store answer (ok), and the parser judges it: an
 * unknown or removed product lands on the home page, which the product parser rejects (the
 * product is not validated and goes stale), while a listing that lands there fails as not a
 * listing page. A missing page (404/410) is empty. A rate limit, a server error, a redirect that
 * was not followed or any other page (a challenge) is a block.
 */
export function classifyWingamestore(response: {
  status: number;
  location: string | null;
  body: string;
}): ResponseClass {
  const { status, body } = response;
  if (status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400))
    return "blocked";
  if (status === 404 || status === 410) return "empty";
  if (status !== 200) return "broken";
  return body.includes('<span id="list-results-total">') ||
    wingamestoreProductData(body) !== null ||
    HOME_PAGE.test(body)
    ? "ok"
    : "blocked";
}

/** The store's home page, where an unknown product id lands. */
const HOME_PAGE = /<body id="home-page"/;

/**
 * WinGameStore: the store's public listing and product pages. It has no feed or JSON API, so the
 * pages are scraped, and scraping goes only through Camoufox on the owner's home line (page-read,
 * caller `game-data-api:PRICE-WINGAMESTORE`; docs/internals/01_architecture.md, Data sources). USD only. The listing shows
 * only the price now and the discount percent, so its entries are change signals
 * (`listingIsSignalOnly`): every new or changed product is read from its own page, which has the
 * regular price and a timed sale's end, and only that page's price is written. Full sweep (87 pages of 100, chained) every 12 h and the Specials (34 pages) every
 * 3 h: ~450 listing reads a day.
 */
export const wingamestoreAdapter: ListingAdapter = {
  store: "wingamestore",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: WINGAMESTORE_REGIONS,
  productIdPattern: WINGAMESTORE_PRODUCT_ID,
  productUrl: wingamestoreProductUrl,
  classify: classifyWingamestore,
  sweepEveryMs: 12 * HOUR_MS,
  listingPlan: (region) => [wingamestorePageEntry(region, "full", 1)],
  parseListing: parseWingamestoreListing,
  hotListingPlan: (region) => [wingamestorePageEntry(region, "hot", 1)],
  hotSweepEveryMs: 3 * HOUR_MS,
  canary: wingamestoreCanary,
  detailRequest: wingamestoreDetailEntry,
  parseDetail: parseWingamestoreProduct,
  listingIsSignalOnly: true,
  detailsPerPage: WINGAMESTORE_DETAILS_PER_PAGE,
  // Titles are the only evidence: games link by exact title; add-ons and bundles never link.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined)
      return { productId };
    return { productId, title: meta.title, exactTitle: true, edition: meta.edition };
  },
};
