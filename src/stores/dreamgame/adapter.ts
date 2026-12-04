import type { CanaryResult, ListingAdapter, ListingParse, PlanEntry, PricedOffer, Region, ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseListingPage } from "./parse";
import { DREAMGAME_PRODUCT_ID, DREAMGAME_REGIONS, dreamgameProductUrl, entryKind, pageEntry } from "./plan";

/** Full sweep: ~93 home-line reads (2,218 games). */
export const DREAMGAME_SWEEP_EVERY_MS = 24 * HOUR_MS;
/** Dream Deals: ~16 reads (370 discounted products). */
export const DREAMGAME_HOT_SWEEP_EVERY_MS = 4 * HOUR_MS;

const CANARY_MIN_GAMES = 1000;
const CANARY_MIN_DEALS = 50;
const CANARY_MIN_DISCOUNTED = 5;
const CANARY_MIN_PRICED = 12;

/**
 * Live canary (pipeline §3a): page 1 of the deals and of every game. Fails on a thin listing, a
 * deals page without discounted prices, or any rejected entry (a currency other than dollars
 * rejects every product).
 */
export async function dreamgameCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const us = DREAMGAME_REGIONS[0];
  const failures: string[] = [];
  const deals = parseListingPage(await read(pageEntry(us, "hot", 1)), us, "hot", 1);
  const games = parseListingPage(await read(pageEntry(us, "full", 1)), us, "full", 1);
  const discounted = deals.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && offer.finalMinor < offer.initialMinor);
  if ((deals.total ?? 0) < CANARY_MIN_DEALS) failures.push(`only ${deals.total ?? 0} deals`);
  if ((games.total ?? 0) < CANARY_MIN_GAMES) failures.push(`only ${games.total ?? 0} games`);
  if (discounted.length < CANARY_MIN_DISCOUNTED) failures.push(`only ${discounted.length} discounted prices on deals page 1`);
  const priced = games.offers.filter((offer) => offer.status === "priced").length;
  if (priced < CANARY_MIN_PRICED) failures.push(`only ${priced} priced games on games page 1`);
  const rejected = [...deals.rejected, ...games.rejected];
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);
  return { failures, storeCalls: 2, productsChecked: deals.offers.length + games.offers.length + rejected.length };
}

/**
 * The collector relays page-read's answer. Cloudflare's block or challenge page, a rate limit or
 * a redirect is a block; anything else that is not a store page is broken.
 */
export function classifyDreamgame(response: { status: number; location: string | null; body: string }): ResponseClass {
  const challenge = /<title>\s*(?:Just a moment|Attention Required)|\bcf-chl-/i.test(response.body);
  if (challenge || [403, 429, 503].includes(response.status)) return "blocked";
  if (response.status >= 300 && response.status < 400) return "blocked";
  if (response.status !== 200) return "broken";
  return /<html/i.test(response.body) ? "ok" : "broken";
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = entryKind(entry.key);
  if (kind.region !== region.code) throw new Error(`dreamgame entry ${entry.key} read for region ${region.code}`);
  return parseListingPage(body, region, kind.sweep, kind.page);
}

/**
 * DreamGame: catalog pages read through the owner's home line (`scrape`, `home_proxy`), see
 * plan.ts. Measured 2026-12-03: 24 products a page with exact USD prices, ~12 s a read. A daily
 * full sweep and a 4 h deals sweep are ~190 home-line reads a day. Games link to the catalog by
 * exact title only: the Steam images in descriptions may show another game (a base game on an
 * add-on's page), so they are no evidence.
 */
export const dreamgameAdapter: ListingAdapter = {
  store: "dreamgame",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: DREAMGAME_REGIONS,
  productIdPattern: DREAMGAME_PRODUCT_ID,
  productUrl: (_productId, _region, slug) => dreamgameProductUrl(slug),
  classify: classifyDreamgame,
  listingPlan: (region) => [pageEntry(region, "full", 1)],
  parseListing,
  sweepEveryMs: DREAMGAME_SWEEP_EVERY_MS,
  hotListingPlan: (region) => [pageEntry(region, "hot", 1)],
  hotSweepEveryMs: DREAMGAME_HOT_SWEEP_EVERY_MS,
  canary: dreamgameCanary,
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition" || meta.title === undefined) return { productId };
    return { productId, title: meta.title, exactTitle: true, edition: meta.edition };
  },
};
