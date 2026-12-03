import type { PlanEntry, Region } from "../../prices/types";

export const DISCOVER_ORIGIN = "https://www.discover.games";
/** The storefront's own catalog API (Whalepass, the store's operator). */
const API = "https://player-api.whalepass.gg";
export const DISCOVER_PAGE_SIZE = 100;
/** ~9 pages on 2026-12-03; this stops a runaway count. */
export const DISCOVER_MAX_PAGES = 50;

/**
 * EUR only. The listing prices every card from the store's default region and converts other
 * currencies by exchange rate (US listing $15.19 where the US SKU charges $14.99, 2026-12-03);
 * in EUR it matched the German SKU on 12 of 12 products. Other currencies need a product read
 * each (its per-country SKUs), which this adapter does not do.
 */
export const DISCOVER_REGIONS: readonly Region[] = [{ code: "de", currency: "EUR" }];

/** Product ids are the store's own URL slugs (`mad-metal`). */
export const DISCOVER_PRODUCT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function discoverProductUrl(productId: string): string {
  return `${DISCOVER_ORIGIN}/games/${productId}/`;
}

/** The storefront asks with the shopper's country and currency in these headers. */
function regionHeaders(region: Region): Record<string, string> {
  return { "X-User-Region": region.code.toUpperCase(), "X-User-Currency": region.currency };
}

/** One page of everything the store sells in the region (`/shop`'s own request). */
export function discoverListingEntry(region: Region, page = 0): PlanEntry {
  const params = new URLSearchParams({ page: String(page), size: String(DISCOVER_PAGE_SIZE), region: region.code.toUpperCase() });
  return {
    key: `discover:${region.code}:page:${page}`,
    url: `${API}/game-prospects/sellable-top-games?${params.toString()}`,
    init: { headers: regionHeaders(region) },
  };
}

/** One product's page data, with a SKU and price per country: the canary's second rendering. */
export function discoverProductEntry(region: Region, productId: string): PlanEntry {
  return {
    key: `discover:${region.code}:product:${productId}`,
    url: `${API}/game-prospects/${productId}`,
    init: { headers: regionHeaders(region) },
  };
}

export function discoverPageOf(key: string): { region: string; page: number } {
  const match = /^discover:([a-z]{2}):page:(\d+)$/.exec(key);
  if (match === null) throw new Error(`not a discover listing entry: ${key}`);
  return { region: match[1], page: Number(match[2]) };
}
