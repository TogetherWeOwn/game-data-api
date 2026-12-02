import type { PlanEntry, Region } from "../../prices/types";

/**
 * Fetch plan for the Microsoft Store / Xbox (PRICE-XBOX). Both sources are the store's own public
 * JSON, read by the Worker (measured from our server 2026-12-02: no block on bursts of 30).
 *
 * - emerald.xboxservices.com `xboxcomfd/browse` is the listing behind xbox.com's browse pages:
 *   POST, 25 products a page, public price, MSRP, sale end and Game Pass ids inline. The full
 *   catalog (~18k games per market, Title Asc) is the daily sweep; the sale listing (`Price=OnSale`)
 *   and the Game Pass Ultimate listing are the HOT sweep. Locales ja-JP and pt-BR return 400, but
 *   en-JP and en-BR serve JPY and BRL; en-JP ignores the sale filter, so JP has no HOT sale sweep.
 *   Asking for a page past the total wraps to page 0, so pages are only planned below the total.
 * - displaycatalog.mp.microsoft.com `products?bigIds=` (GET, up to 100 ids) is a second official
 *   source, used by the canary to cross-check a HOT product's listed price.
 * - The old reco-public deals list is retired by Microsoft (DNS points to `ust-deprecated`).
 */

export interface XboxMarket extends Region {
  /** displaycatalog `market` (upper-case country). */
  market: string;
  /** emerald `locale` and displaycatalog `languages`. */
  locale: string;
  /** Whether emerald honours the sale filter in this locale. */
  saleFilter: boolean;
  /** xbox.com's own locale for product pages. */
  siteLocale: string;
}

export const XBOX_MARKETS: readonly XboxMarket[] = [
  { code: "us", currency: "USD", market: "US", locale: "en-US", saleFilter: true, siteLocale: "en-US" },
  { code: "gb", currency: "GBP", market: "GB", locale: "en-GB", saleFilter: true, siteLocale: "en-GB" },
  { code: "de", currency: "EUR", market: "DE", locale: "de-DE", saleFilter: true, siteLocale: "de-DE" },
  { code: "jp", currency: "JPY", market: "JP", locale: "en-JP", saleFilter: false, siteLocale: "ja-JP" },
  { code: "br", currency: "BRL", market: "BR", locale: "en-BR", saleFilter: true, siteLocale: "pt-BR" },
  { code: "ca", currency: "CAD", market: "CA", locale: "en-CA", saleFilter: true, siteLocale: "en-CA" },
];

export function xboxMarket(region: Pick<Region, "code">): XboxMarket {
  const market = XBOX_MARKETS.find((candidate) => candidate.code === region.code);
  if (market === undefined) {
    throw new RangeError(`no Xbox market for region ${region.code}`);
  }
  return market;
}

export const PRODUCT_ID = /^[0-9A-Z]{12}$/;
export const EMERALD_PAGE_SIZE = 25;
export const DISPLAYCATALOG_MAX_BATCH = 100;

/** Game Pass and partner subscriptions by emerald product id (filter choices, 2026-12-02). */
export const XBOX_PASSES: Readonly<Record<string, string>> = {
  CFQ7TTC0KHS0: "GAME_PASS_ULTIMATE",
  CFQ7TTC0P85B: "GAME_PASS_PREMIUM",
  CFQ7TTC0K5DJ: "GAME_PASS_ESSENTIAL",
  CFQ7TTC0K6L8: "GAME_PASS_CONSOLE",
  CFQ7TTC0KGQ8: "GAME_PASS_PC",
  CFQ7TTC0K5DH: "EA_PLAY",
  CFQ7TTC0QH5H: "UBISOFT_PLUS",
};

/** Ultimate includes every other Game Pass tier's catalog, so one listing covers them all. */
const ULTIMATE = "CFQ7TTC0KHS0";

export type XboxListing = "all" | "sale" | "gamepass";
const LISTINGS: readonly XboxListing[] = ["all", "sale", "gamepass"];

