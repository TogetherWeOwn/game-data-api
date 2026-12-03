import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parsePlanetPlayListing, parsePlanetPlayPage } from "./parse";
import { PLANETPLAY_PRODUCT_ID, PLANETPLAY_REGIONS, planetPlayPageEntry, planetPlayProductUrl } from "./plan";

/** A live US page 1 held 200 products, all priced, on 2026-12-03. */
const CANARY_MIN_PRICED = 150;
/** Share of US page-1 products the German page 1 must also list: the same title-sorted catalog. */
const CANARY_MIN_SHARED = 0.8;

/**
 * Two store calls: page 1 for the US and for Germany. Passes when both parse cleanly with enough
 * priced products, some US products are on sale, and both pages list mostly the same products in
 * their own currency (a page served in the wrong currency is rejected by the parser).
 */
export async function planetPlayCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const [us, de] = [PLANETPLAY_REGIONS[0], PLANETPLAY_REGIONS[2]];
  const failures: string[] = [];
  const pages: { priced: PricedOffer[]; ids: Set<string> }[] = [];
  for (const region of [us, de]) {
    const page = parsePlanetPlayPage(await read({ ...planetPlayPageEntry(region, 1), key: `planetplay:canary:${region.code}` }), region);
    const priced = page.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
    if (priced.length < CANARY_MIN_PRICED) failures.push(`${region.code}: only ${priced.length} priced products on page 1`);
    if (page.rejected.length > 0) failures.push(`${region.code}: ${page.rejected.length} rejected (${page.rejected[0].reason})`);
    pages.push({ priced, ids: new Set(page.offers.map((offer) => offer.productId)) });
  }
  if (!pages[0].priced.some((offer) => offer.finalMinor < offer.initialMinor)) failures.push("us: no discounted product on page 1");
  const shared = [...pages[0].ids].filter((id) => pages[1].ids.has(id)).length;
  if (shared < pages[0].ids.size * CANARY_MIN_SHARED) failures.push(`de page 1 shares only ${shared} of ${pages[0].ids.size} us products`);
  return { failures, storeCalls: 2, productsChecked: pages[0].ids.size + pages[1].ids.size };
}

/**
 * PlanetPlay: the storefront's own catalog API (prod-ecs-api.planetplay.com), read by the Worker
 * itself (plain reads from our server worked 2026-12-03). Keys come from official distributors
 * (Ztorm, Genba, VaultN). A sweep is ~30 pages of 200 per region, 6 regions, every 3 h (HOT
 * tier): the listing has no sale ends, so the sweep interval bounds how long an ended sale shows.
 */
export const planetPlayAdapter: ListingAdapter = {
  store: "planetplay",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: PLANETPLAY_REGIONS,
  productIdPattern: PLANETPLAY_PRODUCT_ID,
  productUrl: planetPlayProductUrl,
  sweepEveryMs: 3 * HOUR_MS,
  listingPlan: (region) => [planetPlayPageEntry(region, 1)],
  parseListing: parsePlanetPlayListing,
  canary: planetPlayCanary,
};
