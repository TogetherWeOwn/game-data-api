import { FetchFailure, type CanaryResult, type ListingAdapter, type ListingParse, type PlanEntry, type Region } from "../../prices/types";
import { classifyUbisoftResponse, parseUbisoftListing } from "./parse";
import { UBISOFT_CONFIG_ENTRY, extractUbisoftSearchConfig, ubisoftIndexEntry, ubisoftListingPlan } from "./plan";
import { UBISOFT_ALGOLIA_APP_ID, UBISOFT_REGIONS, UBISOFT_REGION_SITE } from "./sites";

export { classifyUbisoftResponse, parseUbisoftListing } from "./parse";
export { UBISOFT_CONFIG_ENTRY, extractUbisoftSearchConfig, ubisoftIndexEntry, ubisoftListingPlan, ubisoftSlices } from "./plan";
export { UBISOFT_REGIONS, UBISOFT_REGION_SITE } from "./sites";

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };

/** Ubisoft Store product ids are 24-hex-digit catalogue ids. */
export const UBISOFT_PRODUCT_ID = /^[0-9a-f]{24}$/;

/** The region's storefront page; the store redirects `/<site>/<id>.html` to the slugged URL. */
export function ubisoftProductUrl(productId: string, region: string): string {
  const site = UBISOFT_REGION_SITE[region]?.site ?? "us";
  return `https://store.ubisoft.com/${site}/${encodeURIComponent(productId)}.html`;
}

/** The live search key from a store page, or a non-block failure that alerts. */
function searchKeyFrom(html: string): string {
  const config = extractUbisoftSearchConfig(html);
  if (config === null || config.appId !== UBISOFT_ALGOLIA_APP_ID) {
    throw new FetchFailure(`ubisoft:search_config_${config === null ? "missing" : `app_${config.appId}`}`, false);
  }
  return config.searchKey;
}

/** The config page yields the region's index read as `next`; every other entry is an index page. */
export function parseUbisoftPage(body: string, region: Region, entry: PlanEntry): ListingParse {
  if (entry.key === UBISOFT_CONFIG_ENTRY.key) {
    return { offers: [], rejected: [], next: [ubisoftIndexEntry(region, searchKeyFrom(body))] };
  }
  return parseUbisoftListing(body, region, entry);
}

/** A US site lists ~800 products; far fewer priced ones means the index or the parse is broken. */
const CANARY_MIN_PRICED = 500;
/** Rainbow Six Siege, Elite Edition: a HOT game on every site since 2025. */
export const UBISOFT_CANARY_PRODUCT = "678a6d7b5d3e5372206a0640";

/**
 * The live canary (pipeline §3a): the config page and the US site index (2 store calls). Fails on
 * a missing search config, a truncated or mostly unparseable index, rejected products, or the HOT
 * canary product missing or unpriced.
 */
export async function ubisoftCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const index = ubisoftIndexEntry(US, searchKeyFrom(await read(UBISOFT_CONFIG_ENTRY)));
  const listing = parseUbisoftListing(await read(index), US, index);
  const failures: string[] = [];
  const priced = listing.offers.filter((offer) => offer.status === "priced");
  if (listing.next !== undefined) failures.push(`US index over the page cap (${listing.next.length} slices)`);
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on the US site`);
  if (listing.rejected.length > 0) failures.push(`${listing.rejected.length} rejected (${listing.rejected[0].reason})`);
  if (!priced.some((offer) => offer.productId === UBISOFT_CANARY_PRODUCT)) failures.push(`${UBISOFT_CANARY_PRODUCT}: missing or unpriced`);
  return { failures, storeCalls: 2, productsChecked: priced.length };
}

/**
 * PRICE-UBI: Ubisoft Store prices from the store's own public search index (store_api, read by
 * the Worker itself). A sweep reads the config page for the live search key, then one index page
 * per storefront site, which covers every product on it: 38 regions on 18 sites, every 6 h.
 */
export function createUbisoftAdapter(options: { regions?: readonly Region[] } = {}): ListingAdapter {
  return {
    store: "ubisoft",
    route: "store_api",
    fetchStep: "direct",
    apiSellable: true,
    regions: options.regions ?? UBISOFT_REGIONS,
    mode: "listing",
    sweepEveryMs: 6 * HOUR_MS,
    listingPlan: ubisoftListingPlan,
    parseListing: parseUbisoftPage,
    classify: classifyUbisoftResponse,
    productIdPattern: UBISOFT_PRODUCT_ID,
    productUrl: ubisoftProductUrl,
    canary: (read) => ubisoftCanary(read),
  };
}

export const ubisoftAdapter: ListingAdapter = createUbisoftAdapter();
