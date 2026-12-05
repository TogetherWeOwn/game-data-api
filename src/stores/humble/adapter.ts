import { FetchFailure, MissingRelayBody, type CanaryResult, type ListingAdapter, type ListingParse, type PlanEntry, type PricedOffer, type Region, type ResponseClass } from "../../prices/types";
import { hasFlight, isAgeGate, parseEmbeddedPrices, parseSearchCards, parseSearchPage } from "./parse";
import { HUMBLE_PRODUCT_ID, HUMBLE_REGIONS, HUMBLE_SORTS, entryKind, humbleProductUrl, productEntry, searchEntry, storeFrontEntry } from "./plan";

const HOUR_MS = 3_600_000;

/** Full sweep: two sorts × 20 search pages, plus each found product's page (~2,000 reads). */
export const HUMBLE_SWEEP_EVERY_MS = 24 * HOUR_MS;
/** HOT sweep: the store front, one read with exact prices for 63 to ~309 products (its feeds vary). */
export const HUMBLE_HOT_SWEEP_EVERY_MS = 2 * HOUR_MS;

/**
 * The store front's server-rendered feeds vary: ~309 priced products in the morning of 2026-12-03,
 * 63 (88 price objects, none rejected, on two reads) that evening. Below 40 is a broken read.
 */
const CANARY_MIN_PRICED = 40;
const CANARY_MIN_SEARCH_CARDS = 25;
/**
 * Product pages the canary tries for one without an age check. Mature titles cluster near the top
 * of the store front (3 of the first 3 on 2026-12-03), so it tries several, starting at a point
 * that moves every hour. Two more reads than the front and search stay under the ingest's 16.
 */
const CANARY_PRODUCT_TRIES = 8;

/**
 * Errors the canary must not turn into a failure line: a block (the runner backs the store off
 * only when it sees one) and the ingest asking the collector for a response not relayed yet.
 */
function mustPropagate(error: unknown): boolean {
  return error instanceof MissingRelayBody || (error instanceof FetchFailure && error.blocked);
}

/**
 * Live canary (pipeline §3a) over every step the sweeps use: the store front (HOT, exact prices),
 * search page 1 (discovery) and one product page, whose price must equal the store front's for
 * the same product (two official renderings of one price). Fails on a thin page, any rejected
 * entry, a sale that already ended, or any disagreement.
 */
