import { decimalTextToMinor, majorToMinor } from "../../prices/money";
import type { CanaryResult, ListingAdapter, ListingParse, PlanEntry, PricedOffer, Region } from "../../prices/types";
import { classifyJson, HOUR_MS, isRecord, parseJson } from "../shared";
import { parseMuve, parseMuveListing } from "./parse";
import { MUVE_PRODUCT_ID, MUVE_REGIONS, muveEntryKind, muveListingEntry, muveProductUrl } from "./plan";

/** 2,309 PC games were in stock in Germany on 2026-12-03. */
const CANARY_MIN_LISTED = 500;
/** The first German page priced 76 of 100 on 2026-12-03. */
const CANARY_MIN_PRICED = 40;

/** The final price each listing item shows, by sku: the store's other rendering of a price. */
function listedFinal(body: string, currency: string): Map<string, number> {
  const json = parseJson(body);
  const shown = new Map<string, number>();
  if (!isRecord(json) || !Array.isArray(json.data)) return shown;
  for (const item of json.data) {
    if (!isRecord(item) || typeof item.sku !== "string") continue;
    // The store writes decimal text ("12.90") and, for some products, a number (12.9).
    const price = item.final_price;
    const minor = typeof price === "string" ? decimalTextToMinor(price, currency) : typeof price === "number" ? majorToMinor(price, currency) : null;
    if (minor !== null) shown.set(item.sku, minor);
  }
  return shown;
}

/**
 * Live canary (pipeline §3a), two store calls: the German listing page 1 and the price read of
 * its products. Every priced product's price must equal the final price its listing item shows
 * (two official renderings of one price); fails on a thin page, any rejected entry, a sale
 * already over, or any disagreement.
 */
export async function muveCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const de = MUVE_REGIONS[0];
  const failures: string[] = [];
  const body = await read(muveListingEntry(de));
  const page = parseMuveListing(body, de, muveListingEntry(de), 1);
  if (page.listed === undefined || page.listed < CANARY_MIN_LISTED) failures.push(`only ${String(page.listed)} PC games in stock`);
  if (page.rejected.length > 0) failures.push(`listing: ${page.rejected.length} rejected: ${page.rejected[0].reason}`);
  const pricesEntry = page.next?.find((entry) => muveEntryKind(entry.key).kind === "prices");
  if (pricesEntry === undefined) return { failures: [...failures, "no products to price"], storeCalls: 1, productsChecked: 0 };

  const prices = parseMuve(await read(pricesEntry), de, pricesEntry, "prices", 1);
  const priced = prices.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on page 1`);
  if (prices.rejected.length > 0) failures.push(`prices: ${prices.rejected.length} rejected: ${prices.rejected[0].reason}`);
  const shown = listedFinal(body, de.currency);
  // A product whose listing shows no readable price has nothing to compare; enough must.
  const compared = priced.filter((offer) => shown.has(offer.productId));
  if (compared.length < CANARY_MIN_PRICED) failures.push(`only ${compared.length} products comparable with their listing price`);
  const disagree = compared.filter((offer) => shown.get(offer.productId) !== offer.finalMinor);
  if (disagree.length > 0) {
    const first = disagree[0];
    failures.push(`${disagree.length} disagree, e.g. ${first.productId}: listed ${String(shown.get(first.productId))}, priced ${first.finalMinor}`);
  }
  const ended = priced.find((offer) => typeof offer.saleEndsAt === "number" && offer.saleEndsAt <= now);
  if (ended) failures.push(`${ended.productId}: sale ended ${new Date(ended.saleEndsAt!).toISOString()}`);
  return { failures, storeCalls: 2, productsChecked: prices.offers.length + prices.rejected.length };
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = muveEntryKind(entry.key);
  if (kind.region !== region.code) throw new Error(`muve entry ${entry.key} read for region ${region.code}`);
  return parseMuve(body, region, entry, kind.kind, kind.page);
}

/**
 * Muve (muve.games / muve.pl, Muve S.A., Warsaw; publisher-authorised retailer): the storefront's
 * own catalog API, read by the Worker itself (plain reads from our server worked 2026-12-03). A
 * sweep of one region is ~24 listing pages of 100 in-stock PC games plus one price read per page
 * (~48 requests); 2 regions every 12 h ≈ 190 requests a day. The listing alone shows only the
 * final price, so the price read supplies the regular price and the sale's end.
 */
export const muveAdapter: ListingAdapter = {
  store: "muve",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  classify: classifyJson,
  apiSellable: true,
  regions: MUVE_REGIONS,
  productIdPattern: MUVE_PRODUCT_ID,
  productUrl: muveProductUrl,
  listingPlan: (region) => [muveListingEntry(region)],
  parseListing,
  sweepEveryMs: 12 * HOUR_MS,
  canary: muveCanary,
  catalogHint(productId, meta) {
    if (meta?.title === undefined) return null;
    return { productId, title: meta.title };
  },
};
