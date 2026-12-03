import type { KnownProduct, PlanEntry, Region } from "../../prices/types";

export const FORTUNA_ORIGIN = "https://fortunadigital.net";

/** The storefront's own Algolia app and search-only key (public, in every page's runtime config). */
const ALGOLIA_APP = "WVRL61CSMK";
const ALGOLIA_SEARCH_KEY = "906d4c1a19dd5423bac2cd152bcb6684";
const ALGOLIA_URL = `https://${ALGOLIA_APP}-dsn.algolia.net/1/indexes/products/query`;
/** Algolia's own page cap; the whole catalog (660 products on 2026-12-03) fits one page. */
export const FORTUNA_INDEX_PAGE = 1000;
/** Titles per price batch: the store answers at most ~190 of a larger batch, all of 100. */
export const FORTUNA_BATCH = 100;

/** The store prices per country in that country's currency (`/api/pricing/geo`); checked live 2026-12-03. */
export const FORTUNA_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "jp", currency: "JPY" },
  { code: "br", currency: "BRL" },
  { code: "ca", currency: "CAD" },
];

/** Product ids are the store's own URL slugs (`buy-pc-for-the-king`). */
export const FORTUNA_PRODUCT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function fortunaProductUrl(productId: string): string {
  return `${FORTUNA_ORIGIN}/games/${productId}`;
}

/** One page of the whole catalog: titles, slugs, kinds and stock. Prices here are EUR-only. */
export function fortunaIndexEntry(region: Region, page = 0): PlanEntry {
  const params = new URLSearchParams({
    query: "",
    hitsPerPage: String(FORTUNA_INDEX_PAGE),
    page: String(page),
    attributesToRetrieve: "title,slug,product_category,in_stock,is_active",
    attributesToHighlight: "",
  });
  return {
    key: `fortuna:${region.code}:index:${page}`,
    url: ALGOLIA_URL,
    init: {
      method: "POST",
      headers: { "x-algolia-application-id": ALGOLIA_APP, "x-algolia-api-key": ALGOLIA_SEARCH_KEY, "content-type": "application/json" },
      body: JSON.stringify({ params: params.toString() }),
    },
  };
}

/**
 * The storefront's own price batch for its cards: by title, in one country and its currency.
 * `known` maps each title to its product.
 */
export function fortunaPriceEntry(region: Region, page: number, chunk: number, known: Record<string, KnownProduct>): PlanEntry {
  return {
    key: `fortuna:${region.code}:prices:${page}:${chunk}`,
    url: `${FORTUNA_ORIGIN}/api/pricing/batch`,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ titles: Object.keys(known), country: region.code.toUpperCase(), currency: region.currency }),
    },
    known,
  };
}

/** One product's price, the way its own page asks for it: the canary's second rendering. */
export function fortunaProductPriceEntry(region: Region, productId: string): PlanEntry {
  const params = new URLSearchParams({ slug: productId, country: region.code.toUpperCase(), currency: region.currency });
  return { key: `fortuna:${region.code}:product:${productId}`, url: `${FORTUNA_ORIGIN}/api/pricing/product-price?${params.toString()}` };
}

export function fortunaEntryKind(key: string): { region: string; kind: "index" | "prices" | "product" } {
  const match = /^fortuna:([a-z]{2}):(index|prices|product):/.exec(key);
  if (match === null) throw new Error(`not a fortuna entry: ${key}`);
  return { region: match[1], kind: match[2] as "index" | "prices" | "product" };
}
