import type {
  CanaryResult,
  ListingAdapter,
  ListingParse,
  PlanEntry,
  ResponseClass,
} from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseNuuvemListing } from "./parse";
import {
  NUUVEM_PRODUCT_ID,
  NUUVEM_REGIONS,
  homeEntry,
  nuuvemProductUrl,
  sellersEntry,
} from "./plan";

const CANARY_MIN_PRICED = 6;

const countPriced = (pages: readonly ListingParse[]): number =>
  new Set(
    pages.flatMap((page) =>
      page.offers.filter((offer) => offer.status === "priced").map((offer) => offer.productId),
    ),
  ).size;

export async function nuuvemCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const failures: string[] = [];
  let productsChecked = 0;
  let storeCalls = 0;
  for (const region of NUUVEM_REGIONS) {
    const home = homeEntry(region);
    const sellers = sellersEntry(region);
    const listing = parseNuuvemListing(await read(home), region, home, now);
    const best = parseNuuvemListing(await read(sellers), region, sellers, now);
    storeCalls += 2;
    const sample: ListingParse[] = [];
    const firstCampaign = listing.next?.[0];
    if (firstCampaign !== undefined) {
      sample.push(parseNuuvemListing(await read(firstCampaign), region, firstCampaign, now));
      storeCalls += 1;
    }
    let priced = countPriced([best, ...sample]);
    const secondCampaign = listing.next?.[1];
    if (priced < CANARY_MIN_PRICED && secondCampaign !== undefined) {
      sample.push(parseNuuvemListing(await read(secondCampaign), region, secondCampaign, now));
      storeCalls += 1;
      priced = countPriced([best, ...sample]);
    }
    if (priced < CANARY_MIN_PRICED) {
      failures.push(
        `${region.code}: only ${priced} current prices in best sellers and sampled campaigns`,
      );
    }
    for (const { offers, rejected } of [best, ...sample]) {
      productsChecked += offers.length + rejected.length;
      if (rejected.length > 0)
        failures.push(`${region.code}: ${rejected.length} rejected (${rejected[0].reason})`);
    }
  }
  return { failures, storeCalls, productsChecked };
}

/** A 200 with no fragment can be a retired highlight. */
export function classifyNuuvem({ status }: { status: number }): ResponseClass {
  if ([403, 429, 503].includes(status) || (status >= 300 && status < 400)) return "blocked";
  return status === 200 ? "ok" : "broken";
}

export const nuuvemAdapter: ListingAdapter = {
  store: "nuuvem",
  mode: "listing",
  route: "scrape",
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
