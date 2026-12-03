import type { KnownProduct, PlanEntry, Region } from "../../prices/types";

export const MUVE_ORIGIN = "https://muve.games";
/** The storefront's own catalog API (`API_BASE_URL` in its runtime config). */
const API = "https://volkanos.muve.pl/api/matrix/v1/muve";
/** The API's own page cap. */
export const MUVE_PAGE_SIZE = 100;
/** The store's "PC Games" category; its other trees are gift cards, top-ups and software. */
const PC_GAMES = "pc-games-3";

/**
 * Muve sells in the EU only: one EUR price list for the euro countries (DE and FR matched on
 * 2026-12-03) and PLN for Poland (muve.pl's home market). It answers the UK with no prices.
 */
export const MUVE_REGIONS: readonly Region[] = [
  { code: "de", currency: "EUR" },
  { code: "pl", currency: "PLN" },
];

/** Product ids are the store's numeric skus. */
export const MUVE_PRODUCT_ID = /^[0-9]{1,12}$/;

/** The product page lives at its url key (`escape-dead-island-3306a7`); without one, a search. */
export function muveProductUrl(productId: string, region: string, slug?: string | null): string {
  const lang = MUVE_REGIONS.some((candidate) => candidate.code === region) ? region : "de";
  return slug ? `${MUVE_ORIGIN}/${lang}/p/${slug}` : `${MUVE_ORIGIN}/${lang}/search?q=${productId}`;
}

function regional(region: Region): Record<string, string> {
  return { language: "EN", currency: region.currency, country: region.code.toUpperCase() };
}

/** One page of the PC games in stock: names, skus, url keys. Page 1 plans the rest. */
export function muveListingEntry(region: Region, page = 1): PlanEntry {
  const params = new URLSearchParams({
    ...regional(region),
    page: String(page),
    limit: String(MUVE_PAGE_SIZE),
    on_stock: "1",
    category_url_key: PC_GAMES,
  });
  return { key: `muve:${region.code}:page:${page}`, url: `${API}/products/?${params.toString()}` };
}

/** Regular and special price with its end, per sku, for one listing page's products. */
export function muvePriceEntry(region: Region, page: number, known: Record<string, KnownProduct>): PlanEntry {
  const params = new URLSearchParams(regional(region));
  for (const sku of Object.keys(known)) params.append("sku[]", sku);
  return { key: `muve:${region.code}:prices:${page}`, url: `${API}/prices/?${params.toString()}`, known };
}

export function muveEntryKind(key: string): { region: string; kind: "page" | "prices"; page: number } {
  const match = /^muve:([a-z]{2}):(page|prices):(\d+)$/.exec(key);
  if (match === null) throw new Error(`not a muve entry: ${key}`);
  return { region: match[1], kind: match[2] as "page" | "prices", page: Number(match[3]) };
}
