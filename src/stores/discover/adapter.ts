import {
  FetchFailure,
  type CanaryResult,
  type ListingAdapter,
  type ListingParse,
  type PlanEntry,
  type PricedOffer,
  type ResponseClass,
} from "../../prices/types";
import { classifyJson, HOUR_MS, MIN_PARSE_RATE, parseJson } from "../shared";
import {
  currencyMismatch,
  isNotFound,
  parseDiscoverDetail,
  parseDiscoverListing,
  resolveDiscoverDetail,
} from "./parse";
import {
  DISCOVER_DETAIL_PREFIX,
  DISCOVER_PRODUCT_ID,
  DISCOVER_REGIONS,
  discoverListingEntry,
  discoverProductEntry,
  discoverProductUrl,
} from "./plan";

const DAY_MS = 24 * HOUR_MS;
const CANARY_MIN_LISTED = 300;
const CANARY_MIN_PRICED = 50;
const CANARY_PRODUCTS = 3;

export async function discoverCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const de = DISCOVER_REGIONS[0];
  const failures: string[] = [];
  const page = parseDiscoverListing(
    await read(discoverListingEntry(de)),
    de,
    discoverListingEntry(de),
    now,
  );
  const priced = page.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (page.total === undefined || page.total < CANARY_MIN_LISTED)
    failures.push(`only ${String(page.total)} products listed`);
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced products on page 0`);
  const productsChecked = page.offers.length + page.rejected.length;
  const rejected =
    priced.length < MIN_PARSE_RATE * (priced.length + page.rejected.length)
      ? page.rejected
      : page.rejected.filter(({ reason }) => reason !== currencyMismatch("USD", de));
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);
  const planned = ((page.next?.length ?? 0) + 1) * productsChecked;
  if (page.total !== undefined && planned < page.total)
    failures.push(`${page.total} products listed but only ${planned} planned`);

  const samples = [
    ...new Set([...priced.filter((signal) => signal.discountPercent > 0), ...priced]),
  ].slice(0, CANARY_PRODUCTS);
  for (const signal of samples) {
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
    if (offer === undefined)
      failures.push(`${signal.productId} product: ${own.rejected[0]?.reason ?? "nothing"}`);
    else if (offer.status !== "priced")
      failures.push(`${signal.productId}: product ${offer.status}, card priced`);
    // Discounts are whole percents on the card; the SKU's cents round to within a point of them.
    else if (
      Math.abs(offer.discountPercent - signal.discountPercent) > 1 ||
      offer.saleEndsAt !== signal.saleEndsAt
    ) {
      failures.push(
        `${signal.productId}: listing -${signal.discountPercent}% until ${String(signal.saleEndsAt)}, product -${offer.discountPercent}% until ${String(offer.saleEndsAt)}`,
      );
    }
  }
  return {
    failures,
    storeCalls: 1 + samples.length,
    productsChecked,
  };
}

export function classifyDiscover(response: {
  status: number;
  location: string | null;
  body: string;
}): ResponseClass {
  if (response.status === 404 && isNotFound(parseJson(response.body))) return "ok";
  return classifyJson(response);
}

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
  parseListing: (body, region, entry, fetchedAt) =>
    parseDiscoverListing(body, region, entry, fetchedAt ?? Date.now()),
  sweepEveryMs: 6 * HOUR_MS,
  canary: discoverCanary,
  listingIsSignalOnly: true,
  signalRevalidateAfterMs: 2 * DAY_MS,
  detailRequest: (productId, region, meta) =>
    discoverProductEntry(region, productId, meta?.productUuid),
  resolveLegacyDetail: resolveDiscoverDetail,
  detailKeyPrefix: DISCOVER_DETAIL_PREFIX,
  parseDetail: (body, region, entry, fetchedAt) =>
    parseDiscoverDetail(body, region, entry, fetchedAt ?? Date.now()),
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.igdbId === undefined && meta.title === undefined) return null;
    return { productId, igdbId: meta.igdbId, title: meta.title };
  },
};
