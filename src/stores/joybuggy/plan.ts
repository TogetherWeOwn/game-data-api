import type { PlanEntry, Region } from "../../prices/types";

export const JOYBUGGY_ORIGIN = "https://joybuggy.com";

/** Products per page (`limit`); `skip` pages through the title-sorted catalog. */
export const JOYBUGGY_PAGE_SIZE = 200;
/** 4,408 products on 2026-12-03 (23 pages); past this the page chain is broken. */
export const JOYBUGGY_MAX_PAGES = 60;

/**
 * JoyBuggy (JoyBuggy ApS, Denmark) sells every product at one USD price, VAT included, whatever
 * the buyer's country; the storefront only converts it for display.
 */
export const JOYBUGGY_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

/** Product ids are MongoDB ObjectIds. */
export const JOYBUGGY_PRODUCT_ID = /^[0-9a-f]{24}$/;
export const JOYBUGGY_SLUG = /^[a-z0-9][a-z0-9.-]{0,199}$/;

/** One catalog page. Pages count from 1. */
export function joyBuggyPageEntry(region: Region, page: number): PlanEntry {
  return {
    key: `joybuggy:${region.code}:page:${page}`,
    url: `${JOYBUGGY_ORIGIN}/api/v1/product/products?skip=${(page - 1) * JOYBUGGY_PAGE_SIZE}&limit=${JOYBUGGY_PAGE_SIZE}`,
  };
}

/** `joybuggy:<region>:page:<n>` → n, or null for any other key. */
export function joyBuggyPageOf(key: string): number | null {
  const match = /^joybuggy:[a-z]{2}:page:([1-9][0-9]{0,3})$/.exec(key);
  return match === null ? null : Number(match[1]);
}

/** One product with its price on every platform: the canary's second view. */
export function joyBuggyDetailEntry(productId: string): PlanEntry {
  return { key: "joybuggy:canary:detail", url: `${JOYBUGGY_ORIGIN}/api/v1/product/id/${productId}` };
}

/** Product pages live at the site root under the product's slug. */
export function joyBuggyProductUrl(_productId: string, _region: string, slug?: string | null): string {
  return slug && JOYBUGGY_SLUG.test(slug) ? `${JOYBUGGY_ORIGIN}/${slug}` : `${JOYBUGGY_ORIGIN}/`;
}
