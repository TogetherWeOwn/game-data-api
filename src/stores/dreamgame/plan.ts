import type { PlanEntry, Region } from "../../prices/types";

/**
 * DreamGame (DreamGame B.V., Apeldoorn NL) renders each catalog page from an inline
 * `this.Model = {…}` object: 24 products with their prices, and the listing's page count. There is
 * no feed, API or priced sitemap, and Cloudflare blocks datacenter readers, so pages are read on
 * the home line. A sweep reads page 1 and then every page it reports, sorted by name (orderby=5)
 * so pages stay stable while a sweep reads them.
 *
 * The currency follows the reader's country (a session switch the store's robots.txt disallows),
 * so only the home line's own region is read: the US, in USD.
 */
export const DREAMGAME_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

export const DREAMGAME_LISTINGS = {
  /** Every game (2,218 on 2026-12-03). */
  full: "https://www.dreamgame.com/en/games",
  /** The store's "Dream Deals": everything discounted (370). */
  hot: "https://www.dreamgame.com/en/dream-deals",
} as const;

export type SweepKind = keyof typeof DREAMGAME_LISTINGS;

/** The store's own 24-hex product id (GrandNode ObjectId); slugs carry numeric suffixes and change. */
export const DREAMGAME_PRODUCT_ID = /^[0-9a-f]{24}$/;

/** The store resolves a product's slug under the locale; the listing always carries it. */
export function dreamgameProductUrl(slug?: string | null): string {
  return slug ? `https://www.dreamgame.com/en/${encodeURIComponent(slug)}` : "https://www.dreamgame.com/en/games";
}

export function pageEntry(region: Region, sweep: SweepKind, page: number): PlanEntry {
  return { key: `dreamgame:${region.code}:${sweep}:p${page}`, url: `${DREAMGAME_LISTINGS[sweep]}?orderby=5&pagenumber=${page}` };
}

/** Parses `dreamgame:<region>:<sweep>:p<page>`. */
export function entryKind(key: string): { region: string; sweep: SweepKind; page: number } {
  const match = /^dreamgame:([a-z]{2}):(full|hot):p([1-9][0-9]{0,3})$/.exec(key);
  if (match === null) throw new Error(`not a dreamgame listing key: ${key}`);
  return { region: match[1], sweep: match[2] as SweepKind, page: Number(match[3]) };
}
