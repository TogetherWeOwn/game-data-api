import {
  FetchFailure,
  MissingRelayBody,
  type CanaryResult,
  type ListingAdapter,
  type ListingParse,
  type PlanEntry,
  type PricedOffer,
  type Region,
  type ResponseClass,
} from "../../prices/types";
import {
  hasFlight,
  isAgeGate,
  parseEmbeddedPrices,
  parseSearchCards,
  parseSearchPage,
} from "./parse";
import {
  HUMBLE_PRODUCT_ID,
  HUMBLE_REGIONS,
  HUMBLE_SORTS,
  entryKind,
  humbleProductUrl,
  productEntry,
  searchEntry,
  storeFrontEntry,
} from "./plan";

const HOUR_MS = 3_600_000;

export const HUMBLE_SWEEP_EVERY_MS = 24 * HOUR_MS;
export const HUMBLE_HOT_SWEEP_EVERY_MS = 2 * HOUR_MS;

const CANARY_MIN_PRICED = 40;
const CANARY_MIN_SEARCH_CARDS = 25;
const CANARY_PRODUCT_TRIES = 8;

function mustPropagate(error: unknown): boolean {
  return error instanceof MissingRelayBody || (error instanceof FetchFailure && error.blocked);
}

export async function humbleCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const us = HUMBLE_REGIONS[0];
  const failures: string[] = [];
  const front = parseEmbeddedPrices(await read(storeFrontEntry(us)), us);
  const priced = front.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced products on the store front`);
  if (front.rejected.length > 0)
    failures.push(`${front.rejected.length} rejected: ${front.rejected[0].reason}`);
  const ended = priced.find(
    (offer) => typeof offer.saleEndsAt === "number" && offer.saleEndsAt <= now,
  );
  if (ended)
    failures.push(`${ended.productId}: sale ended ${new Date(ended.saleEndsAt!).toISOString()}`);

  let storeCalls = 1;
  let productsChecked = front.offers.length + front.rejected.length;
  try {
    const search = parseSearchCards(await read(searchEntry(us, "bestselling", 1)));
    storeCalls += 1;
    if (search.placeholders > 0)
      failures.push(`search page 1: still loading (${search.placeholders} placeholder cards)`);
    else if (search.slugs.length < CANARY_MIN_SEARCH_CARDS)
      failures.push(`search page 1: only ${search.slugs.length} products`);
  } catch (error) {
    if (mustPropagate(error)) throw error;
    storeCalls += 1;
    failures.push(`search page 1: ${String(error)}`);
  }
  // Mature titles' pages sit behind an age check without a price; try the next product then.
  let compared = false;
  const start = priced.length === 0 ? 0 : Math.floor(now / HOUR_MS) % priced.length;
  const samples = [...priced.slice(start), ...priced.slice(0, start)].slice(
    0,
    CANARY_PRODUCT_TRIES,
  );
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
    const own = parseEmbeddedPrices(page, us).offers.find(
      (offer) => offer.productId === sample.productId,
    );
    if (own === undefined || own.status !== "priced")
      failures.push(`${sample.productId}: no price on its product page`);
    else if (own.initialMinor !== sample.initialMinor || own.finalMinor !== sample.finalMinor) {
      failures.push(
        `${sample.productId}: store front ${sample.initialMinor}/${sample.finalMinor}, product page ${own.initialMinor}/${own.finalMinor}`,
      );
    }
    break;
  }
  if (!compared && priced.length > 0)
    failures.push(`no product page without an age check among ${samples.length} tried`);
  return { failures, storeCalls, productsChecked };
}

export function classifyHumble(response: {
  status: number;
  location: string | null;
  body: string;
}): ResponseClass {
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
  if (kind.region !== region.code)
    throw new Error(`humble entry ${entry.key} read for region ${region.code}`);
  if (kind.kind === "search") return parseSearchPage(body, region, kind.sort, kind.page);
  if (kind.kind === "product" && isAgeGate(body)) return { offers: [], rejected: [] };
  if (!hasFlight(body)) throw new Error(`humble ${kind.kind} page without store data`);
  // A product page also carries the prices of the feeds it shows; a withdrawn product's page
  // redirects to the store front, whose prices are just as exact.
  const parsed = parseEmbeddedPrices(body, region);
  if (kind.kind === "store" && parsed.offers.length + parsed.rejected.length === 0) {
    throw new Error("humble store front without prices");
  }
  return parsed;
}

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
