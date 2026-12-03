import type { PlanEntry, Region } from "../../prices/types";

export const GAMERSGATE_ORIGIN = "https://www.gamersgate.com";

/**
 * GamersGate prices by the reader's IP country, with no currency switch (our server reads EUR), so
 * the catalog JSON is read over the owner's home line, which is priced in US dollars.
 */
export const GAMERSGATE_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

/** Products per page: the storefront's largest page-size choice. */
export const GAMERSGATE_PAGE_SIZE = 90;
/** The US catalog held 119 pages of 90 on 2026-12-03; past this the page count is broken. */
export const GAMERSGATE_MAX_PAGES = 400;

/** The storefront's own catalog JSON; robots.txt allows both (`*\/api/games/`, `*\/api/offers/`). */
export const GAMERSGATE_LISTINGS = {
  /** Every game and add-on. */
  full: `${GAMERSGATE_ORIGIN}/api/games/`,
  /** Everything discounted now (23 pages on 2026-12-03). */
  hot: `${GAMERSGATE_ORIGIN}/api/offers/`,
} as const;

export type GamersgateSweep = keyof typeof GAMERSGATE_LISTINGS;

/** The store's numeric product id. */
export const GAMERSGATE_PRODUCT_ID = /^[1-9][0-9]{0,11}$/;

/** One page, sorted by name so pages stay put while a sweep reads them. Pages count from 1. */
export function gamersgatePageEntry(region: Region, sweep: GamersgateSweep, page: number): PlanEntry {
  return {
    key: `gamersgate:${region.code}:${sweep}:p${page}`,
    url: `${GAMERSGATE_LISTINGS[sweep]}?page=${page}&per_page=${GAMERSGATE_PAGE_SIZE}&sort=alphabetically`,
  };
}

/** Parses `gamersgate:<region>:<sweep>:p<page>`. */
export function gamersgatePageOf(key: string): { region: string; sweep: GamersgateSweep; page: number } {
  const match = /^gamersgate:([a-z]{2}):(full|hot):p([1-9][0-9]{0,3})$/.exec(key);
  if (match === null) throw new Error(`not a gamersgate listing key: ${key}`);
  return { region: match[1], sweep: match[2] as GamersgateSweep, page: Number(match[3]) };
}

/** Product pages live under the slug the listing reports (`link`). */
export function gamersgateProductUrl(_productId: string, _region?: string, slug?: string | null): string {
  return slug ? `${GAMERSGATE_ORIGIN}/product/${encodeURIComponent(slug)}/` : `${GAMERSGATE_ORIGIN}/games/`;
}
