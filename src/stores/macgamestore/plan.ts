import type { PlanEntry, Region } from "../../prices/types";

export const MACGAMESTORE_ORIGIN = "https://www.macgamestore.com";

/** MacGameStore charges USD everywhere; other currencies on the site are display estimates. */
export const MACGAMESTORE_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

export const MACGAMESTORE_PRODUCT_ID = /^[1-9][0-9]{0,6}$/;
/** Products per category page. */
export const MACGAMESTORE_PAGE_SIZE = 50;
/**
 * Product page reads one category page may ask for per sweep. A home-line read took ~20 s
 * (2026-12-03): ~190 category pages and 2 product pages each (~570 reads) at the runner's 6 at once
 * fit inside a ticket's 30 minutes. Products left pending are read in later sweeps.
 */
export const MACGAMESTORE_DETAILS_PER_PAGE = 2;

/**
 * The genre categories (/genres/, 2026-12-03). Together they list 4,813 of the 5,451 products in
 * the product sitemap; the rest are in no genre.
 */
export const MACGAMESTORE_CATEGORIES: readonly { id: number; path: string }[] = [
  { id: 1, path: "Action" }, { id: 2, path: "Adventure" }, { id: 3, path: "Arcade" }, { id: 4, path: "Racing" },
  { id: 5, path: "Role-Playing" }, { id: 6, path: "Shooters" }, { id: 7, path: "Simulation" }, { id: 8, path: "Sports" },
  { id: 9, path: "Strategy" }, { id: 17, path: "Board-Card" }, { id: 18, path: "Utilities" }, { id: 19, path: "Puzzle" },
  { id: 20, path: "Kids" }, { id: 21, path: "Hidden-Object" }, { id: 22, path: "Time-Management" }, { id: 23, path: "Match-3" },
  { id: 24, path: "Indie" }, { id: 26, path: "Casual" },
];

export function macGameStorePageEntry(region: Region, categoryId: number, page: number): PlanEntry {
  const category = MACGAMESTORE_CATEGORIES.find((candidate) => candidate.id === categoryId);
  if (category === undefined) throw new Error(`not a macgamestore category: ${categoryId}`);
  return {
    key: `macgamestore:${region.code}:cat:${categoryId}:${page}`,
    url: `${MACGAMESTORE_ORIGIN}/category/${categoryId}/${category.path}/?page=${page}&orderby=title`,
  };
}

/** `macgamestore:<region>:cat:<id>:<page>` → category and page, or null. */
export function macGameStorePageOf(key: string): { categoryId: number; page: number } | null {
  const match = /^macgamestore:[a-z]{2}:cat:([0-9]{1,3}):([1-9][0-9]{0,3})$/.exec(key);
  return match === null ? null : { categoryId: Number(match[1]), page: Number(match[2]) };
}

export function macGameStoreListingPlan(region: Region): PlanEntry[] {
  return MACGAMESTORE_CATEGORIES.map((category) => macGameStorePageEntry(region, category.id, 1));
}

export const MACGAMESTORE_DETAIL_PREFIX = "macgamestore:us:product:";

/** The product page answers on its id alone; the slug after it is cosmetic. */
export function macGameStoreProductUrl(productId: string): string {
  return `${MACGAMESTORE_ORIGIN}/product/${productId}/`;
}

export function macGameStoreDetailEntry(productId: string, region: Region): PlanEntry {
  return { key: `macgamestore:${region.code}:product:${productId}`, url: macGameStoreProductUrl(productId) };
}
