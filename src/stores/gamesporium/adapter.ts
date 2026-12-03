import { FetchFailure, MissingRelayBody, type CanaryResult, type ListingAdapter, type PlanEntry, type PricedOffer, type ResponseClass } from "../../prices/types";
import { HOUR_MS } from "../shared";
import { parseGamesporiumPage, parseGamesporiumProduct } from "./parse";
import { GAMESPORIUM_PRODUCT_ID, GAMESPORIUM_REGIONS, gamesporiumPageEntry, gamesporiumProductEntry, gamesporiumProductUrl } from "./plan";

/** Page 1 held 250 products, ~240 sold in Germany, on 2026-12-03. */
const CANARY_MIN_PRICED = 100;
const CANARY_PRODUCTS = 2;

/**
 * Cloudflare guards the shop: a challenge page or a 403/429/503 is a block. Anything else that is
 * not JSON is a broken read; a 404 is an empty one.
 */
export function classifyGamesporium(response: { status: number; location: string | null; body: string }): ResponseClass {
  if (/<title>\s*(?:Just a moment|Attention Required)|\bcf-chl-/i.test(response.body) || [403, 429, 503].includes(response.status)) return "blocked";
  if (response.status >= 300 && response.status < 400) return "blocked";
  // products.json and .js always exist: a 404 is a broken route, never an empty page (which
  // would clear the page's products and stop paging).
  if (response.status !== 200) return "broken";
  return /^\s*[[{]/.test(response.body) ? "ok" : "broken";
}

/**
 * Live canary (pipeline §3a): products page 1, then the `.js` read of its first discounted
 * products (or first products), whose German variant must price the same (two official
 * renderings of one price). Fails on a thin page, any rejected entry, or a disagreement.
 */
export async function gamesporiumCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const de = GAMESPORIUM_REGIONS[0];
  const failures: string[] = [];
  const page = parseGamesporiumPage(await read(gamesporiumPageEntry(de)), de, gamesporiumPageEntry(de));
  const priced = page.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced products on page 1`);
  if (page.rejected.length > 0) failures.push(`${page.rejected.length} rejected: ${page.rejected[0].reason}`);
  const samples = [...new Set([...priced.filter((offer) => offer.finalMinor < offer.initialMinor), ...priced])].slice(0, CANARY_PRODUCTS);
  let storeCalls = 1;
  for (const sample of samples) {
    let body: string;
    try {
      body = await read(gamesporiumProductEntry(de, sample.productId));
    } catch (error) {
      if (error instanceof MissingRelayBody || (error instanceof FetchFailure && error.blocked)) throw error;
      failures.push(`${sample.productId} product: ${String(error)}`);
      continue;
    } finally {
      storeCalls += 1;
    }
    const own = parseGamesporiumProduct(body, sample.productId, de);
    if (typeof own === "string") failures.push(`${sample.productId} product: ${own}`);
    else if (own.initialMinor !== sample.initialMinor || own.finalMinor !== sample.finalMinor) {
      failures.push(`${sample.productId}: listing ${sample.finalMinor}/${sample.initialMinor}, product ${own.finalMinor}/${own.initialMinor}`);
    }
  }
  return { failures, storeCalls, productsChecked: page.offers.length + page.rejected.length };
}

/**
 * Gamesporium (IDLGAMES OÜ, Estonia; publisher-direct keys, authorised by r/GameDeals): Shopify's
 * public storefront JSON, `/products.json`, which carries every country's variant price. Cloudflare
 * challenges our server, so it is read on the home line through page-read (caller
 * game-data-api:PRICE-GAMESPORIUM). A sweep is ~15 pages of 250 products; every 12 h ≈ 30 home-line
 * reads a day, plus the canary's 3 every 6 h.
 */
export const gamesporiumAdapter: ListingAdapter = {
  store: "gamesporium",
  mode: "listing",
  route: "store_api",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: GAMESPORIUM_REGIONS,
  productIdPattern: GAMESPORIUM_PRODUCT_ID,
  productUrl: (productId) => gamesporiumProductUrl(productId),
  classify: classifyGamesporium,
  listingPlan: (region) => [gamesporiumPageEntry(region)],
  parseListing: parseGamesporiumPage,
  sweepEveryMs: 12 * HOUR_MS,
  canary: gamesporiumCanary,
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined) return { productId };
    return { productId, title: meta.title, edition: meta.edition };
  },
};
