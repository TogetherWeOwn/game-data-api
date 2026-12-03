import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer } from "../../prices/types";
import { classifyJson, HOUR_MS } from "../shared";
import { parseDiscoverDetail, parseDiscoverListing, parseDiscoverProduct } from "./parse";
import { DISCOVER_DETAIL_PREFIX, DISCOVER_PRODUCT_ID, DISCOVER_REGIONS, discoverListingEntry, discoverProductEntry, discoverProductUrl } from "./plan";

/** The store sold ~820 products in Germany on 2026-12-03. */
const CANARY_MIN_LISTED = 300;
/** A first page of 100 priced 98 on 2026-12-03. */
const CANARY_MIN_PRICED = 50;
/** Products whose German SKU must carry the listing's discount and its end. */
const CANARY_PRODUCTS = 3;

/**
 * Live canary (pipeline §3a): listing page 0, then the product reads of its first discounted
 * products (or first products). The listing is a change signal only (parse.ts): each sampled
 * product's German SKU must read as a EUR price whose sale and sale end agree with the card's, the
 * one assumption the signal makes.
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

  const samples = [...new Set([...priced.filter((signal) => signal.discountPercent > 0), ...priced])].slice(0, CANARY_PRODUCTS);
  for (const signal of samples) {
    const own = parseDiscoverProduct(await read(discoverProductEntry(de, signal.productId)), signal.productId, de, now);
    if (typeof own === "string") failures.push(`${signal.productId} product: ${own}`);
    // Discounts are whole percents on the card; the SKU's cents round to within a point of them.
    else if (Math.abs(own.discountPercent - signal.discountPercent) > 1 || own.saleEndsAt !== signal.saleEndsAt) {
      failures.push(
        `${signal.productId}: listing -${signal.discountPercent}% until ${String(signal.saleEndsAt)}, product -${own.discountPercent}% until ${String(own.saleEndsAt)}`,
      );
    }
  }
  return { failures, storeCalls: 1 + samples.length, productsChecked: page.offers.length + page.rejected.length };
}

/**
 * Discover Games (discover.games, run by Whalepass; publisher-direct keys, listed as authorised
 * by r/GameDeals): the storefront's own catalog API, read by the Worker itself (plain reads from
 * our server worked 2026-12-03). A sweep is ~9 pages of 100 (EUR, see DISCOVER_REGIONS); every
 * 6 h ≈ 36 requests a day. The listing prices by the reader's IP country, so its cards are change
 * signals only (`listingIsSignalOnly`, parse.ts) and the written price is the German SKU from the
 * product read: ~820 reads on the first sweep, then sales that start, change or end and the
 * 28-day revalidation. Items carry the IGDB id, which links them to the catalog.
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
  listingIsSignalOnly: true,
  detailRequest: (productId, region) => discoverProductEntry(region, productId),
  detailKeyPrefix: DISCOVER_DETAIL_PREFIX,
  parseDetail: (body, region, entry, fetchedAt) => parseDiscoverDetail(body, region, entry, fetchedAt ?? Date.now()),
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.igdbId === undefined && meta.title === undefined) return null;
    return { productId, igdbId: meta.igdbId, title: meta.title };
  },
};
