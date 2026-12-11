import type { PlanEntry, Region } from "../../prices/types";

export const JOYBUGGY_ORIGIN = "https://joybuggy.com";

/** Products per page (`limit`); `skip` pages through the title-sorted catalog. */
export const JOYBUGGY_PAGE_SIZE = 200;
export const JOYBUGGY_MAX_PAGES = 60;

/**
 * JoyBuggy (JoyBuggy ApS, Denmark) sells every product at one USD price, VAT included, whatever
 * the buyer's country; the storefront only converts it for display.
 */
export const JOYBUGGY_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

export const JOYBUGGY_PRODUCT_ID = /^[0-9a-f]{24}$/;
export const JOYBUGGY_SLUG = /^[a-z0-9][a-z0-9.-]{0,199}$/;

export function joyBuggyPageEntry(region: Region, page: number): PlanEntry {
  return {
    key: `joybuggy:${region.code}:page:${page}`,
    url: `${JOYBUGGY_ORIGIN}/api/v1/product/products?skip=${(page - 1) * JOYBUGGY_PAGE_SIZE}&limit=${JOYBUGGY_PAGE_SIZE}`,
  };
}

export function joyBuggyPageOf(key: string): number | null {
  const match = /^joybuggy:[a-z]{2}:page:([1-9][0-9]{0,3})$/.exec(key);
  return match === null ? null : Number(match[1]);
}

export function joyBuggyDetailEntry(productId: string): PlanEntry {
  return {
    key: "joybuggy:canary:detail",
    url: `${JOYBUGGY_ORIGIN}/api/v1/product/id/${productId}`,
  };
}

export function joyBuggyProductUrl(
  _productId: string,
  _region: string,
  slug?: string | null,
): string {
  return slug && JOYBUGGY_SLUG.test(slug) ? `${JOYBUGGY_ORIGIN}/${slug}` : `${JOYBUGGY_ORIGIN}/`;
}