export async function humbleCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const us = HUMBLE_REGIONS[0];
  const failures: string[] = [];
  const front = parseEmbeddedPrices(await read(storeFrontEntry(us)), us);
  const priced = front.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on the store front`);
  if (front.rejected.length > 0) failures.push(`${front.rejected.length} rejected: ${front.rejected[0].reason}`);
  const ended = priced.find((offer) => typeof offer.saleEndsAt === "number" && offer.saleEndsAt <= now);
  if (ended) failures.push(`${ended.productId}: sale ended ${new Date(ended.saleEndsAt!).toISOString()}`);

  let storeCalls = 1;
  let productsChecked = front.offers.length + front.rejected.length;
  try {
    const search = parseSearchCards(await read(searchEntry(us, "bestselling", 1)));
    storeCalls += 1;
    // A page captured before its results rendered is a bad read, not a thin store: the home-line
    // collector re-reads it after a pause and never relays it, so one that arrives says so.
    if (search.placeholders > 0) failures.push(`search page 1: still loading (${search.placeholders} placeholder cards)`);
    else if (search.slugs.length < CANARY_MIN_SEARCH_CARDS) failures.push(`search page 1: only ${search.slugs.length} products`);
  } catch (error) {
    if (mustPropagate(error)) throw error;
    storeCalls += 1;
    failures.push(`search page 1: ${String(error)}`);
  }
  // Mature titles' pages sit behind an age check without a price; try the next product then.
  let compared = false;
  const start = priced.length === 0 ? 0 : Math.floor(now / HOUR_MS) % priced.length;
  const samples = [...priced.slice(start), ...priced.slice(0, start)].slice(0, CANARY_PRODUCT_TRIES);
  for (const sample of samples) {
    let page: string;
    try {
      page = await read(productEntry(us, sample.productId));
    } catch (error) {
      if (mustPropagate(error)) throw error;
      storeCalls += 1;
      failures.push(`${sample.productId} product page: ${String(error)}`);
      compared = true;
      break;
    }
    storeCalls += 1;
    if (isAgeGate(page)) continue;
    compared = true;
    productsChecked += 1;
    const own = parseEmbeddedPrices(page, us).offers.find((offer) => offer.productId === sample.productId);
    if (own === undefined || own.status !== "priced") failures.push(`${sample.productId}: no price on its product page`);
    else if (own.initialMinor !== sample.initialMinor || own.finalMinor !== sample.finalMinor) {
      failures.push(`${sample.productId}: store front ${sample.initialMinor}/${sample.finalMinor}, product page ${own.initialMinor}/${own.finalMinor}`);
    }
    break;
  }
  if (!compared && priced.length > 0) failures.push(`no product page without an age check among ${samples.length} tried`);
  return { failures, storeCalls, productsChecked };
}

/**
 * The collector relays page-read's answer. Cloudflare's challenge page, a rate limit, any
 * redirect (Humble sends signed-out readers to log in) or a sign-in page is a block; a removed
 * product (404) is an empty answer; anything else that is not a store page is broken.
 */
export function classifyHumble(response: { status: number; location: string | null; body: string }): ResponseClass {
  const challenge = /<title>\s*(?:Just a moment|Attention Required)|\bcf-chl-/i.test(response.body);
  const signIn = /<title>[^<]*\b(?:log ?in|sign ?in)\b/i.test(response.body);
  if (challenge || signIn || [403, 429, 503].includes(response.status)) return "blocked";
  if (response.status >= 300 && response.status < 400) return "blocked";
  if (response.status === 404 || response.status === 410) return "empty";
  if (response.status !== 200) return "broken";
  return /<html/i.test(response.body) ? "ok" : "broken";
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = entryKind(entry.key);
  if (kind.region !== region.code) throw new Error(`humble entry ${entry.key} read for region ${region.code}`);
  if (kind.kind === "search") return parseSearchPage(body, region, kind.sort, kind.page);
  if (kind.kind === "product" && isAgeGate(body)) return { offers: [], rejected: [] };
  // A page without a flight stream is not a store page (an error or interstitial page).
  if (!hasFlight(body)) throw new Error(`humble ${kind.kind} page without store data`);
  // A product page also carries the prices of the feeds it shows; a withdrawn product's page
  // redirects to the store front, whose prices are just as exact.
  const parsed = parseEmbeddedPrices(body, region);
  if (kind.kind === "store" && parsed.offers.length + parsed.rejected.length === 0) {
    throw new Error("humble store front without prices");
  }
  return parsed;
}

/**
 * Humble Store: rendered pages read through the owner's home line (`scrape`, `home_proxy`), see
 * plan.ts for the route. Measured 2026-12-03 on the home line: store front 1 read / 309 exact
 * prices, a search page 1 read / 50 cards, a product page 1 read / 1 exact price. A full sweep is
 * 40 search pages plus up to 2,000 product pages (the two sorts overlap); the HOT sweep is 1 read.
 * At a daily full sweep and a 2 h HOT sweep that is up to ~2,050 home-line reads a day, about 10%
 * of the 13-store estimate (pipeline §3). Reading a product page only when its card's price moved
 * needs per-product listing state in the runner: a phase 2 follow-up.
 *
 * Read by the home-line collector (scripts/collect-home-line.mjs humble) through the signed
 * ingest; the runner's canary gate (6 passing runs in a row) holds publishing until the route has passed.
 */
export const humbleAdapter: ListingAdapter = {
  store: "humble",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: HUMBLE_REGIONS,
  productIdPattern: HUMBLE_PRODUCT_ID,
  productUrl: (productId) => humbleProductUrl(productId),
  productUrlById: true,
  classify: classifyHumble,
  listingPlan: (region) => HUMBLE_SORTS.map((sort) => searchEntry(region, sort, 1)),
  parseListing,
  sweepEveryMs: HUMBLE_SWEEP_EVERY_MS,
  hotListingPlan: (region) => [storeFrontEntry(region)],
  hotSweepEveryMs: HUMBLE_HOT_SWEEP_EVERY_MS,
  canary: humbleCanary,
};
