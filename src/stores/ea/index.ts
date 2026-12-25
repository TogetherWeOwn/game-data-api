import { titleHint } from "../catalog-map";
import type {
  CanaryResult,
  CatalogHint,
  ListingAdapter,
  ListingParse,
  OfferMeta,
  OfferStatus,
  PlanEntry,
  PricedOffer,
  Region,
} from "../../prices/types";
import { parseEaGameDetail, parseEaListing } from "./parse";
import {
  EA_PRODUCT_ID,
  EA_REGIONS,
  eaDetailRequest,
  eaGameId,
  eaListingPage,
  eaListingPlan,
  eaOwnedProducts,
  eaProductUrl,
  eaRecheckPlan,
  isEaDetailEntry,
} from "./plan";

export {
  parseEaGameDetail,
  parseEaListing,
  parseEaSubscriptionPage,
  type SubscriptionAvailability,
} from "./parse";
export {
  EA_LISTING_MAX,
  EA_PRODUCT_ID,
  EA_REGIONS,
  EA_SUBSCRIPTION_ID,
  eaDetailRequest,
  eaGameId,
  eaListingPage,
  eaListingPlan,
  eaProductUrl,
  eaRecheckPlan,
  eaSubscriptionPlan,
  type EaSubscriptionLevel,
} from "./plan";

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };

function eaCatalogHint(
  productId: string,
  meta: OfferMeta | undefined,
  _slug: string | null,
  status?: OfferStatus,
): CatalogHint | null {
  if (
    (meta?.kind === "game" || meta?.kind === "edition") &&
    eaGameId(productId) === "alchemy/alchemy"
  ) {
    return { productId, igdbId: "3754" };
  }
  const hint = titleHint(productId, meta);
  // EA also lists console games, which have no price in the EA app.
  return hint !== null && meta?.kind === "game" && status === "unavailable"
    ? { ...hint, noPcOffer: true }
    : hint;
}

export function parseEaPage(body: string, region: Region, entry: PlanEntry): ListingParse {
  return isEaDetailEntry(entry)
    ? parseEaGameDetail(body, region, entry)
    : parseEaListing(body, region, entry);
}

export function parseEaRecheck(body: string, region: Region, entry: PlanEntry): ListingParse {
  const parsed = parseEaPage(body, region, entry);
  if (isEaDetailEntry(entry)) return parsed;
  const details = parsed.offers
    .filter((offer) => offer.status !== "unavailable")
    .map((offer) => eaDetailRequest(offer.productId, region));
  return { ...parsed, next: [...(parsed.next ?? []), ...details] };
}

const CANARY_MIN_TOTAL = 150;
const CANARY_MAX_PAGES = 3;

export async function eaCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const failures: string[] = [];
  let storeCalls = 0;
  let game: PricedOffer | undefined;
  for (let page = 0; page < CANARY_MAX_PAGES && game === undefined; page += 1) {
    const entry = eaListingPage(US, page * 20);
    const listing = parseEaListing(await read(entry), US, entry);
    storeCalls += 1;
    if (page === 0 && (listing.total ?? 0) < CANARY_MIN_TOTAL)
      failures.push(`listing total ${listing.total ?? 0}`);
    if (listing.offers.length + listing.rejected.length === 0)
      failures.push(`${entry.key}: empty page in range`);
    if (listing.rejected.length > 0)
      failures.push(
        `${entry.key}: ${listing.rejected.length} rejected (${listing.rejected[0].reason})`,
      );
    game = listing.offers.find((offer): offer is PricedOffer => offer.status === "priced");
  }
  if (game === undefined) {
    failures.push(`no priced game in the first ${CANARY_MAX_PAGES} listing pages`);
    return { failures, storeCalls, productsChecked: 0 };
  }

  const entry = eaDetailRequest(game.productId, US);
  const detail = parseEaGameDetail(await read(entry), US, entry);
  storeCalls += 1;
  if (detail.rejected.length > 0)
    failures.push(
      `${game.productId} detail: ${detail.rejected.length} rejected (${detail.rejected[0].reason})`,
    );
  const editions = detail.offers.filter(
    (offer): offer is PricedOffer => offer.status === "priced" && offer.productId.includes(":"),
  );
  const cheapest = Math.min(...editions.map((edition) => edition.finalMinor));
  const listed = game;
  if (
    listed.finalMinor !== cheapest ||
    !editions.some(
      (edition) => edition.finalMinor === cheapest && edition.initialMinor === listed.initialMinor,
    )
  ) {
    failures.push(
      `${game.productId}: listing ${game.initialMinor}/${game.finalMinor} is not the cheapest edition (${editions.map((e) => `${e.initialMinor}/${e.finalMinor}`).join(", ")})`,
    );
  }
  return { failures, storeCalls, productsChecked: 1 + editions.length };
}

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
    parseListing: (body, region, entry) => parseEaPage(body, region, entry),
    hotListingPlan: eaRecheckPlan,
    hotSweepEveryMs: 24 * HOUR_MS,
    parseHotListing: parseEaRecheck,
    detailRequest: eaDetailRequest,
    ownedProducts: eaOwnedProducts,
    parseDetail: parseEaGameDetail,
    productIdPattern: EA_PRODUCT_ID,
    productUrl: (productId) => eaProductUrl(productId),
    canary: (read) => eaCanary(read),
    catalogHint: eaCatalogHint,
  };
}

export const eaAdapter: ListingAdapter = createEaAdapter();
