import type { PlanEntry, Region } from "../../prices/types";

export const GAMESPORIUM_ORIGIN = "https://gamesporium.com";
/** Shopify's own cap for `/products.json`. */
export const GAMESPORIUM_PAGE_SIZE = 250;
/** ~3,700 products on 2026-12-03 is 15 pages; this stops a runaway page chain. */
export const GAMESPORIUM_MAX_PAGES = 60;

/**
 * The shop prices every product per country as a variant (option "Country"), all in its own
 * currency, EUR. Germany's variant is the EUR price German shoppers pay; other countries' EUR
 * amounts are converted at checkout, so they are not read.
 */
export const GAMESPORIUM_REGIONS: readonly Region[] = [{ code: "de", currency: "EUR" }];

/**
 * Product ids are the shop's product handles (`edge-of-memories-deluxe-edition`), which keep
 * trademark signs (`darkest-dungeon®-the-crimson-court`): any one URL path segment.
 */
export const GAMESPORIUM_PRODUCT_ID = /^[^\s/?#%]{1,255}$/u;

export function gamesporiumProductUrl(productId: string): string {
  return `${GAMESPORIUM_ORIGIN}/products/${encodeURIComponent(productId)}`;
}

/** One page of the whole shop, Shopify's public storefront JSON. */
export function gamesporiumPageEntry(region: Region, page = 1): PlanEntry {
  return { key: `gamesporium:${region.code}:page:${page}`, url: `${GAMESPORIUM_ORIGIN}/products.json?limit=${GAMESPORIUM_PAGE_SIZE}&page=${page}` };
}

/** One product's storefront JSON (prices in cents): the canary's second rendering. */
export function gamesporiumProductEntry(region: Region, productId: string): PlanEntry {
  return { key: `gamesporium:${region.code}:product:${productId}`, url: `${GAMESPORIUM_ORIGIN}/products/${encodeURIComponent(productId)}.js` };
}

export function gamesporiumPageOf(key: string): { region: string; page: number } {
  const match = /^gamesporium:([a-z]{2}):page:(\d+)$/.exec(key);
  if (match === null) throw new Error(`not a gamesporium page entry: ${key}`);
  return { region: match[1], page: Number(match[2]) };
}
