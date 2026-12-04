import type { CanaryResult, ListingAdapter, PlanEntry } from "../../prices/types";
import { HOUR_MS, MIN_PARSE_RATE } from "../shared";
import { classifyIndieGala, indieGalaHeader, INDIEGALA_MAX_PAGES, parseIndieGalaPage } from "./parse";
import { INDIEGALA_PRODUCT_ID, INDIEGALA_REGIONS, indieGalaFeedEntry, indieGalaProductUrl, indieGalaRegion } from "./plan";

/** A full page holds 500 items; page 1 priced 495 for the US on 2026-12-03. */
const MIN_PRICED = 400;
/** The store listed 9,411 games over 19 pages; far fewer pages means a cut feed. */
const MIN_PAGES = 10;
/** Feed pages run ~10–11 MB (each item carries its description). */
const MAX_PAGE_BYTES = 24 * 1024 * 1024;

/**
 * Two store calls: US page 1 and the last page it reports. Passes when page 1 parses at the canary
 * rate with enough priced products and a plausible page count within the sweep's cap, and the last
 * page answers as that page with the item count the header implies: the feed is whole end to end.
 */
export async function indieGalaCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const failures: string[] = [];
  const us = INDIEGALA_REGIONS[0];
  const first = await read(indieGalaFeedEntry(us, 1));
  const parsed = parseIndieGalaPage(first, us, indieGalaFeedEntry(us, 1), now);
  const header = indieGalaHeader(first);
  const pages = header?.pages ?? 0;
  const entries = parsed.offers.length + parsed.rejected.length;
  const priced = parsed.offers.filter((offer) => offer.status === "priced").length;
  if (parsed.offers.length < MIN_PARSE_RATE * entries) failures.push(`page 1: ${parsed.rejected.length} of ${entries} rejected`);
  if (priced < MIN_PRICED) failures.push(`page 1: only ${priced} priced products`);
  if (header === null || pages < MIN_PAGES) return { failures: [...failures, `only ${pages} feed pages`], storeCalls: 1, productsChecked: entries };
  const lastBody = await read(indieGalaFeedEntry(us, pages));
  const last = parseIndieGalaPage(lastBody, us, indieGalaFeedEntry(us, pages), now);
  // The last page must agree it is the last page of the same feed, or pages past it go unchecked.
  const lastHeader = indieGalaHeader(lastBody);
  if (lastHeader !== null && (lastHeader.pages !== pages || lastHeader.games !== header.games)) {
    failures.push(`page ${pages} reports ${lastHeader.pages} pages and ${lastHeader.games} games, page 1 ${pages} and ${header.games}`);
  }
  const lastEntries = last.offers.length + last.rejected.length;
  if (last.offers.length === 0 || last.offers.length < MIN_PARSE_RATE * lastEntries) {
    failures.push(`page ${pages}: ${last.offers.length} of ${lastEntries} parsed`);
  }
  // Pages past the cap would never be read by a sweep.
  if (pages > INDIEGALA_MAX_PAGES) failures.push(`${pages} feed pages, sweeps read ${INDIEGALA_MAX_PAGES}`);
  return { failures, storeCalls: 2, productsChecked: entries + lastEntries };
}

/**
 * IndieGala: the store's public games feed (`store_games_rss`), read by the Worker itself (plain
 * reads from our server worked 2026-12-03). Each page lists 500 products with USD, GBP and EUR
 * prices, the discount window and region limits, so no product page is needed. A sweep per region
 * is 19 reads (~200 MB); the feed is the same for every region, so sweeps run every 12 h:
 * ~114 reads and ~1.2 GB a day, D1 rows only where a price changed.
 */
export const indieGalaAdapter: ListingAdapter = {
  store: "indiegala",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: INDIEGALA_REGIONS,
  sweepEveryMs: 12 * HOUR_MS,
  maxBodyBytes: MAX_PAGE_BYTES,
  canary: indieGalaCanary,
  classify: classifyIndieGala,
  productIdPattern: INDIEGALA_PRODUCT_ID,
  productUrl: indieGalaProductUrl,
  listingPlan: (region) => [indieGalaFeedEntry(region, 1)],
  parseListing: (body, region, entry, fetchedAt) => parseIndieGalaPage(body, indieGalaRegion(region), entry, fetchedAt ?? Date.now()),
  // The feed lists no Steam app id: a full product's title is the hint; an add-on is judged unmatched.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition") return { productId };
    return meta.title === undefined ? null : { productId, title: meta.title, edition: meta.edition };
  },
};
