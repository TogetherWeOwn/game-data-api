import type { CanaryResult, ListingAdapter, ListingParse, PlanEntry, PricedOffer, Region, ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { lastPage, parseListingPage, publishers } from "./parse";
import { MAX_PAGES, NUUVEM_PRODUCT_ID, NUUVEM_REGIONS, entryKind, listingEntry, nuuvemProductUrl } from "./plan";

/** Full sweep: ~640 publisher pages plus their further pages, ~900 home-line reads per region. */
export const NUUVEM_SWEEP_EVERY_MS = 48 * HOUR_MS;
/** On sale: the first 30 pages (600 products) of the promo listing. */
export const NUUVEM_HOT_SWEEP_EVERY_MS = 6 * HOUR_MS;

const CANARY_MIN_DISCOUNTED = 15;
const CANARY_MIN_PROMO_PAGES = MAX_PAGES;
const CANARY_MIN_PUBLISHERS = 300;

/**
 * Live canary (pipeline §3a): the Brazilian promo listing's page 1 and the catalog's page 1. Fails
 * on a thin page, a sale whose end has passed, too few publishers to partition by, or any rejected
 * entry.
 */
export async function nuuvemCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const br = NUUVEM_REGIONS[0];
  const failures: string[] = [];
  const promoEntry = listingEntry(br, "hot", { kind: "promo" }, 1);
  const promoPage = await read(promoEntry);
  const promo = parseListingPage(promoPage, br, "hot", { kind: "promo" }, 1, promoEntry);
  const discounted = promo.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && offer.finalMinor < offer.initialMinor);
  if (discounted.length < CANARY_MIN_DISCOUNTED) failures.push(`only ${discounted.length} discounted prices on promo page 1`);
  if (lastPage(promoPage, promoEntry) < CANARY_MIN_PROMO_PAGES) failures.push(`promo listing has only ${lastPage(promoPage, promoEntry)} pages`);
  const ended = discounted.find((offer) => typeof offer.saleEndsAt === "number" && offer.saleEndsAt <= now);
  if (ended) failures.push(`${ended.productId}: sale ended ${new Date(ended.saleEndsAt!).toISOString()}`);
  const indexEntry = listingEntry(br, "full", { kind: "index" }, 1);
  const indexPage = await read(indexEntry);
  const count = publishers(indexPage).length;
  if (count < CANARY_MIN_PUBLISHERS) failures.push(`only ${count} publishers in the catalog filter`);
  if (promo.rejected.length > 0) failures.push(`${promo.rejected.length} rejected: ${promo.rejected[0].reason}`);
  return { failures, storeCalls: 2, productsChecked: promo.offers.length + promo.rejected.length };
}

/**
 * The collector relays page-read's answer. Fastly answers a blocked reader with an empty 403
 * (`waf-tags BLOCKED`); that, a rate limit or a redirect is a block. Every page carries a hidden
 * waiting-room modal, so its text is no block signal.
 */
export function classifyNuuvem(response: { status: number; location: string | null; body: string }): ResponseClass {
  if ([403, 429, 503].includes(response.status) || (response.status >= 300 && response.status < 400)) return "blocked";
  if (response.status === 404 || response.status === 410) return "empty";
  if (response.status !== 200) return "broken";
  return /<html/i.test(response.body) ? "ok" : "blocked";
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = entryKind(entry.key);
  if (kind.region !== region.code) throw new Error(`nuuvem entry ${entry.key} read for region ${region.code}`);
  return parseListingPage(body, region, kind.sweep, kind.listing, kind.page, entry);
}

/**
 * Nuuvem (Brazil; publisher-supplied keys, a Ubisoft-approved distributor): catalog pages read
 * through the owner's home line (`scrape`, `home_proxy`), see plan.ts. Measured 2026-12-03: 20
 * cards a page with exact minor-unit prices and sale ends, ~7,600 products in Brazil, 637
 * publishers. A full sweep is ~900 reads a region every 48 h, a HOT sweep 30; ~1,140 home-line
 * reads a day over both regions. Its partner Store API (api.nuuvem.com/v3) needs a token tied to a
 * store account, which our rules (never sign in to a store) leave out.
 */
export const nuuvemAdapter: ListingAdapter = {
  store: "nuuvem",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: NUUVEM_REGIONS,
  productIdPattern: NUUVEM_PRODUCT_ID,
  productUrl: (_productId, region, slug) => nuuvemProductUrl(region, slug),
  classify: classifyNuuvem,
  listingPlan: (region) => [listingEntry(region, "full", { kind: "index" }, 1)],
  parseListing,
  sweepEveryMs: NUUVEM_SWEEP_EVERY_MS,
  hotListingPlan: (region) => [listingEntry(region, "hot", { kind: "promo" }, 1)],
  hotSweepEveryMs: NUUVEM_HOT_SWEEP_EVERY_MS,
  canary: nuuvemCanary,
};
