import { FetchFailure, type CanaryResult, type ListingAdapter, type PlanEntry, type PricedOffer, type ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseGamebilletListing, parseGamebilletProduct } from "./parse";
import { GAMEBILLET_PAGE_SIZE, GAMEBILLET_PRODUCT_ID, GAMEBILLET_REGIONS, gamebilletDetailEntry, gamebilletPageEntry, gamebilletProductUrl } from "./plan";

/** Live 2026-12-03: 361 pages of 20 products. */
const CANARY_MIN_PAGES = 150;
/** Priced cards page 1 of each listing must hold (20 a page). */
const CANARY_MIN_PRICED = 15;
const CANARY_PAGE_TRIES = 5;
/**
 * Only timed sales show a regular price, and the untimed ones are standing -15% to -17% discounts
 * (about 4 in 10 discounted products, 2026-12-03): the canary samples deeper cuts first.
 */
const CANARY_TIMED_CUT = 20;
const CANARY_SLOT_MS = 6 * HOUR_MS;

/**
 * Product page reads one listing page may ask for per sweep. Listing pages are chained (parse.ts),
 * so with 4 collector workers 2 product reads per listing page keep the queue from growing at any
 * read latency. A full sweep is 361 chained listing reads (~45 min at ~7 s). Only discounted
 * products need their page (cards off sale are exact offers); after the first sweeps only sales
 * that start or change and the 28-day revalidation are read.
 */
export const GAMEBILLET_DETAILS_PER_PAGE = 2;

/**
 * Store calls: page 1 of the hot deals and of every product, then a discounted product's own page.
 * Both listings must parse cleanly with enough priced cards (a page in another currency rejects
 * every card), the full listing must report its usual size, and the product page must agree with
 * the deals card on the price now and show a higher regular price, in the US.
 */
export async function gamebilletCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const us = GAMEBILLET_REGIONS[0];
  const failures: string[] = [];
  const hotEntry = gamebilletPageEntry(us, "hot", 1);
  const fullEntry = gamebilletPageEntry(us, "full", 1);
  const deals = parseGamebilletListing(await read(hotEntry), us, hotEntry);
  const all = parseGamebilletListing(await read(fullEntry), us, fullEntry);
  let storeCalls = 2;
  const pages = (all.total ?? 0) / GAMEBILLET_PAGE_SIZE;
  if (pages < CANARY_MIN_PAGES) failures.push(`only ${pages} listing pages`);
  const discounted = deals.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && offer.discountPercent > 0);
  if (discounted.length < CANARY_MIN_PRICED) failures.push(`only ${discounted.length} discounted cards on hot deals page 1`);
  const priced = all.offers.filter((offer) => offer.status === "priced").length;
  if (priced < CANARY_MIN_PRICED) failures.push(`only ${priced} priced cards on listing page 1`);
  const rejected = [...deals.rejected, ...all.rejected];
  if (rejected.length > 0) failures.push(`${rejected.length} rejected: ${rejected[0].reason}`);

  const deep = discounted.filter((offer) => offer.discountPercent >= CANARY_TIMED_CUT);
  const pool = deep.length > 0 ? deep : discounted;
  const start = pool.length === 0 ? 0 : Math.floor(now / CANARY_SLOT_MS) % pool.length;
  const sample = [...pool.slice(start), ...pool.slice(0, start)].slice(0, CANARY_PAGE_TRIES);
  const pageFailures: string[] = [];
  let validated = false;
  for (const listed of sample) {
    const entry = gamebilletDetailEntry(listed.productId, us);
    storeCalls += 1;
    let body: string;
    try {
      body = await read(entry);
    } catch (error) {
      // A product that left the store since the listing was built: try the next one. Blocks propagate.
      if (error instanceof FetchFailure && error.signal.startsWith("canary_empty")) {
        pageFailures.push(`${listed.productId}: page gone`);
        continue;
      }
      throw error;
    }
    const page = parseGamebilletProduct(body, us, entry);
    const [offer] = page.offers;
    if (offer?.status !== "priced") {
      pageFailures.push(`${listed.productId}: ${page.rejected[0]?.reason ?? `page says ${offer?.status ?? "nothing"}`}`);
    } else if (offer.finalMinor !== listed.finalMinor || offer.initialMinor <= offer.finalMinor) {
      pageFailures.push(`${listed.productId}: page ${offer.initialMinor}->${offer.finalMinor}, card ${listed.finalMinor}`);
    } else {
      validated = true;
      break;
    }
  }
  if (!validated) failures.push(`no product page validated (${pageFailures.join("; ") || "no discounted card to read"})`);
  return { failures, storeCalls, productsChecked: deals.offers.length + all.offers.length + rejected.length + storeCalls - 2 };
}

/**
 * The collector relays page-read's answer (the browser has followed redirects). A listing or
 * product page is ok; a missing product (404/410) is empty, so it is not validated and goes stale;
 * Cloudflare's challenge, a rate limit, a server error or any other page is a block.
 */
export function classifyGamebillet(response: { status: number; location: string | null; body: string }): ResponseClass {
  const { status, body } = response;
  if (status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400)) return "blocked";
  if (status === 404 || status === 410) return "empty";
  if (status !== 200) return "broken";
  if (/<title>\s*(?:Just a moment|Attention Required)|\bcf-chl-/i.test(body)) return "blocked";
  return /<div class="total-pages">|class="catalog-page|<div class="buy-block/.test(body) ? "ok" : "blocked";
}

/**
 * GameBillet (official key store, US): every path answers our server a Cloudflare challenge and
 * there is no feed or search JSON, so its public pages are scraped through Camoufox on the owner's
 * home line (`page-read`, caller `game-data-api:PRICE-GAMEBILLET`). USD only. Listing cards show only
 * the price now and the discount percent, never where the key activates, so every card is a change
 * signal (`listingIsSignalOnly`) whose own page gives the written price: US activation, the regular
 * price and a timed sale's end. Full listing (361 chained pages) every 12 h,
 * hot deals (146 pages) every 6 h: ~1,300 listing reads a day.
 */
export const gamebilletAdapter: ListingAdapter = {
  store: "gamebillet",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: GAMEBILLET_REGIONS,
  productIdPattern: GAMEBILLET_PRODUCT_ID,
  productUrl: (productId) => gamebilletProductUrl(productId),
  classify: classifyGamebillet,
  sweepEveryMs: 12 * HOUR_MS,
  listingPlan: (region) => [gamebilletPageEntry(region, "full", 1)],
  parseListing: parseGamebilletListing,
  hotListingPlan: (region) => [gamebilletPageEntry(region, "hot", 1)],
  hotSweepEveryMs: 6 * HOUR_MS,
  canary: gamebilletCanary,
  detailRequest: gamebilletDetailEntry,
  parseDetail: parseGamebilletProduct,
  listingIsSignalOnly: true,
  detailsPerPage: GAMEBILLET_DETAILS_PER_PAGE,
  // Titles are the only evidence: games and editions link by exact title (an edition, failing that,
  // to its base game); add-ons and bundles never link.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition" || meta.title === undefined) return { productId };
    return { productId, title: meta.title, exactTitle: true, edition: meta.edition };
  },
};