function listingFilters(listing: XboxListing): Record<string, unknown> {
  // A fixed sort keeps page boundaries stable while a sweep walks the pages.
  const filters: Record<string, unknown> = { orderby: { id: "orderby", choices: [{ id: "Title Asc" }] } };
  if (listing === "sale") {
    filters.Price = { id: "Price", choices: [{ id: "OnSale" }] };
  } else if (listing === "gamepass") {
    filters.IncludedInSubscription = { id: "IncludedInSubscription", choices: [{ id: ULTIMATE }] };
  }
  return filters;
}

function base64Json(value: unknown): string {
  return btoa(JSON.stringify(value));
}

export function emeraldPageCount(total: number): number {
  return Math.ceil(total / EMERALD_PAGE_SIZE);
}

/**
 * One emerald browse page. Page 0 has no continuation; later pages carry one built from the total
 * page 0 reported. Emerald requires all three continuation fields.
 */
export function emeraldBrowseEntry(listing: XboxListing, market: XboxMarket, page: number, total?: number): PlanEntry {
  if (listing === "sale" && !market.saleFilter) {
    throw new RangeError(`emerald ignores the sale filter in ${market.locale}`);
  }
  const body: Record<string, unknown> = {
    Filters: base64Json(listingFilters(listing)),
    ReturnFilters: false,
    ChannelKeyToBeUsedInResponse: "BROWSE",
    ChannelId: "",
  };
  if (page > 0) {
    if (total === undefined || page >= emeraldPageCount(total)) {
      throw new RangeError(`page ${page} is past the listing's end`);
    }
    body.EncodedCT = base64Json({ HasMore: true, SkipCount: page * EMERALD_PAGE_SIZE, TotalCount: total });
  }
  return {
    key: `xbox:${listing}:${market.code}:p${page}`,
    url: `https://emerald.xboxservices.com/xboxcomfd/browse?locale=${market.locale}`,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", "x-ms-api-version": "1.1", "ms-cv": "gda.0" },
      body: JSON.stringify(body),
    },
  };
}

/** The listing and page an entry this module built asks for, or null for anything else. */
export function emeraldEntryPage(entry: PlanEntry): { listing: XboxListing; page: number } | null {
  const match = /^xbox:(all|sale|gamepass):[a-z]{2}:p(\d+)$/.exec(entry.key);
  if (match === null || !LISTINGS.includes(match[1] as XboxListing)) {
    return null;
  }
  return { listing: match[1] as XboxListing, page: Number(match[2]) };
}

/** Every page after page 0, once page 0 has reported the listing's total. */
export function emeraldFollowPages(listing: XboxListing, market: XboxMarket, total: number): PlanEntry[] {
  const pages: PlanEntry[] = [];
  for (let page = 1; page < emeraldPageCount(total); page++) {
    pages.push(emeraldBrowseEntry(listing, market, page, total));
  }
  return pages;
}

export function displayCatalogUrl(productIds: readonly string[], market: XboxMarket): string {
  if (productIds.length === 0 || productIds.length > DISPLAYCATALOG_MAX_BATCH) {
    throw new RangeError(`displaycatalog batch must hold 1-${DISPLAYCATALOG_MAX_BATCH} ids`);
  }
  const bad = productIds.find((id) => !PRODUCT_ID.test(id));
  if (bad !== undefined) {
    throw new RangeError(`not an Xbox product id: ${bad}`);
  }
  const params = new URLSearchParams({
    bigIds: productIds.join(","),
    market: market.market,
    languages: market.locale,
    fieldsTemplate: "browse",
  });
  return `https://displaycatalog.mp.microsoft.com/v7.0/products?${params}`;
}

/** Requests for one full sweep of one market: every catalog page. */
export function fullSweepRequestCount(catalogTotal: number): number {
  return Math.max(1, emeraldPageCount(catalogTotal));
}

/** Requests for one HOT sweep of one market: the sale listing (where honoured) and Game Pass. */
export function hotSweepRequestCount(market: XboxMarket, totals: { sale: number; gamepass: number }): number {
  const sale = market.saleFilter ? Math.max(1, emeraldPageCount(totals.sale)) : 0;
  return sale + Math.max(1, emeraldPageCount(totals.gamepass));
}
