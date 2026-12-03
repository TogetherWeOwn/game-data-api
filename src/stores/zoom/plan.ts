import type { PlanEntry, Region } from "../../prices/types";

export const ZOOM_ORIGIN = "https://www.zoom-platform.com";

/**
 * The storefront's public product lists (its own `public.*` routes): the front page and every sale
 * event's page. Each item carries the product's current price, not the event's. Together they held
 * 432 of the store's ~950 products on 2026-12-03; the full search needs a signed-in session
 * (Laravel CSRF), so the rest are not read.
 */
export const ZOOM_LISTS = [
  "home",
  "sale",
  "sale_holiday2024",
  "sale_valentines2025",
  "sale_eleventh",
  "sale_holiday2025",
  "sale_easter2026",
  "sale_summer2026",
  "sale_twelfth",
] as const;

/** ZOOM sells worldwide in USD only. */
export const ZOOM_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

/** Product ids are the store's URL slugs. */
export const ZOOM_PRODUCT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function zoomProductUrl(productId: string): string {
  return `${ZOOM_ORIGIN}/product/${productId}`;
}

export function zoomListEntry(region: Region, list: string): PlanEntry {
  return { key: `zoom:${region.code}:list:${list}`, url: `${ZOOM_ORIGIN}/public/${list}` };
}

/** One product's own page data: the canary's second rendering. */
export function zoomProductEntry(region: Region, productId: string): PlanEntry {
  return { key: `zoom:${region.code}:product:${productId}`, url: `${ZOOM_ORIGIN}/public/product/${productId}` };
}
