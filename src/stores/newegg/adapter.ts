import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { classifyNewegg, parseNeweggListing, parseNeweggPage } from "./parse";
import {
  NEWEGG_PARTITIONS, NEWEGG_PRODUCT_ID, NEWEGG_REGIONS, neweggDepartmentEntry, neweggListingPlan, neweggPageEntry, neweggProductUrl,
} from "./plan";

/** Game page 1 held 96 products, all priced, of 3,298 on 2026-12-03. */
const CANARY_MIN_PRICED = 80;
const CANARY_MIN_TOTAL = 1000;
/** Products the Game page and the department page (both featured order) must share and agree on. */
const CANARY_MIN_SHARED = 10;

/**
 * Two home-line reads: Game page 1 and the whole department's page 1, both in featured order.
 * Passes when the Game page parses cleanly with enough priced products, and every product on both
 * pages (at least ten) shows the same regular price and price now on each.
 */
export async function neweggCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const [us] = NEWEGG_REGIONS;
  const failures: string[] = [];
  const games = parseNeweggPage(
    await read({ ...neweggPageEntry(us, "game", 1), key: "newegg:canary:game" }), us, "game",
    { facets: [Number(NEWEGG_PARTITIONS.game.facet)], page: 1 },
  );
  const priced = games.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on Game page 1`);
  if (games.rejected.length > 0) failures.push(`${games.rejected.length} rejected (${games.rejected[0].reason})`);
  if (games.total < CANARY_MIN_TOTAL) failures.push(`Game reports ${games.total} products`);
  const department = parseNeweggPage(await read(neweggDepartmentEntry()), us, "game", { facets: [], page: 1 });
  const other = new Map(department.offers.flatMap((offer) => (offer.status === "priced" ? [[offer.productId, offer] as const] : [])));
  let shared = 0;
  for (const offer of priced) {
    const twin = other.get(offer.productId);
    if (twin === undefined) continue;
    shared += 1;
    if (twin.initialMinor !== offer.initialMinor || twin.finalMinor !== offer.finalMinor) {
      failures.push(`${offer.productId}: Game page ${offer.initialMinor}/${offer.finalMinor}, department ${twin.initialMinor}/${twin.finalMinor}`);
    }
  }
  if (shared < CANARY_MIN_SHARED) failures.push(`only ${shared} products on both pages`);
  return { failures, storeCalls: 2, productsChecked: games.offers.length + department.offers.length };
}

/**
 * Newegg: the store's own search pages for "Downloadable Games" sold by Newegg, read through the
 * owner's home line (www.newegg.com answers our server with a challenge) by the collector
 * (scripts/collect-home-line.mjs newegg) and relayed to the signed ingest. Each page embeds its
 * results with the regular price and the price now. A sweep is the Game, DLC, mDLC and Bundle
 * partitions, ~52 pages of 96 (~1.6 MB each), every 12 h: ~105 home-line reads a day.
 */
export const neweggAdapter: ListingAdapter = {
  store: "newegg",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: NEWEGG_REGIONS,
  productIdPattern: NEWEGG_PRODUCT_ID,
  productUrl: (productId) => neweggProductUrl(productId),
  classify: classifyNewegg,
  sweepEveryMs: 12 * HOUR_MS,
  listingPlan: neweggListingPlan,
  parseListing: parseNeweggListing,
  canary: neweggCanary,
};
