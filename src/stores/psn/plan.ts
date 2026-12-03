// PlayStation Store fetch plan. Pure: builds FetchRequests, never fetches.
// Route: the store's own public GraphQL (web.np.playstation.com), read as
// persisted-query GETs. See test/fixtures/psn/README.md for the discovery log.

import type { FetchRequest } from "../types";

export const PSN_GRAPHQL = "https://web.np.playstation.com/api/graphql/v1/op";

/** Persisted-query hashes the store's web app uses. A retired hash answers
 * 400 `Query <hash> not whitelisted` (classified as `broken`), so each op
 * lists fallbacks, smallest payload first. */
export const PSN_HASHES = {
  // ~3.4 KB/product; returns `products` for product grids.
  categoryGridRetrieve: [
    "4ce7d410a4db2c8b635a48c1dcec375906ff63b19dadd87e073f8fd0c0481d35",
    // Current web build; adds media (~6 KB/product).
    "257713466fc3264850aa473409a29088e3a4115e6e69e9fb3e061c8dd5b9f5c6",
  ],
  // ~1.1 KB; numeric prices, currency, sale end, PS Plus CTAs.
  productRetrieveForCtasWithPrice: [
    "8532da7eda369efdad054ca8f885394a2d0c22d03c5259a422ae2bb3b98c5c99",
  ],
} as const;

export type PsnOp = keyof typeof PSN_HASHES;

/** Content id: `UP0002-CUSA08829_00-CODMWTHEGAME0001` (publisher, title id, 16-char label). */
export const PSN_PRODUCT_ID = /^[A-Z]{2}\d{4}-[A-Z]{4}\d{5}_\d{2}-[A-Z0-9]{16}$/;

/** Grid pages are capped by the store at offset+size <= 10,000. */
export const PSN_GRID_MAX_PAGE = 1000;
export const PSN_GRID_MAX_OFFSET = 10_000;

/** Category ids discovered live (2026-12-02, en-us). Product grids only:
 * concept grids (e.g. d0446d4b… "x_All_PS5_games" concept view) carry no
 * prices and are not used. */
export const PSN_CATEGORIES = {
  /** All deals: the HOT sweep. 5,254 items en-us. */
  allDeals: "3f772501-f6f8-49b7-abac-874a88ca4897",
  /** All PS5 games, product grid. 9,883 items en-us. */
  allPs5Games: "4cbf39e2-5749-4970-ba81-93a489e4570c",
  /** All PS4 games. Store reports 10,000 (capped): sweep both sort orders. */
  allPs4Games: "30e3fe35-8f2d-4496-95bc-844f56952e3c",
  /** Add-ons by game. 9,941 items en-us. */
  addOns: "51c9aa7a-c0c7-4b68-90b4-328ad11bf42e",
  freeToPlay: "4dfd67ab-4ed7-40b0-a937-a549aece13d0",
} as const;

export interface PsnRegion {
  /** Store locale for the `x-psn-store-locale-override` header. */
  locale: string;
  region: string;
  currency: string;
}

/** Supported regions. Locale picks the storefront and currency. */
export const PSN_REGIONS: Record<string, PsnRegion> = {
  US: { locale: "en-US", region: "US", currency: "USD" },
  GB: { locale: "en-GB", region: "GB", currency: "GBP" },
  DE: { locale: "de-DE", region: "DE", currency: "EUR" },
  FR: { locale: "fr-FR", region: "FR", currency: "EUR" },
  CA: { locale: "en-CA", region: "CA", currency: "CAD" },
  AU: { locale: "en-AU", region: "AU", currency: "AUD" },
  BR: { locale: "pt-BR", region: "BR", currency: "BRL" },
  JP: { locale: "ja-JP", region: "JP", currency: "JPY" },
  KR: { locale: "ko-KR", region: "KR", currency: "KRW" },
};

export function psnRegion(region: string): PsnRegion {
  const r = PSN_REGIONS[region.toUpperCase()];
  if (!r) throw new Error(`unsupported PSN region ${region}`);
  return r;
}

