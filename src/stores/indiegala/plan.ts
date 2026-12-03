import type { PlanEntry, Region } from "../../prices/types";

export const INDIEGALA_ORIGIN = "https://www.indiegala.com";

export interface IndieGalaRegion extends Region {
  /** The country the feed's region lists name for this region. */
  country: string;
}

/** The feed prices every product in USD, GBP and EUR; one region per currency. */
export const INDIEGALA_REGIONS: readonly IndieGalaRegion[] = [
  { code: "us", currency: "USD", country: "US" },
  { code: "gb", currency: "GBP", country: "GB" },
  { code: "de", currency: "EUR", country: "DE" },
];

/** The last path segment of a store link, seen live: `00001_ig`, `1085070`, `1222680_deluxe`, `1018010_US`. */
export const INDIEGALA_PRODUCT_ID = /^[0-9A-Za-z_]{1,48}$/;

export function indieGalaRegion(region: Region): IndieGalaRegion {
  const found = INDIEGALA_REGIONS.find((candidate) => candidate.code === region.code);
  if (found === undefined) throw new Error(`indiegala has no region ${region.code}`);
  return found;
}

/** One page (500 products) of the store's public games feed. */
export function indieGalaFeedEntry(region: Region, page: number): PlanEntry {
  return { key: `indiegala:${region.code}:page:${page}`, url: `${INDIEGALA_ORIGIN}/store_games_rss?page=${page}` };
}

/** `/store/product/<id>` redirects to the product's slug page, so a missing slug still links. */
export function indieGalaProductUrl(productId: string, _region: string, slug?: string | null): string {
  return slug ? `${INDIEGALA_ORIGIN}/store/game/${slug}/${productId}` : `${INDIEGALA_ORIGIN}/store/product/${productId}`;
}
