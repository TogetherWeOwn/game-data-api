import type { PlanEntry, Region } from "../../prices/types";

export const DISCOVER_ORIGIN = "https://www.discover.games";
const API = "https://player-api.whalepass.gg";
export const DISCOVER_PAGE_SIZE = 100;
export const DISCOVER_MAX_PAGES = 50;

export const DISCOVER_REGIONS: readonly Region[] = [{ code: "de", currency: "EUR" }];

export const DISCOVER_PRODUCT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const DISCOVER_PRODUCT_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function discoverProductUrl(productId: string): string {
  return `${DISCOVER_ORIGIN}/games/${productId}/`;
}

/** The storefront asks with the shopper's country and currency in these headers. */
function regionHeaders(region: Region): Record<string, string> {
  return { "X-User-Region": region.code.toUpperCase(), "X-User-Currency": region.currency };
}

export function discoverListingEntry(region: Region, page = 0): PlanEntry {
  const params = new URLSearchParams({
    page: String(page),
    size: String(DISCOVER_PAGE_SIZE),
    region: region.code.toUpperCase(),
  });
  return {
    key: `discover:${region.code}:page:${page}`,
    url: `${API}/game-prospects/sellable-top-games?${params.toString()}`,
    init: { headers: regionHeaders(region) },
  };
}

export const DISCOVER_DETAIL_PREFIX = "discover:de:product:";

export function discoverProductEntry(
  region: Region,
  productId: string,
  productUuid: string | undefined,
): PlanEntry {
  if (productUuid === undefined)
    throw new Error("Discover detail planned without a listing product UUID");
  return {
    key: `discover:${region.code}:product:${productId}`,
    url: `${API}/game-prospects/${productId}`,
    init: { headers: regionHeaders(region) },
    productUuid: productUuid.toLowerCase(),
  };
}

export function discoverProductOf(entry: PlanEntry, region: Region): string {
  const prefix = `discover:${region.code}:product:`;
  return entry.key.startsWith(prefix) ? entry.key.slice(prefix.length) : "";
}

export function discoverPageOf(key: string): { region: string; page: number } {
  const match = /^discover:([a-z]{2}):page:(\d+)$/.exec(key);
  if (match === null) throw new Error(`not a discover listing entry: ${key}`);
  return { region: match[1], page: Number(match[2]) };
}
