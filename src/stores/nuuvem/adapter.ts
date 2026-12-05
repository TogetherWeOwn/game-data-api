import type { CanaryResult, ListingAdapter, PlanEntry, ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseNuuvemListing } from "./parse";
import { NUUVEM_PRODUCT_ID, NUUVEM_REGIONS, homeEntry, nuuvemProductUrl, sellersEntry } from "./plan";

const CANARY_MIN_PRICED = 6;

export async function nuuvemCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const failures: string[] = [];
  let productsChecked = 0;
  let storeCalls = 0;
  for (const region of NUUVEM_REGIONS) {
    const home = homeEntry(region);
    const sellers = sellersEntry(region);
    const listing = parseNuuvemListing(await read(home), region, home, now);
    const best = parseNuuvemListing(await read(sellers), region, sellers, now);
    storeCalls += 2;
    const priced = best.offers.filter((offer) => offer.status === "priced").length;
    if (priced < CANARY_MIN_PRICED) failures.push(`${region.code}: only ${priced} current prices in best sellers`);
    const campaign = listing.next?.[0];
    const sample = campaign === undefined ? [] : [parseNuuvemListing(await read(campaign), region, campaign, now)];
    storeCalls += sample.length;
    for (const { offers, rejected } of [best, ...sample]) {
      productsChecked += offers.length + rejected.length;
      if (rejected.length > 0) failures.push(`${region.code}: ${rejected.length} rejected (${rejected[0].reason})`);
    }
  }
  return { failures, storeCalls, productsChecked };
}

/** A 200 with no fragment can be a retired highlight. The page parser requires the two fixed endpoints to have bodies. */
export function classifyNuuvem({ status }: { status: number }): ResponseClass {
  if ([403, 429, 503].includes(status) || (status >= 300 && status < 400)) return "blocked";
  return status === 200 ? "ok" : "broken";
}

/**
 * The public storefront's best-seller and campaign widgets publish exact BRL/USD prices.
 * One three-hour pass refreshes the featured selection, including sale highlights.
 */
export const nuuvemAdapter: ListingAdapter = {
  store: "nuuvem",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: NUUVEM_REGIONS,
  productIdPattern: NUUVEM_PRODUCT_ID,
  productUrl: (_productId, region, slug) => nuuvemProductUrl(region, slug),
  maxBodyBytes: 1024 * 1024,
  classify: classifyNuuvem,
  listingPlan: (region) => [homeEntry(region), sellersEntry(region)],
  parseListing: parseNuuvemListing,
  sweepEveryMs: 3 * HOUR_MS,
  canary: nuuvemCanary,
  saleEndsAreFirm: true,
};
