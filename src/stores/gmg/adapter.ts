import { FetchFailure, type CanaryResult, type ListingAdapter, type PlanEntry, type ResponseClass } from "../../prices/types";
import { gmgProductPageData, parseGmgProductPage, parseGmgSlice } from "./parse";
import { GMG_PRODUCT_ID, GMG_REGIONS, gmgDetailEntry, gmgListingPlan, gmgProductUrl, gmgSliceEntry } from "./plan";

const HOUR_MS = 3_600_000;
/** Recent ids: 921 products, ~580 priced in the US on 2026-12-03. */
export const GMG_CANARY_ENTRY: PlanEntry = gmgSliceEntry(GMG_REGIONS[0], 58_000, 60_000);
const MIN_PRICED = 200;
/** Product pages the canary tries in turn: the index lags, so its first pick may have just left the store. */
const CANARY_PAGE_TRIES = 3;
const CANARY_SLOT_MS = 6 * 3_600_000;
/**
 * Product page reads per index slice and sweep. A home-line page read takes ~11 s and the
 * collector runs 4 at once, so 33 slices x 12 = 396 pages fit inside a ticket's 30 minutes.
 */
export const GMG_DETAILS_PER_SLICE = 12;

/** The store's Algolia index answers the Worker; product pages only the home line. */
export function gmgReadsDirectly(entry: PlanEntry): boolean {
  try {
    return new URL(entry.url).hostname.endsWith(".algolia.net");
  } catch {
    return false;
  }
}

/**
 * Index answers are JSON, product pages HTML. A product page without its product data is a
 * challenge or error page (a block); a page that is gone (404/410) is empty, so its product is not
 * validated and goes stale. A JSON 4xx is a changed or retired search key: broken.
 */
export function classifyGmg(response: { status: number; body: string }): ResponseClass {
  const { status, body } = response;
  const json = body.trimStart().startsWith("{");
  if (status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400)) return "blocked";
  if (status === 200) return json || gmgProductPageData(body) !== null ? "ok" : "blocked";
  if ((status === 404 || status === 410) && !json) return "empty";
  return "broken";
}

/**
 * Two kinds of store call. The slice of recent GameVariantIds (read by the Worker) must be complete
 * (not over the cap), parse cleanly and hold enough priced products. Then one product page from
 * that slice (read over the owner home line) must validate as a US-priced product, which proves the
 * route the prices are written from: the page must show a USD price. The index lags the page, so
 * their prices are not compared.
 */
export async function gmgCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const region = GMG_REGIONS[0];
  const slice = parseGmgSlice(await read(GMG_CANARY_ENTRY), region, GMG_CANARY_ENTRY);
  let storeCalls = 1;
  const failures: string[] = [];
  if (slice.next !== undefined) failures.push("canary slice is over the hit cap or its count is estimated");
  if (slice.rejected.length > 0) failures.push(`${slice.rejected.length} rejected: ${slice.rejected[0].reason}`);
  const priced = slice.offers.filter((offer) => offer.status === "priced").map((offer) => offer.productId).sort();
  if (slice.next === undefined && priced.length < MIN_PRICED) failures.push(`only ${priced.length} priced products in the canary slice`);
  let validated = false;
  const pageFailures: string[] = [];
  // A different sample each 6 h slot (the same one for every request of one run), so a few pages
  // that left the store cannot fail every slot.
  const start = priced.length === 0 ? 0 : Math.floor(now / CANARY_SLOT_MS) % priced.length;
  const sample = [...priced.slice(start), ...priced.slice(0, start)].slice(0, CANARY_PAGE_TRIES);
  for (const productId of sample) {
    const entry = gmgDetailEntry(productId, region);
    storeCalls += 1;
    let body: string;
    try {
      body = await read(entry);
    } catch (error) {
      // A page that is gone is the index lagging: try the next product. Blocks and relay requests propagate.
      if (error instanceof FetchFailure && error.signal.startsWith("canary_empty")) {
        pageFailures.push(`${productId}: page gone`);
        continue;
      }
      throw error;
    }
    const page = parseGmgProductPage(body, region, entry);
    const [offer] = page.offers;
    if (offer?.status === "priced" && offer.currency === region.currency) {
      validated = true;
      break;
    }
    pageFailures.push(`${productId}: ${page.rejected[0]?.reason ?? `page says ${offer?.status ?? "nothing"}`}`);
  }
  if (!validated) failures.push(`no product page validated (${pageFailures.join("; ") || "no priced product to read"})`);
  return { failures, storeCalls, productsChecked: slice.offers.length + slice.rejected.length + storeCalls - 1 };
}

/**
 * Green Man Gaming. Change signal: the store's own Algolia product index (13,595 products in the
 * US index, 2026-12-03), read by the Worker itself in GameVariantId slices: 33 requests per sweep
 * (measured; no slice hit the 1,000-hit cap), <= ~390 KB each. The index is rebuilt about daily
 * (on 3 Dec it still listed a Black Friday $50.39 the page had raised to $61.59), so its rows
 * are signals only (`listingIsSignalOnly`): every new or changed entry is confirmed by its
 * product page, read over the owner home line by the collector (www.greenmangaming.com answers
 * our server 406), and only that page's price and sale end are written. US only: the home line
 * sees USD pages.
 *
 * The collector drives the whole store (`home_proxy`): it asks for due work, relays index
 * tickets without reading them (`readsDirectly`) and reads product pages through page-read.
 * Trust boundary: a product page's HTML is authenticated only by the collector's signing key (the
 * Worker cannot read the page itself). The collector is our own ops-server script and can relay
 * only a page the Worker ticketed, once, within 30 minutes; the parser validates every field.
 */
export const gmgAdapter: ListingAdapter = {
  store: "gmg",
  mode: "listing",
  // Written prices come from product pages read over the home line; the index only signals.
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: GMG_REGIONS,
  sweepEveryMs: 6 * HOUR_MS,
  canary: gmgCanary,
  classify: classifyGmg,
  readsDirectly: gmgReadsDirectly,
  productIdPattern: GMG_PRODUCT_ID,
  productUrl: (productId) => gmgProductUrl(productId),
  listingPlan: gmgListingPlan,
  parseListing: parseGmgSlice,
  detailRequest: gmgDetailEntry,
  parseDetail: parseGmgProductPage,
  listingIsSignalOnly: true,
  // Catalog links from the index: games and editions only. An add-on must not name its base game, so a product
  // the index calls an add-on is judged with no evidence, which drops any link it had.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition") return { productId };
    if (meta.steamAppId === undefined && meta.title === undefined) return null;
    return { productId, steamAppId: meta.steamAppId, title: meta.title, edition: meta.edition };
  },
  detailsPerPage: GMG_DETAILS_PER_SLICE,
};
