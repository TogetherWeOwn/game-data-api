import type { CanaryResult, ListingAdapter, ListingParse, PlanEntry, PricedOffer, Region, ResponseClass } from "../../prices/types";
import { HOUR_MS, isRecord, parseJson } from "../shared";
import { checkPage, parseHits, parseKeyEntry, parseKeyResponse, parseQueries } from "./parse";
import {
  ALLYOUPLAY_KEY_URL,
  ALLYOUPLAY_PRODUCT_ID,
  ALLYOUPLAY_REGIONS,
  allyouplayProductUrl,
  entryKind,
  keyEntry,
  queryEntries,
} from "./plan";

/** Full sweep: ~8k products, 1 key read + ~40 Algolia requests per region. */
export const ALLYOUPLAY_SWEEP_EVERY_MS = 6 * HOUR_MS;
/** Discounted products only (~1.4k in USD on 2026-12-03). */
export const ALLYOUPLAY_HOT_SWEEP_EVERY_MS = 3 * HOUR_MS;

/** 6,388 games, DLC and bundles were sellable in the US on 2026-12-03. */
const CANARY_MIN_US_PRODUCTS = 4000;
/** The canary's floor for priced discounted products on one US page (50 hits). */
const CANARY_MIN_PRICED = 30;

/**
 * Live canary (pipeline §3a): a fresh key from the home line, then one US multi-query: page 0 of
 * the discounted products and page 0 of every product, across all ids. Fails on a result that is
 * not the page asked for, a thin page or listing, or any rejected entry.
 */
export async function allyouplayCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const us = ALLYOUPLAY_REGIONS[0];
  const { key } = parseKeyResponse(await read(keyEntry(us, "hot")));
  const all = { lo: 0, hi: 2_147_483_647, page: 0 };
  const [hot] = queryEntries(us, "hot", key, [all], () => "canary");
  const [full] = queryEntries(us, "full", key, [all], () => "canary");
  const hotBody = JSON.parse(hot.init!.body!) as { requests: unknown[] };
  const fullBody = JSON.parse(full.init!.body!) as { requests: unknown[] };
  const entry = { ...hot, init: { ...hot.init, body: JSON.stringify({ requests: [...hotBody.requests, ...fullBody.requests] }) } };
  const response = parseJson(await read(entry));
  const results = isRecord(response) && Array.isArray(response.results) ? response.results : [];
  const failures: string[] = [];
  if (results.length !== 2) return { failures: ["no results"], storeCalls: 2, productsChecked: 0 };
  let productsChecked = 0;
  const checks = [
    { name: "discounted", min: CANARY_MIN_PRICED, minHits: CANARY_MIN_PRICED, onSale: true },
    { name: "US", min: CANARY_MIN_PRICED, minHits: CANARY_MIN_US_PRODUCTS, onSale: false },
  ];
  checks.forEach((check, index) => {
    const result: unknown = results[index];
    if (!isRecord(result)) {
      failures.push(`${check.name}: not a result`);
      return;
    }
    try {
      checkPage(result, 0, check.name);
    } catch (error) {
      failures.push(String((error as Error).message));
      return;
    }
    const nbHits = result.nbHits as number;
    const parsed = parseHits(result.hits, us);
    productsChecked += parsed.offers.length + parsed.rejected.length;
    const priced = parsed.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && (!check.onSale || offer.finalMinor < offer.initialMinor));
    if (nbHits < check.minHits) failures.push(`${check.name}: only ${nbHits} products in the index`);
    if (priced.length < check.min) failures.push(`${check.name}: only ${priced.length} priced products on page 1`);
    if (parsed.rejected.length > 0) failures.push(`${check.name}: ${parsed.rejected.length} rejected: ${parsed.rejected[0].reason}`);
  });
  return { failures, storeCalls: 2, productsChecked };
}

/**
 * The key read comes back through the collector (page-read): Cloudflare's block or challenge page
 * is a block. Algolia answers an expired or wrong key, or a missing Referer, with a JSON 4xx: the
 * read is lost (`broken`), the store is not blocked.
 */
export function classifyAllyouplay(response: { status: number; location: string | null; body: string }): ResponseClass {
  const json = response.body.trimStart().startsWith("{");
  if (response.status === 200) return json ? "ok" : "blocked";
  if ((response.status === 400 || response.status === 403) && json) return "broken";
  return "blocked";
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = entryKind(entry.key);
  if (kind.region !== region.code) throw new Error(`allyouplay entry ${entry.key} read for region ${region.code}`);
  return kind.isKey ? parseKeyEntry(body, region, kind.sweep) : parseQueries(body, region, entry, kind.sweep);
}

/**
 * AllYouPlay (Ananda Digital Technologies B.V., an authorised publisher-key retailer): the
 * storefront's own Algolia index (`store_api`). Only the one-hour search key needs the home line;
 * the collector relays it and the Worker reads every Algolia request itself (`readsDirectly`).
 * Measured 2026-12-03: 8,287 records, prices in up to 20 currencies each, exact to the cent.
 * Per region a full sweep is 1 home-line read + ~40 Algolia requests (5 page-0 requests, then one
 * per slice with further pages), a HOT sweep 1 + ~14: at 4 full and 8 HOT sweeps a day over 5
 * regions, ~60 home-line reads and ~1,400 Algolia requests a day.
 *
 * The key is bound to the store's server country (NL) and every query filters on the region's
 * country: a product sold in the region but not in NL is missed rather than mispriced. Sale ends
 * are not published.
 */
export const allyouplayAdapter: ListingAdapter = {
  store: "allyouplay",
  mode: "listing",
  route: "store_api",
  fetchStep: "home_proxy",
  priceFetchStep: "direct",
  apiSellable: true,
  regions: ALLYOUPLAY_REGIONS,
  productIdPattern: ALLYOUPLAY_PRODUCT_ID,
  productUrl: (_productId, _region, slug) => allyouplayProductUrl(slug),
  classify: classifyAllyouplay,
  listingPlan: (region) => [keyEntry(region, "full")],
  parseListing,
  sweepEveryMs: ALLYOUPLAY_SWEEP_EVERY_MS,
  hotListingPlan: (region) => [keyEntry(region, "hot")],
  hotSweepEveryMs: ALLYOUPLAY_HOT_SWEEP_EVERY_MS,
  canary: allyouplayCanary,
  readsDirectly: (entry) => entry.url !== ALLYOUPLAY_KEY_URL,
  // Query entries carry the one-hour search key: a lost one is not re-issued once it may have
  // expired (Algolia would refuse it); the next sweep fetches a fresh key.
  followupReissueMs: 50 * 60_000,
};
