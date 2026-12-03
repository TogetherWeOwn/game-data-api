import type { PlanEntry, Region } from "../../prices/types";

/** The storefront's own catalog API (the Next.js store reads it from the browser). */
export const PLANETPLAY_API = "https://prod-ecs-api.planetplay.com";
export const PLANETPLAY_ORIGIN = "https://planetplay.com";

/** Products per page. The API serves up to 1,000; 200 keeps one write batch near other stores'. */
export const PLANETPLAY_PAGE_SIZE = 200;
/** The US catalog held 5,638 sellable products on 2026-12-03 (29 pages); past this the chain is broken. */
export const PLANETPLAY_MAX_PAGES = 60;

/**
 * Prices follow the `country` parameter, not the caller's IP. Checked live 2026-12-03: US USD,
 * GB GBP, DE EUR, JP JPY, CA CAD; Brazil is priced in USD.
 */
export const PLANETPLAY_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "jp", currency: "JPY" },
  { code: "br", currency: "USD" },
  { code: "ca", currency: "CAD" },
];

/** Asset ids are MongoDB ObjectIds. */
export const PLANETPLAY_PRODUCT_ID = /^[0-9a-f]{24}$/;

/**
 * One page of the sellable catalog, sorted by title so pages stay put between reads (the default
 * order changes from one request to the next). Pages count from 1.
 */
export function planetPlayPageEntry(region: Region, page: number): PlanEntry {
  const query = new URLSearchParams({
    page: String(page),
    size: String(PLANETPLAY_PAGE_SIZE),
    country: region.code,
    hideNonSellable: "true",
    sortBy: "title",
    sortOrder: "asc",
  });
  return { key: `planetplay:${region.code}:page:${page}`, url: `${PLANETPLAY_API}/assets/search?${query}` };
}

/** `planetplay:<region>:page:<n>` → n, or null for any other key. */
export function planetPlayPageOf(key: string): number | null {
  const match = /^planetplay:[a-z]{2}:page:([1-9][0-9]{0,3})$/.exec(key);
  return match === null ? null : Number(match[1]);
}

/** The store routes any asset under /store/games/<id>/; the country path picks the price shown. */
export function planetPlayProductUrl(productId: string, region: string): string {
  return `${PLANETPLAY_ORIGIN}/${region}/store/games/${productId}/`;
}