function gqlUrl(op: PsnOp, variables: unknown, hashIndex = 0): string {
  const hash = PSN_HASHES[op][hashIndex];
  if (!hash) throw new Error(`no hash ${hashIndex} for ${op}`);
  const q = new URLSearchParams({
    operationName: op,
    variables: JSON.stringify(variables),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }),
  });
  return `${PSN_GRAPHQL}?${q.toString()}`;
}

/** `content-type` is required: without it the API answers 400 (CSRF guard). */
function headers(r: PsnRegion): Record<string, string> {
  return { "content-type": "application/json", "x-psn-store-locale-override": r.locale };
}

export interface GridSort {
  name: "productReleaseDate" | "productName" | "sales30" | "downloads30" | "webBasePrice";
  isAscending: boolean;
}

export function gridKey(region: string, categoryId: string, offset: number, sort?: GridSort): string {
  const s = sort ? `:${sort.name}:${sort.isAscending ? "asc" : "desc"}` : "";
  return `psn:grid:${region}:${categoryId}:${offset}${s}`;
}

/** One grid page request. */
export function gridRequest(
  region: string,
  categoryId: string,
  offset = 0,
  opts: { size?: number; sort?: GridSort; hashIndex?: number } = {},
): FetchRequest {
  const r = psnRegion(region);
  const size = Math.min(opts.size ?? PSN_GRID_MAX_PAGE, PSN_GRID_MAX_PAGE, PSN_GRID_MAX_OFFSET - offset);
  const variables = {
    id: categoryId,
    pageArgs: { size, offset },
    sortBy: opts.sort ?? null,
    filterBy: [],
    facetOptions: [],
  };
  return {
    url: gqlUrl("categoryGridRetrieve", variables, opts.hashIndex),
    headers: headers(r),
    expect: "json",
    key: gridKey(r.region, categoryId, offset, opts.sort),
  };
}

/** All pages of a category when the total is known (e.g. from the last run);
 * otherwise plan page 1 only and let parseGrid emit the rest via `next`. */
export function gridPlan(region: string, categoryId: string, totalCount?: number, sort?: GridSort): FetchRequest[] {
  if (totalCount === undefined) return [gridRequest(region, categoryId, 0, { sort })];
  const end = Math.min(totalCount, PSN_GRID_MAX_OFFSET);
  const out: FetchRequest[] = [];
  for (let offset = 0; offset < Math.max(end, 1); offset += PSN_GRID_MAX_PAGE) {
    out.push(gridRequest(region, categoryId, offset, { sort }));
  }
  return out;
}

export function productKey(region: string, productId: string): string {
  return `psn:product:${region}:${productId}`;
}

/** Product price reads, only for new products or ones whose grid entry
 * changed (pipeline §2.1). One request per product id. */
export function productRequests(region: string, productIds: string[]): FetchRequest[] {
  const r = psnRegion(region);
  return productIds.map((productId) => ({
    url: gqlUrl("productRetrieveForCtasWithPrice", { productId }),
    headers: headers(r),
    expect: "json" as const,
    key: productKey(r.region, productId),
  }));
}

/** Parse a request key back into its parts. */
export function parseKey(key: string):
  | { type: "grid"; region: string; categoryId: string; offset: number; sort?: GridSort }
  | { type: "product"; region: string; productId: string } {
  const parts = key.split(":");
  if (parts[0] !== "psn") throw new Error(`not a PSN key: ${key}`);
  if (parts[1] === "grid") {
    const sort = parts[5]
      ? { name: parts[5] as GridSort["name"], isAscending: parts[6] === "asc" }
      : undefined;
    return { type: "grid", region: parts[2], categoryId: parts[3], offset: Number(parts[4]), sort };
  }
  if (parts[1] === "product") return { type: "product", region: parts[2], productId: parts.slice(3).join(":") };
  throw new Error(`unknown PSN key: ${key}`);
}
