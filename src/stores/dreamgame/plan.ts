import type { PlanEntry, Region } from "../../prices/types";

/**
 * There is no feed, API or priced sitemap, and Cloudflare blocks datacenter readers, so pages are
 * read on the home line.
 *
 * The currency follows the reader's country (a session switch the store's robots.txt disallows), so
 * only the home line's own region is read: the US, in USD.
 */
export const DREAMGAME_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

export const DREAMGAME_LISTINGS = {
  full: "https://www.dreamgame.com/en/games",
  hot: "https://www.dreamgame.com/en/dream-deals",
} as const;

export type SweepKind = keyof typeof DREAMGAME_LISTINGS;

/** The store's own 24-hex product id (GrandNode ObjectId); slugs carry numeric suffixes and change. */
export const DREAMGAME_PRODUCT_ID = /^[0-9a-f]{24}$/;

export function dreamgameProductUrl(slug?: string | null): string {
  return slug
    ? `https://www.dreamgame.com/en/${encodeURIComponent(slug)}`
    : "https://www.dreamgame.com/en/games";
}

export function pageEntry(region: Region, sweep: SweepKind, page: number): PlanEntry {
  return {
    key: `dreamgame:${region.code}:${sweep}:p${page}`,
    url: `${DREAMGAME_LISTINGS[sweep]}?orderby=5&pagenumber=${page}`,
  };
}

export function entryKind(key: string): { region: string; sweep: SweepKind; page: number } {
  const match = /^dreamgame:([a-z]{2}):(full|hot):p([1-9][0-9]{0,3})$/.exec(key);
  if (match === null) throw new Error(`not a dreamgame listing key: ${key}`);
  return { region: match[1], sweep: match[2] as SweepKind, page: Number(match[3]) };
}
