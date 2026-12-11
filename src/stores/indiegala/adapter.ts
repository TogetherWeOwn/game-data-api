import type { CanaryResult, ListingAdapter, PlanEntry } from "../../prices/types";
import { HOUR_MS, MIN_PARSE_RATE } from "../shared";
import {
  classifyIndieGala,
  indieGalaHeader,
  INDIEGALA_MAX_PAGES,
  parseIndieGalaPage,
} from "./parse";
import {
  INDIEGALA_PRODUCT_ID,
  INDIEGALA_REGIONS,
  indieGalaFeedEntry,
  indieGalaProductUrl,
  indieGalaRegion,
} from "./plan";

const MIN_PRICED = 400;
const MIN_PAGES = 10;
const MAX_PAGE_BYTES = 24 * 1024 * 1024;

export async function indieGalaCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const failures: string[] = [];
  const us = INDIEGALA_REGIONS[0];
  const first = await read(indieGalaFeedEntry(us, 1));
  const parsed = parseIndieGalaPage(first, us, indieGalaFeedEntry(us, 1), now);
  const header = indieGalaHeader(first);
  const pages = header?.pages ?? 0;
  const entries = parsed.offers.length + parsed.rejected.length;
  const priced = parsed.offers.filter((offer) => offer.status === "priced").length;
  if (parsed.offers.length < MIN_PARSE_RATE * entries)
    failures.push(`page 1: ${parsed.rejected.length} of ${entries} rejected`);
  if (priced < MIN_PRICED) failures.push(`page 1: only ${priced} priced products`);
  if (header === null || pages < MIN_PAGES)
    return {
      failures: [...failures, `only ${pages} feed pages`],
      storeCalls: 1,
      productsChecked: entries,
    };
  const lastBody = await read(indieGalaFeedEntry(us, pages));
  const last = parseIndieGalaPage(lastBody, us, indieGalaFeedEntry(us, pages), now);
  const lastHeader = indieGalaHeader(lastBody);
  if (lastHeader !== null && (lastHeader.pages !== pages || lastHeader.games !== header.games)) {
    failures.push(
      `page ${pages} reports ${lastHeader.pages} pages and ${lastHeader.games} games, page 1 ${pages} and ${header.games}`,
    );
  }
  const lastEntries = last.offers.length + last.rejected.length;
  if (last.offers.length === 0 || last.offers.length < MIN_PARSE_RATE * lastEntries) {
    failures.push(`page ${pages}: ${last.offers.length} of ${lastEntries} parsed`);
  }
  if (pages > INDIEGALA_MAX_PAGES)
    failures.push(`${pages} feed pages, sweeps read ${INDIEGALA_MAX_PAGES}`);
  return { failures, storeCalls: 2, productsChecked: entries + lastEntries };
}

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
  parseListing: (body, region, entry, fetchedAt) =>
    parseIndieGalaPage(body, indieGalaRegion(region), entry, fetchedAt ?? Date.now()),
  // The feed lists no Steam app id: a full product's title is the hint; an add-on is judged unmatched.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition") return { productId };
    return meta.title === undefined
      ? null
      : { productId, title: meta.title, edition: meta.edition };
  },
};
