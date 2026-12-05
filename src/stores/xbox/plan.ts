import type { PlanEntry, Region } from "../../prices/types";

/**
 * Fetch plan for the Microsoft Store / Xbox (PRICE-XBOX). Both sources are the store's own public
 * JSON, read by the Worker (measured from our server 2026-12-02: no block on bursts of 30).
 *
 * - emerald.xboxservices.com `xboxcomfd/browse` is the listing behind xbox.com's browse pages:
 *   POST, 25 products a page, public price, MSRP, sale end and Game Pass ids inline. The sale
 *   listing (`Price=OnSale`) and the Game Pass Ultimate listing are the HOT sweep; the full browse
 *   listing is not used, because its paging skips products (see seed.ts). Locales ja-JP and pt-BR return 400, but
 *   en-JP and en-BR serve JPY and BRL; en-JP ignores the sale filter, so JP has no HOT sale sweep.
 *   Pages are chained through the continuation each response returns. Emerald's skip counts items
 *   it hides as well as the 25 it returns (page 0 of en-JP returns SkipCount 29), so pages cannot
 *   be planned up front: a built `page * 25` token gave 111 repeats in 5,000 products, chained none.
 *   A skip past the total wraps to page 0, so a continuation is followed only while its skip grows
 *   and stays below the total, which also bounds the chain.
 * - displaycatalog.mp.microsoft.com `products?bigIds=` (GET, 100 ids per request, ~1.2 MB with
 *   the browse template) prices every product in the sitemap list in every market.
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

export type XboxListing = "sale" | "gamepass";
const LISTINGS: readonly XboxListing[] = ["sale", "gamepass"];

function listingFilters(listing: XboxListing): Record<string, unknown> {
  // A fixed sort keeps page boundaries stable while a sweep walks the pages.
  const filters: Record<string, unknown> = { orderby: { id: "orderby", choices: [{ id: "Title Asc" }] } };
  if (listing === "sale") {
    filters.Price = { id: "Price", choices: [{ id: "OnSale" }] };
  } else {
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

/** A continuation emerald returned, and the page it leads to. */
export interface EmeraldContinuation {
  page: number;
  token: string;
}

/** One emerald browse page: page 0 without a continuation, later pages with the one page N-1 returned. */
export function emeraldBrowseEntry(listing: XboxListing, market: XboxMarket, continuation?: EmeraldContinuation): PlanEntry {
  if (listing === "sale" && !market.saleFilter) {
    throw new RangeError(`emerald ignores the sale filter in ${market.locale}`);
  }
  return browseEntry(listingFilters(listing), listing, market, continuation);
}

export const XBOX_SUBSCRIPTION_SKU = { pc: "CFQ7TTC0KGQ8", ultimate: ULTIMATE } as const;
export const XBOX_SUBSCRIPTION_ORDERS = ["ReleaseDate desc", "MostPopular desc", "Title Asc"] as const;

export function emeraldSubscriptionProductEntry(productId: string, market: XboxMarket): PlanEntry {
  return {
    key: `xbox:subscription-product:${market.code}:${productId}`,
    url: `https://emerald.xboxservices.com/xboxcomfd/products/${productId}?locale=${market.locale}`,
    init: { headers: { "x-ms-api-version": "1.0", "ms-cv": "gda.0" } },
  };
}

export function emeraldSubscriptionEntry(
  plan: keyof typeof XBOX_SUBSCRIPTION_SKU, platform: string, market: XboxMarket, continuation: EmeraldContinuation | undefined,
  order: (typeof XBOX_SUBSCRIPTION_ORDERS)[number],
): PlanEntry {
  const filters = listingFilters("gamepass");
  filters.orderby = { id: "orderby", choices: [{ id: order }] };
  filters.IncludedInSubscription = { id: "IncludedInSubscription", choices: [{ id: XBOX_SUBSCRIPTION_SKU[plan] }] };
  filters.PlayWith = { id: "PlayWith", choices: [{ id: platform }] };
  return browseEntry(filters, `subscription-${plan}-${platform}`, market, continuation);
}

