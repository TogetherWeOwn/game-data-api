import { titleHint } from "../catalog-map";
import { FetchFailure, type CanaryResult, type ListingAdapter, type ListingParse, type PlanEntry, type Region } from "../../prices/types";
import { classifyUbisoftResponse, parseUbisoftListing } from "./parse";
import { UBISOFT_CONFIG_ENTRY, extractUbisoftSearchConfig, ubisoftIndexEntries, ubisoftListingPlan } from "./plan";
import { UBISOFT_ALGOLIA_APP_ID, UBISOFT_PRODUCT_ID, UBISOFT_REGIONS, UBISOFT_REGION_SITE } from "./sites";

export { classifyUbisoftResponse, parseUbisoftListing } from "./parse";
export { UBISOFT_CONFIG_ENTRY, UBISOFT_PRODUCT_TYPES, extractUbisoftSearchConfig, ubisoftIndexEntries, ubisoftListingPlan } from "./plan";
export { UBISOFT_PRODUCT_ID, UBISOFT_REGIONS, UBISOFT_REGION_SITE } from "./sites";

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };

/** The region's storefront page; the store redirects `/<site>/<id>.html` to the slugged URL. */
export function ubisoftProductUrl(productId: string, region: string): string {
  const site = UBISOFT_REGION_SITE[region]?.site ?? "us";
  return `https://store.ubisoft.com/${site}/${encodeURIComponent(productId)}.html`;
}

/** The live search key from a store page; a page without a usable config is a store change. */
function searchKeyFrom(html: string): string {
  const config = extractUbisoftSearchConfig(html);
  if (config === null || config.appId !== UBISOFT_ALGOLIA_APP_ID) {
    throw new FetchFailure(`broken_ubisoft:search_config_${config === null ? "missing" : `app_${config.appId}`}`, false);
  }
  return config.searchKey;
}

/** The config page yields the region's index slices as `next`; every other entry is an index slice. */
export function parseUbisoftPage(body: string, region: Region, entry: PlanEntry): ListingParse {
  if (entry.key === UBISOFT_CONFIG_ENTRY.key) {
    return { offers: [], rejected: [], next: ubisoftIndexEntries(region, searchKeyFrom(body)) };
  }
  return parseUbisoftListing(body, region);
}

/** A site lists ~700–810 products; far fewer distinct priced ones means the index or parse broke. */
const CANARY_MIN_PRICED = 500;
/** Rainbow Six Siege, Elite Edition: a HOT game on every site since 2025. */
export const UBISOFT_CANARY_PRODUCT = "678a6d7b5d3e5372206a0640";
/** US (single currency) and the LATAM index (nine currencies on one site), as two regions each. */
const CANARY_REGIONS: readonly Region[] = [US, { code: "br", currency: "BRL" }, { code: "mx", currency: "MXN" }];

/** Reads one region's index slices the way a sweep does. */
async function readIndex(read: (entry: PlanEntry) => Promise<string>, region: Region, searchKey: string) {
  const offers: ListingParse["offers"] = [];
  const rejected: ListingParse["rejected"] = [];
  for (const entry of ubisoftIndexEntries(region, searchKey)) {
    const page = parseUbisoftListing(await read(entry), region);
    offers.push(...page.offers);
    rejected.push(...page.rejected);
  }
  return { offers, rejected };
}

/**
 * The live canary (pipeline §3a): the config page and both index slices of the US site and of the
 * LATAM site, the latter read as BRL and MXN (5 store calls; reads are cached per URL, so BR and
 * MX share theirs). Fails on a missing search config, fewer than 500 distinct priced products for
 * a region, rejected products, a slice over the page cap, or the HOT product missing or unpriced.
 */
export async function ubisoftCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const searchKey = searchKeyFrom(await read(UBISOFT_CONFIG_ENTRY));
  const bodies = new Map<string, Promise<string>>();
  const cachedRead = (entry: PlanEntry) => {
    if (!bodies.has(entry.url)) bodies.set(entry.url, read(entry));
    return bodies.get(entry.url)!;
  };
  const failures: string[] = [];
  let productsChecked = 0;
  for (const region of CANARY_REGIONS) {
    const index = await readIndex(cachedRead, region, searchKey);
    const priced = new Set(index.offers.filter((offer) => offer.status === "priced").map((offer) => offer.productId));
    productsChecked += priced.size;
    if (priced.size < CANARY_MIN_PRICED) failures.push(`${region.code}: only ${priced.size} distinct priced products`);
    if (index.rejected.length > 0) failures.push(`${region.code}: ${index.rejected.length} rejected (${index.rejected[0].reason})`);
    if (!priced.has(UBISOFT_CANARY_PRODUCT)) failures.push(`${region.code}: ${UBISOFT_CANARY_PRODUCT} missing or unpriced`);
  }
  return { failures, storeCalls: 1 + bodies.size, productsChecked };
}

/**
 * PRICE-UBI: Ubisoft Store prices from the store's own public search index (store_api, read by
 * the Worker itself). Each region's sweep reads the config page for the live search key, then its
 * site's index as two product-type slices, which cover every product on the site: 38 regions on
 * 18 sites every 6 h, 114 requests per sweep (37 once the runner shares identical entries).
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
    // Titles are the only evidence (src/stores/catalog-map.ts).
    catalogHint: titleHint,
  };
}

export const ubisoftAdapter: ListingAdapter = createUbisoftAdapter();
