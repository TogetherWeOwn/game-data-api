import type {
  CanaryResult,
  ListingAdapter,
  PlanEntry,
  PricedOffer,
  ResponseClass,
} from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseGamersgateListing } from "./parse";
import {
  GAMERSGATE_PAGE_SIZE,
  GAMERSGATE_PRODUCT_ID,
  GAMERSGATE_REGIONS,
  gamersgatePageEntry,
  gamersgateProductUrl,
} from "./plan";

const CANARY_MIN_PAGES = 60;
const CANARY_MIN_OFFER_PAGES = 5;
const CANARY_MIN_PRICED = 60;
const CANARY_MIN_DISCOUNTED = 60;

export async function gamersgateCanary(
  read: (entry: PlanEntry) => Promise<string>,
): Promise<CanaryResult> {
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
  const discounted = offers.offers.filter(
    (offer): offer is PricedOffer =>
      offer.status === "priced" && offer.finalMinor < offer.initialMinor,
  );
  if (discounted.length < CANARY_MIN_DISCOUNTED)
    failures.push(`only ${discounted.length} discounted prices on offers page 1`);
  const priced = games.offers.filter((offer) => offer.status === "priced").length;
  if (priced < CANARY_MIN_PRICED) failures.push(`only ${priced} priced products on catalog page 1`);
  const rejected = [...offers.rejected, ...games.rejected];
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);
  return {
    failures,
    storeCalls: 2,
    productsChecked: offers.offers.length + games.offers.length + rejected.length,
  };
}

export function classifyGamersgate(response: {
  status: number;
  location: string | null;
  body: string;
}): ResponseClass {
  const { status, body } = response;
  if (status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400))
    return "blocked";
  if (status !== 200) return "broken";
  return /^\s*\{[\s\S]*"catalog"\s*:/.test(body) ? "ok" : "blocked";
}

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
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined)
      return { productId };
    return { productId, title: meta.title, exactTitle: true, edition: meta.edition };
  },
};