function browseEntry(filters: Record<string, unknown>, listing: string, market: XboxMarket, continuation?: EmeraldContinuation): PlanEntry {
  const body: Record<string, unknown> = {
    Filters: base64Json(filters),
    ReturnFilters: false,
    ChannelKeyToBeUsedInResponse: "BROWSE",
    ChannelId: "",
  };
  if (continuation !== undefined) {
    body.EncodedCT = continuation.token;
  }
  return {
    key: `xbox:${listing}:${market.code}:p${continuation?.page ?? 0}`,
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
  const match = /^xbox:(sale|gamepass):[a-z]{2}:p(\d+)$/.exec(entry.key);
  if (match === null || !LISTINGS.includes(match[1] as XboxListing)) {
    return null;
  }
  return { listing: match[1] as XboxListing, page: Number(match[2]) };
}

function decodeContinuation(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string" || token.length > 8192) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(atob(token));
    return typeof decoded === "object" && decoded !== null ? (decoded as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The skip an entry this module built sends (0 for page 0), or null if it cannot be read. */
export function entrySkip(entry: PlanEntry): number | null {
  let sent: unknown;
  try {
    sent = JSON.parse(entry.init?.body ?? "{}");
  } catch {
    return null;
  }
  const token = typeof sent === "object" && sent !== null ? (sent as Record<string, unknown>).EncodedCT : undefined;
  if (token === undefined) {
    return 0;
  }
  const skip = decodeContinuation(token)?.SkipCount;
  return Number.isSafeInteger(skip) ? (skip as number) : null;
}

/**
 * Most pages one listing sweep follows (10,000 products). The US sale listing is ~111 pages and
 * Game Pass ~41, so reaching this means the listing misbehaves; it is reported, not followed.
 */
export const EMERALD_MAX_PAGES = 400;

/**
 * What follows a page that was asked for with `sentSkip` as page `page`:
 * - the next continuation;
 * - null when the listing says it is done (`HasMore` false or no token);
 * - `"invalid"` when it says there is more but the token cannot be followed safely (unreadable,
 *   not moving forward, at or past the total: a wrap);
 * - `"page_cap"` when following it would pass EMERALD_MAX_PAGES.
 */
export function nextContinuation(
  token: unknown,
  page: number,
  sentSkip: number,
  /** What the page itself showed: products returned and the channel's total, if any. */
  observed: { returned: number; total?: number } = { returned: 0 },
): EmeraldContinuation | "invalid" | "page_cap" | null {
  if (token === undefined || token === null || token === "") {
    // No continuation ends the listing, unless the page was full and the channel's total says
    // there is more after it: then the continuation went missing.
    const more = observed.total !== undefined && sentSkip + EMERALD_PAGE_SIZE < observed.total;
    return observed.returned >= EMERALD_PAGE_SIZE && more ? "invalid" : null;
  }
  const decoded = decodeContinuation(token);
  if (decoded === null) {
    return "invalid";
  }
  const { HasMore, SkipCount, TotalCount } = decoded;
  if (HasMore === false) {
    return null;
  }
  if (
    HasMore !== true ||
    !Number.isSafeInteger(SkipCount) ||
    !Number.isSafeInteger(TotalCount) ||
    (TotalCount as number) <= 0 ||
    (SkipCount as number) <= sentSkip
  ) {
    return "invalid";
  }
  if ((SkipCount as number) >= (TotalCount as number)) {
    // Emerald reports HasMore up to the end; a skip at the total is the end, not a wrap.
    return null;
  }
  if (page + 1 >= EMERALD_MAX_PAGES) {
    return "page_cap";
  }
  return { page: page + 1, token: token as string };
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

/** Requests to price every product once in one market. */
export function fullRefreshRequestCount(products: number): number {
  return Math.ceil(products / DISPLAYCATALOG_MAX_BATCH);
}

/** Requests for one HOT sweep of one market: the sale listing (where honoured) and Game Pass. */
export function hotSweepRequestCount(market: XboxMarket, totals: { sale: number; gamepass: number }): number {
  const sale = market.saleFilter ? Math.max(1, emeraldPageCount(totals.sale)) : 0;
  return sale + Math.max(1, emeraldPageCount(totals.gamepass));
}
