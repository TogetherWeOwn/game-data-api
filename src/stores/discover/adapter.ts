import { FetchFailure, type CanaryResult, type ListingAdapter, type ListingParse, type PlanEntry, type PricedOffer, type ResponseClass } from "../../prices/types";
import { classifyJson, HOUR_MS, parseJson } from "../shared";
import { isNotFound, parseDiscoverDetail, parseDiscoverListing, resolveDiscoverDetail } from "./parse";
import { DISCOVER_DETAIL_PREFIX, DISCOVER_PRODUCT_ID, DISCOVER_REGIONS, discoverListingEntry, discoverProductEntry, discoverProductUrl } from "./plan";

const DAY_MS = 24 * HOUR_MS;
/** The store sold ~820 products in Germany on 2026-12-03. */
const CANARY_MIN_LISTED = 300;
/** A first page of 100 priced 98 on 2026-12-03. */
const CANARY_MIN_PRICED = 50;
/** Products whose German SKU must carry the listing's discount and its end. */
const CANARY_PRODUCTS = 3;

/**
 * Live canary (pipeline §3a): listing page 0, then the product reads of its first discounted
 * products (or first products). The listing is a change signal only (parse.ts): each sampled
 * product must match the card's UUID and its German SKU must agree with the card's sale and sale end.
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
    // Read as the product read the sweep writes from (parseDetail), out-of-stock answer included.
    const entry = discoverProductEntry(de, signal.productId, signal.meta?.productUuid);
    const body = await read(entry);
    let own: ListingParse;
    try {
      own = parseDiscoverDetail(body, de, entry, now);
    } catch (error) {
      if (!(error instanceof FetchFailure)) throw error;
      failures.push(`${signal.productId} product: ${error.signal}`);
      continue;
    }
    const offer = own.offers[0];
    if (offer === undefined) failures.push(`${signal.productId} product: ${own.rejected[0]?.reason ?? "nothing"}`);
    else if (offer.status !== "priced") failures.push(`${signal.productId}: product ${offer.status}, card priced`);
    // Discounts are whole percents on the card; the SKU's cents round to within a point of them.
    else if (Math.abs(offer.discountPercent - signal.discountPercent) > 1 || offer.saleEndsAt !== signal.saleEndsAt) {
      failures.push(
        `${signal.productId}: listing -${signal.discountPercent}% until ${String(signal.saleEndsAt)}, product -${offer.discountPercent}% until ${String(offer.saleEndsAt)}`,
      );
    }
  }
  return { failures, storeCalls: 1 + samples.length, productsChecked: page.offers.length + page.rejected.length };
}

/**
 * The shared JSON rules, except the API's own "not found" answer for a product it no longer has
 * (404 `{"status":404,"message":"No value present"}`), which is read: a product read then validates
 * nothing, so an unchanged card stops confirming the old price. A listing page that gets it fails
 * as broken (parse.ts), as before, without backing the store off.
 */
export function classifyDiscover(response: { status: number; location: string | null; body: string }): ResponseClass {
  if (response.status === 404 && isNotFound(parseJson(response.body))) return "ok";
  return classifyJson(response);
}

/**
 * Discover Games (discover.games, run by Whalepass; publisher-direct keys, listed as authorised
 * by r/GameDeals): the storefront's own catalog API, read by the Worker itself (plain reads from
 * our server worked 2026-12-03). A sweep is ~9 pages of 100 (EUR, see DISCOVER_REGIONS); every
 * 6 h ≈ 36 requests a day. The listing prices by the reader's IP country, so its cards are change
 * signals only (`listingIsSignalOnly`, parse.ts) and the written price is the German SKU from the
 * product read: ~820 reads on the first sweep, then sales that start, change or end, and every
 * product again after 2 days (~410 reads a day), since the signal cannot see a
 * regular-price change. Items carry the IGDB id, which links them to the catalog.
 */
export const discoverAdapter: ListingAdapter = {
  store: "discover",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  classify: classifyDiscover,
  apiSellable: true,
  regions: DISCOVER_REGIONS,
  productIdPattern: DISCOVER_PRODUCT_ID,
  productUrl: (productId) => discoverProductUrl(productId),
  listingPlan: (region) => [discoverListingEntry(region)],
  parseListing: (body, region, entry, fetchedAt) => parseDiscoverListing(body, region, entry, fetchedAt ?? Date.now()),
  sweepEveryMs: 6 * HOUR_MS,
  canary: discoverCanary,
  listingIsSignalOnly: true,
  signalRevalidateAfterMs: 2 * DAY_MS,
  detailRequest: (productId, region, meta) => discoverProductEntry(region, productId, meta?.productUuid),
  resolveDetailRequest: resolveDiscoverDetail,
  detailKeyPrefix: DISCOVER_DETAIL_PREFIX,
  parseDetail: (body, region, entry, fetchedAt) => parseDiscoverDetail(body, region, entry, fetchedAt ?? Date.now()),
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.igdbId === undefined && meta.title === undefined) return null;
    return { productId, igdbId: meta.igdbId, title: meta.title };
  },
};
