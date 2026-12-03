import type { ListingAdapter, ParseResult, PlanEntry, Region, ResponseClass } from "../../prices/types";
import { isAgeGate, parseEmbeddedPrices, parseSearchPage } from "./parse";
import { HUMBLE_PRODUCT_ID, HUMBLE_REGIONS, HUMBLE_SORTS, entryKind, humbleProductUrl, searchEntry, storeFrontEntry } from "./plan";

const HOUR_MS = 3_600_000;

/** Full sweep: two sorts × 20 search pages, plus each found product's page (~2,000 reads). */
export const HUMBLE_SWEEP_EVERY_MS = 24 * HOUR_MS;
/** HOT sweep: the store front, one read with exact prices for ~309 products. */
export const HUMBLE_HOT_SWEEP_EVERY_MS = 2 * HOUR_MS;

const CANARY_MIN_PRICED = 100;

export interface HumbleCanaryResult {
  failures: string[];
  storeCalls: number;
  productsChecked: number;
}

/**
 * Live canary (pipeline §3a): the store front, a page of HOT products with exact prices. Fails on
 * a thin page, any rejected entry, or a sale that already ended.
 */
export async function humbleCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<HumbleCanaryResult> {
  const us = HUMBLE_REGIONS[0];
  const parsed = parseEmbeddedPrices(await read(storeFrontEntry(us)), us);
  const priced = parsed.offers.filter((offer) => offer.status === "priced");
  const failures: string[] = [];
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on the store front`);
  if (parsed.rejected.length > 0) failures.push(`${parsed.rejected.length} rejected: ${parsed.rejected[0].reason}`);
  const ended = priced.find((offer) => typeof offer.saleEndsAt === "number" && offer.saleEndsAt <= now);
  if (ended) failures.push(`${ended.productId}: sale ended ${new Date(ended.saleEndsAt!).toISOString()}`);
  return { failures, storeCalls: 1, productsChecked: parsed.offers.length + parsed.rejected.length };
}

/**
 * The collector relays page-read's answer. A Cloudflare challenge is a block; a removed product
 * (404) is an empty answer; anything else that is not a page is broken.
 */
export function classifyHumble(response: { status: number; location: string | null; body: string }): ResponseClass {
  const challenge = /<title>(?:Just a moment|Attention Required)|cf-chl-|challenge-platform/i.test(response.body);
  if (challenge || response.status === 403 || response.status === 429 || response.status === 503) return "blocked";
  if (response.status === 404 || response.status === 410) return "empty";
  if (response.status !== 200) return "broken";
  return /<html/i.test(response.body) ? "ok" : "broken";
}

function parseListing(body: string, region: Region, entry: PlanEntry): ParseResult & { total?: number; next?: PlanEntry[] } {
  const kind = entryKind(entry.key);
  if (kind.region !== region.code) throw new Error(`humble entry ${entry.key} read for region ${region.code}`);
  if (kind.kind === "search") return parseSearchPage(body, region, kind.sort, kind.page);
  if (kind.kind === "product" && isAgeGate(body)) return { offers: [], rejected: [] };
  // A product page also carries the prices of the feeds it shows; a withdrawn product's page
  // redirects to the store front, whose prices are just as exact.
  return parseEmbeddedPrices(body, region);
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
 * Phase 2 (after the shared listing runner, #9, and the home-line ingest, #13) attaches
 * `sweepEveryMs`, `hotSweepEveryMs`, `hotListingPlan` and `canary` and registers the adapter.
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
  classify: classifyHumble,
  listingPlan: (region) => HUMBLE_SORTS.map((sort) => searchEntry(region, sort, 1)),
  parseListing,
};

export const humbleHotListingPlan = (region: Region): PlanEntry[] => [storeFrontEntry(region)];
