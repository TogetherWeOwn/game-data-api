import type { PlanEntry, Region } from "../../prices/types";

export const WINGAMESTORE_ORIGIN = "https://www.wingamestore.com";

/**
 * WinGameStore (the Windows sister of MacGameStore) sells in US dollars only, whatever the
 * reader's country; its robots.txt allows every path the adapter reads.
 */
export const WINGAMESTORE_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

/** Products per listing page: the listing's own largest page-size choice (`newmaxitems`). */
export const WINGAMESTORE_PAGE_SIZE = 100;
/** The full listing held 8,624 products (87 pages) on 2026-12-03; past this the count is broken. */
export const WINGAMESTORE_MAX_PAGES = 300;

export const WINGAMESTORE_LISTINGS = {
  /** Every product, by name. */
  full: `${WINGAMESTORE_ORIGIN}/listing/all/`,
  /** Everything on sale now (3,393 on 2026-12-03), by name. */
  hot: `${WINGAMESTORE_ORIGIN}/listing/Specials/`,
} as const;

export type WingamestoreSweep = keyof typeof WINGAMESTORE_LISTINGS;

/** The store's numeric product id (`/product/<id>/<slug>/`). */
export const WINGAMESTORE_PRODUCT_ID = /^[1-9][0-9]{0,8}$/;

export function wingamestorePageEntry(region: Region, sweep: WingamestoreSweep, page: number): PlanEntry {
  return {
    key: `wingamestore:${region.code}:${sweep}:p${page}`,
    url: `${WINGAMESTORE_LISTINGS[sweep]}?newmaxitems=${WINGAMESTORE_PAGE_SIZE}&page=${page}`,
  };
}

/** Parses `wingamestore:<region>:<sweep>:p<page>`. */
export function wingamestorePageOf(key: string): { region: string; sweep: WingamestoreSweep; page: number } {
  const match = /^wingamestore:([a-z]{2}):(full|hot):p([1-9][0-9]{0,3})$/.exec(key);
  if (match === null) throw new Error(`not a wingamestore listing key: ${key}`);
  return { region: match[1], sweep: match[2] as WingamestoreSweep, page: Number(match[3]) };
}

/** The product page; the store answers `/product/<id>/` without the slug as well. */
export function wingamestoreProductUrl(productId: string, _region?: string, slug?: string | null): string {
  return slug ? `${WINGAMESTORE_ORIGIN}/product/${productId}/${encodeURIComponent(slug)}/` : `${WINGAMESTORE_ORIGIN}/product/${productId}/`;
}

export function wingamestoreDetailEntry(productId: string, region: Region): PlanEntry {
  return { key: `wingamestore:${region.code}:product:${productId}`, url: wingamestoreProductUrl(productId) };
}
