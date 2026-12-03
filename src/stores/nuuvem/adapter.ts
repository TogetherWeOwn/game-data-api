import type { CanaryResult, ListingAdapter, ListingParse, PlanEntry, PricedOffer, Region, ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { pager, parseListingPage, publishers } from "./parse";
import { MAX_PAGES, NUUVEM_PRODUCT_ID, NUUVEM_REGIONS, entryKind, listingEntry, nuuvemProductUrl, rootBatches, type Listing, type SweepKind } from "./plan";

/** Full sweep: ~640 publisher pages plus their further pages, ~900 home-line reads per region. */
export const NUUVEM_SWEEP_EVERY_MS = 48 * HOUR_MS;
/** On sale: the first 30 pages (600 products) of the promo listing. */
export const NUUVEM_HOT_SWEEP_EVERY_MS = 6 * HOUR_MS;

const CANARY_MIN_DISCOUNTED = 15;
const CANARY_MIN_PROMO_PAGES = MAX_PAGES;
const CANARY_MIN_PUBLISHERS = 300;
/** A large, long-lived Brazilian publisher; a page 1 of its with under 5 priced products is broken. */
const CANARY_PUBLISHER = "2k";
const CANARY_MIN_PUBLISHER_PRICED = 5;

/**
 * Live canary (pipeline §3a), every listing kind a sweep reads: the promo listing's and the
 * catalog's page 1 in Brazil and in the US, and one publisher's page 1 in Brazil. Fails on a thin
 * page, a sale whose end has passed, too few publishers to partition by, a catalog page without
 * readable cards, or any rejected entry.
 */
export async function nuuvemCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const [br, us] = NUUVEM_REGIONS;
  const failures: string[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  let productsChecked = 0;
  const readPage = async (region: Region, sweep: SweepKind, listing: Listing) => {
    const entry = listingEntry(region, sweep, listing, 1);
    const body = await read(entry);
    const parsed = parseListingPage(body, region, sweep, listing, 1, entry);
    productsChecked += parsed.offers.length + parsed.rejected.length;
    rejected.push(...parsed.rejected);
    return { body, parsed, priced: parsed.offers.filter((offer): offer is PricedOffer => offer.status === "priced") };
  };
  for (const region of [br, us]) {
    const promo = await readPage(region, "hot", { kind: "promo" });
    const discounted = promo.priced.filter((offer) => offer.finalMinor < offer.initialMinor);
    if (discounted.length < CANARY_MIN_DISCOUNTED) failures.push(`${region.code}: only ${discounted.length} discounted prices on promo page 1`);
    const pages = pager(promo.body, 1).totalPages;
    if (pages < CANARY_MIN_PROMO_PAGES) failures.push(`${region.code}: promo listing has only ${pages} pages`);
    const ended = discounted.find((offer) => typeof offer.saleEndsAt === "number" && offer.saleEndsAt <= now);
    if (ended) failures.push(`${region.code} ${ended.productId}: sale ended ${new Date(ended.saleEndsAt!).toISOString()}`);
  }
  for (const region of [br, us]) {
    const index = await readPage(region, "full", { kind: "index" });
    const count = publishers(index.body).length;
    if (count < CANARY_MIN_PUBLISHERS) failures.push(`${region.code}: only ${count} publishers in the catalog filter`);
    if (index.priced.length === 0) failures.push(`${region.code}: no priced products on catalog page 1`);
  }
  const publisher = await readPage(br, "full", { kind: "publisher", publisher: CANARY_PUBLISHER });
  if (publisher.priced.length < CANARY_MIN_PUBLISHER_PRICED) failures.push(`only ${publisher.priced.length} priced products on publisher page 1`);
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);
  return { failures, storeCalls: 5, productsChecked };
}

/**
 * The collector relays page-read's answer. Fastly answers a blocked reader with an empty 403
 * (`waf-tags BLOCKED`); that, a rate limit or a redirect is a block. Every page carries a hidden
 * waiting-room modal, so its text is no block signal. Every planned page was linked by the store,
 * so a 404 is a lost read (`broken`), never an empty listing.
 */
export function classifyNuuvem(response: { status: number; location: string | null; body: string }): ResponseClass {
  if ([403, 429, 503].includes(response.status) || (response.status >= 300 && response.status < 400)) return "blocked";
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
  listingPlan: (region) => rootBatches().map((batch) => listingEntry(region, "full", batch === 0 ? { kind: "index" } : { kind: "index", batch }, 1)),
  parseListing,
  sweepEveryMs: NUUVEM_SWEEP_EVERY_MS,
  hotListingPlan: (region) => [listingEntry(region, "hot", { kind: "promo" }, 1)],
  hotSweepEveryMs: NUUVEM_HOT_SWEEP_EVERY_MS,
  canary: nuuvemCanary,
  saleEndsAreFirm: true,
};
