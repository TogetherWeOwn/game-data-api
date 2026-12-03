import type { PlanEntry, Region } from "../../prices/types";

/**
 * Humble Store, read on the owner's home line through page-read (Camoufox, plain GETs only; our
 * server gets a Cloudflare 403). Measured 2026-12-03:
 * - The old store JSON (`/store/api/search`) is gone (404). Store search is now a Next.js server
 *   action (POST), which the collector cannot relay.
 * - The store front `/store` embeds exact prices (cents, list price, sale end) for its feeds,
 *   bestselling and deal products (~309 in the morning, 63 that evening): the HOT sweep.
 * - `/search?sortBy=…&page=N` renders 50 product cards a page, capped at 1,000 results per sort:
 *   the full sweep's discovery. Cards show no list price and can render without their discount
 *   badge, so each card's price is read from its product page.
 * - A product page `/store/<slug>` embeds the product's exact price.
 * Humble prices by the reader's country; the home line is in the US.
 */
export const HUMBLE_ORIGIN = "https://www.humblebundle.com";
export const HUMBLE_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

/** Humble's own product slugs; also the URL path under /store/. */
export const HUMBLE_PRODUCT_ID = /^[a-z0-9](?:[a-z0-9-]{0,198}[a-z0-9])?$/;

/** The two orders that between them reach the most of the catalogue within the 1,000-hit cap. */
export const HUMBLE_SORTS = ["bestselling", "newest"] as const;
export type HumbleSort = (typeof HUMBLE_SORTS)[number];

/** The search shows at most this many results per query ("only 1000 results are displayed"). */
export const SEARCH_RESULT_CAP = 1000;

export function humbleProductUrl(productId: string): string {
  return `${HUMBLE_ORIGIN}/store/${productId}`;
}

export function storeFrontEntry(region: Region): PlanEntry {
  return { key: `humble:${region.code}:hot:store`, url: `${HUMBLE_ORIGIN}/store` };
}

export function searchEntry(region: Region, sort: HumbleSort, page: number): PlanEntry {
  return {
    key: `humble:${region.code}:full:${sort}:${page}`,
    url: `${HUMBLE_ORIGIN}/search?sortBy=prd_products_sort_${sort}&page=${page}`,
  };
}

export function productEntry(region: Region, productId: string): PlanEntry {
  return { key: `humble:${region.code}:product:${productId}`, url: humbleProductUrl(productId) };
}

export type HumbleEntry =
  | { kind: "store"; region: string }
  | { kind: "search"; region: string; sort: HumbleSort; page: number }
  | { kind: "product"; region: string; productId: string };

export function entryKind(key: string): HumbleEntry {
  const [store, region, kind, a, b] = key.split(":");
  if (store === "humble" && region) {
    if (kind === "hot" && a === "store" && b === undefined) return { kind: "store", region };
    if (kind === "full" && (HUMBLE_SORTS as readonly string[]).includes(a) && /^[1-9]\d{0,2}$/.test(b ?? "")) {
      return { kind: "search", region, sort: a as HumbleSort, page: Number(b) };
    }
    if (kind === "product" && HUMBLE_PRODUCT_ID.test(a ?? "") && b === undefined) return { kind: "product", region, productId: a };
  }
  throw new Error(`not a humble listing key: ${key}`);
}
