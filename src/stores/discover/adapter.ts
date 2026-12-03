import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer } from "../../prices/types";
import { classifyJson, HOUR_MS } from "../shared";
import { parseDiscoverListing, parseDiscoverProduct } from "./parse";
import { DISCOVER_PRODUCT_ID, DISCOVER_REGIONS, discoverListingEntry, discoverProductEntry, discoverProductUrl } from "./plan";

/** The store sold ~820 products in Germany on 2026-12-03. */
const CANARY_MIN_LISTED = 300;
/** A first page of 100 priced 98 on 2026-12-03. */
const CANARY_MIN_PRICED = 50;
/** Products whose own page price must equal the listing's. */
const CANARY_PRODUCTS = 3;

/**
 * Live canary (pipeline §3a): listing page 0, then the product reads of its first discounted
 * products (or first products), whose German SKU price must equal the listing's. That guards the
 * one assumption the route makes: that the listing's EUR price is the price charged in Germany,
 * not a conversion from whatever region the reader's address falls in.
 */
export async function discoverCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const de = DISCOVER_REGIONS[0];
  const failures: string[] = [];
  const page = parseDiscoverListing(await read(discoverListingEntry(de)), de, discoverListingEntry(de), now);
  const priced = page.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (page.total === undefined || page.total < CANARY_MIN_LISTED) failures.push(`only ${String(page.total)} products listed`);
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on page 0`);
  if (page.rejected.length > 0) failures.push(`${page.rejected.length} rejected: ${page.rejected[0].reason}`);
  // The sweep reads only the pages page 0 plans: they must cover every product listed.
  // At the page size the server served, whatever was asked for.
  const planned = ((page.next?.length ?? 0) + 1) * (page.offers.length + page.rejected.length);
  if (page.total !== undefined && planned < page.total) failures.push(`${page.total} products listed but only ${planned} planned`);

  const samples = [...new Set([...priced.filter((offer) => offer.finalMinor < offer.initialMinor), ...priced])].slice(0, CANARY_PRODUCTS);
  for (const sample of samples) {
    const own = parseDiscoverProduct(await read(discoverProductEntry(de, sample.productId)), sample.productId, de, now);
    if (typeof own === "string") failures.push(`${sample.productId} product: ${own}`);
    else if (own.initialMinor !== sample.initialMinor || own.finalMinor !== sample.finalMinor) {
      failures.push(`${sample.productId}: listing ${sample.finalMinor}/${sample.initialMinor}, product ${own.finalMinor}/${own.initialMinor}`);
    }
  }
  return { failures, storeCalls: 1 + samples.length, productsChecked: page.offers.length + page.rejected.length };
}

/**
 * Discover Games (discover.games, run by Whalepass; publisher-direct keys, listed as authorised
 * by r/GameDeals): the storefront's own catalog API, read by the Worker itself (plain reads from
 * our server worked 2026-12-03). A sweep is ~9 pages of 100 (EUR, see DISCOVER_REGIONS); every
 * 6 h ≈ 36 requests a day. Items carry the IGDB id, which links them to the catalog.
 */
export const discoverAdapter: ListingAdapter = {
  store: "discover",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  classify: classifyJson,
  apiSellable: true,
  regions: DISCOVER_REGIONS,
  productIdPattern: DISCOVER_PRODUCT_ID,
  productUrl: (productId) => discoverProductUrl(productId),
  listingPlan: (region) => [discoverListingEntry(region)],
  parseListing: (body, region, entry, fetchedAt) => parseDiscoverListing(body, region, entry, fetchedAt ?? Date.now()),
  sweepEveryMs: 6 * HOUR_MS,
  canary: discoverCanary,
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.igdbId === undefined && meta.title === undefined) return null;
    return { productId, igdbId: meta.igdbId, title: meta.title };
  },
};
