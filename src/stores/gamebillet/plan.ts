import type { PlanEntry, Region } from "../../prices/types";

export const GAMEBILLET_ORIGIN = "https://www.gamebillet.com";

/**
 * GameBillet answers our server only with a Cloudflare challenge and publishes no feed or search
 * JSON, so its public pages are read over the owner's home line, which the store prices in US
 * dollars (it shows the reader's activation region: "ACTIVATES IN US").
 */
export const GAMEBILLET_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

/** Products per listing page (fixed by the store; `pagesize` is ignored). */
export const GAMEBILLET_PAGE_SIZE = 20;
/** The full listing held 361 pages on 2026-12-03; past this the page count is broken. */
export const GAMEBILLET_MAX_PAGES = 1000;

export const GAMEBILLET_LISTINGS = {
  /** Every product. */
  full: `${GAMEBILLET_ORIGIN}/allproducts`,
  /** The store's discounted products. */
  hot: `${GAMEBILLET_ORIGIN}/hotdeals`,
} as const;

export type GamebilletSweep = keyof typeof GAMEBILLET_LISTINGS;

/**
 * The store's product page slug (nopCommerce SEO name), as its links write it: the only key its
 * product URLs take. Non-ASCII letters stay percent-encoded (`ninja-gaiden-%CF%83`).
 */
export const GAMEBILLET_PRODUCT_ID = /^(?:[a-z0-9]|%[0-9A-F]{2})(?:[a-z0-9-]|%[0-9A-F]{2}){0,199}$/;

/** One listing page sorted by name (orderby=5) so pages stay put while a sweep reads them. */
export function gamebilletPageEntry(region: Region, sweep: GamebilletSweep, page: number): PlanEntry {
  return { key: `gamebillet:${region.code}:${sweep}:p${page}`, url: `${GAMEBILLET_LISTINGS[sweep]}?orderby=5&pagenumber=${page}` };
}

/** Parses `gamebillet:<region>:<sweep>:p<page>`. */
export function gamebilletPageOf(key: string): { region: string; sweep: GamebilletSweep; page: number } {
  const match = /^gamebillet:([a-z]{2}):(full|hot):p([1-9][0-9]{0,3})$/.exec(key);
  if (match === null) throw new Error(`not a gamebillet listing key: ${key}`);
  return { region: match[1], sweep: match[2] as GamebilletSweep, page: Number(match[3]) };
}

export function gamebilletProductUrl(productId: string): string {
  return `${GAMEBILLET_ORIGIN}/${productId}`;
}

export function gamebilletDetailEntry(productId: string, region: Region): PlanEntry {
  return { key: `gamebillet:${region.code}:product:${productId}`, url: gamebilletProductUrl(productId) };
}
