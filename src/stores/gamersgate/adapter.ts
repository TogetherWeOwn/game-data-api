import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer, ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseGamersgateListing } from "./parse";
import { GAMERSGATE_PAGE_SIZE, GAMERSGATE_PRODUCT_ID, GAMERSGATE_REGIONS, gamersgatePageEntry, gamersgateProductUrl } from "./plan";

/** Live 2026-12-03 over the home line: 119 catalog pages and 23 offer pages of 90, all in USD. */
const CANARY_MIN_PAGES = 60;
const CANARY_MIN_OFFER_PAGES = 5;
/** Priced entries page 1 of each listing must hold (90 a page). */
const CANARY_MIN_PRICED = 60;
const CANARY_MIN_DISCOUNTED = 60;

/**
 * Two home-line reads: page 1 of the offers and of the catalog. Both must parse with no rejects (a
 * page priced in another currency rejects every product, so this proves the home line still reads
 * US prices), report their usual size, and hold enough priced products; the offers must be on sale.
 */
export async function gamersgateCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const us = GAMERSGATE_REGIONS[0];
  const failures: string[] = [];
  const hotEntry = gamersgatePageEntry(us, "hot", 1);
  const fullEntry = gamersgatePageEntry(us, "full", 1);
  const offers = parseGamersgateListing(await read(hotEntry), us, hotEntry);
  const games = parseGamersgateListing(await read(fullEntry), us, fullEntry);
  const offerPages = (offers.total ?? 0) / GAMERSGATE_PAGE_SIZE;
  const gamePages = (games.total ?? 0) / GAMERSGATE_PAGE_SIZE;
  if (offerPages < CANARY_MIN_OFFER_PAGES) failures.push(`only ${offerPages} offer pages`);
  if (gamePages < CANARY_MIN_PAGES) failures.push(`only ${gamePages} catalog pages`);
  const discounted = offers.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && offer.finalMinor < offer.initialMinor);
  if (discounted.length < CANARY_MIN_DISCOUNTED) failures.push(`only ${discounted.length} discounted prices on offers page 1`);
  const priced = games.offers.filter((offer) => offer.status === "priced").length;
  if (priced < CANARY_MIN_PRICED) failures.push(`only ${priced} priced products on catalog page 1`);
  const rejected = [...offers.rejected, ...games.rejected];
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);
  return { failures, storeCalls: 2, productsChecked: offers.offers.length + games.offers.length + rejected.length };
}

/**
 * The collector relays page-read's answer, with the browser's JSON viewer unwrapped. A catalog
 * JSON body is ok; a challenge or error page, a rate limit or a redirect is a block.
 */
export function classifyGamersgate(response: { status: number; location: string | null; body: string }): ResponseClass {
  const { status, body } = response;
  if (status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400)) return "blocked";
  if (status !== 200) return "broken";
  return /^\s*\{[\s\S]*"catalog"\s*:/.test(body) ? "ok" : "blocked";
}

/**
 * GamersGate (Sweden): the storefront's own catalog JSON (`/api/games/`, `/api/offers/`, both
 * allowed by robots.txt), read over the owner's home line because prices follow the reader's IP
 * country (`store_api`, `home_proxy`, caller `game-data-api:PRICE-GAMERSGATE`). US dollars only.
 * Full catalog (119 chained pages of 90) every 6 h, offers (23 pages) every 2 h: ~750 home-line reads a
 * day, ~7 s each. No source publishes sale ends.
 */
export const gamersgateAdapter: ListingAdapter = {
  store: "gamersgate",
  mode: "listing",
  route: "store_api",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: GAMERSGATE_REGIONS,
  productIdPattern: GAMERSGATE_PRODUCT_ID,
  productUrl: gamersgateProductUrl,
  classify: classifyGamersgate,
  sweepEveryMs: 6 * HOUR_MS,
  listingPlan: (region) => [gamersgatePageEntry(region, "full", 1)],
  parseListing: parseGamersgateListing,
  hotListingPlan: (region) => [gamersgatePageEntry(region, "hot", 1)],
  hotSweepEveryMs: 2 * HOUR_MS,
  canary: gamersgateCanary,
  // Titles are the only evidence: games and editions link by exact title (an edition, failing that,
  // to its base game); add-ons and bundles never link.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition" || meta.title === undefined) return { productId };
    return { productId, title: meta.title, exactTitle: true, edition: meta.edition };
  },
};
