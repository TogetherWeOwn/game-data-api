import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer, Region } from "../../prices/types";
import { parseEaGameDetail, parseEaListing } from "./parse";
import { EA_PRODUCT_ID, EA_REGIONS, eaDetailRequest, eaListingPlan, eaProductUrl } from "./plan";

export { parseEaGameDetail, parseEaListing, parseEaSubscriptionPage, type SubscriptionAvailability } from "./parse";
export {
  EA_LISTING_CAP,
  EA_PRODUCT_ID,
  EA_REGIONS,
  EA_SUBSCRIPTION_ID,
  eaDetailRequest,
  eaGameId,
  eaProductUrl,
  eaListingPlan,
  eaSubscriptionPlan,
  type EaSubscriptionLevel,
} from "./plan";

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };

/** The store lists ~200 games; far fewer means the listing is broken, not that EA shrank. */
const CANARY_MIN_TOTAL = 150;
/** Listing pages the canary reads, at most, to find a priced game to cross-check. */
const CANARY_MAX_PAGES = 3;

/**
 * The live canary (pipeline §3a): reads US listing pages until one has a priced game, then that
 * game's product detail, a second drop-api endpoint, and checks the listing's lowest-edition price
 * is one of the EA app editions' prices. 2–4 store calls.
 */
export async function eaCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const failures: string[] = [];
  const pages = eaListingPlan(US).slice(0, CANARY_MAX_PAGES);
  let storeCalls = 0;
  let game: PricedOffer | undefined;
  for (const page of pages) {
    const listing = parseEaListing(await read(page), US);
    storeCalls += 1;
    if (page === pages[0] && listing.total < CANARY_MIN_TOTAL) failures.push(`listing total ${listing.total}`);
    if (listing.rejected.length > 0) failures.push(`${page.key}: ${listing.rejected.length} rejected (${listing.rejected[0].reason})`);
    game = listing.offers.find((offer): offer is PricedOffer => offer.status === "priced");
    if (game !== undefined) break;
  }
  if (game === undefined) {
    failures.push(`no priced game in the first ${pages.length} listing pages`);
    return { failures, storeCalls, productsChecked: 0 };
  }

  const entry = eaDetailRequest(game.productId, US);
  const detail = parseEaGameDetail(await read(entry), US, entry);
  storeCalls += 1;
  if (detail.rejected.length > 0) failures.push(`${game.productId} detail: ${detail.rejected.length} rejected (${detail.rejected[0].reason})`);
  const editions = detail.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && offer.productId.includes(":"));
  const lowest = game;
  if (!editions.some((edition) => edition.initialMinor === lowest.initialMinor && edition.finalMinor === lowest.finalMinor)) {
    failures.push(
      `${game.productId}: listing ${game.initialMinor}/${game.finalMinor} matches no edition (${editions.map((e) => `${e.initialMinor}/${e.finalMinor}`).join(", ")})`,
    );
  }
  return { failures, storeCalls, productsChecked: 1 + editions.length };
}

/**
 * PRICE-EA: EA app prices from drop-api.ea.com, the JSON API behind EA's own store pages
 * (store_api, read by the Worker itself). A sweep is 19 regions × 12 listing pages (each game at
 * its lowest-priced edition) every 6 h; the runner reads `/game/{slug}` for games whose entry
 * changed, for every edition and add-on.
 */
export function createEaAdapter(options: { regions?: readonly Region[] } = {}): ListingAdapter {
  return {
    store: "ea",
    route: "store_api",
    fetchStep: "direct",
    apiSellable: true,
    regions: options.regions ?? EA_REGIONS,
    mode: "listing",
    sweepEveryMs: 6 * HOUR_MS,
    listingPlan: eaListingPlan,
    parseListing: (body, region) => parseEaListing(body, region),
    detailRequest: eaDetailRequest,
    parseDetail: parseEaGameDetail,
    productIdPattern: EA_PRODUCT_ID,
    productUrl: (productId) => eaProductUrl(productId),
    canary: (read) => eaCanary(read),
  };
}

export const eaAdapter: ListingAdapter = createEaAdapter();
