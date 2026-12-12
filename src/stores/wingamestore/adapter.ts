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

const CANARY_MIN_PRODUCTS = 5000;
const CANARY_MIN_SPECIALS = 500;
const CANARY_MIN_PRICED = 80;
const CANARY_PAGE_TRIES = 3;
const CANARY_SLOT_MS = 6 * HOUR_MS;

export const WINGAMESTORE_DETAILS_PER_PAGE = 3;

export async function wingamestoreCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const us = WINGAMESTORE_REGIONS[0];
  const failures: string[] = [];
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
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined)
      return { productId };
    return { productId, title: meta.title, exactTitle: true, edition: meta.edition };
  },
};
