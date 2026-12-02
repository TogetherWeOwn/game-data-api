import type { PlannedRequest, Region } from "../shared";

/**
 * Fetch plan for the Microsoft Store / Xbox (PRICE-XBOX). All sources are the store's own public
 * JSON, read by the Worker (measured from our server 2026-12-02, no block on bursts of 30):
 *
 * - displaycatalog.mp.microsoft.com `products?bigIds=` prices many products per GET. 100 ids per
 *   request is ~1.2 MB with `fieldsTemplate=browse` (200 works but is ~10 MB with the full
 *   template). Bulk price source for every tracked product.
 * - emerald.xboxservices.com `xboxcomfd/browse` is the listing behind xbox.com's browse pages.
 *   POST, 25 products a page, prices inline with sale end dates and Game Pass ids. Used for the
 *   deals listing (`Price=OnSale`, ~2.8k products in US) and Game Pass (`IncludedInSubscription`).
 *   Locales ja-JP and pt-BR return 400, so JP and BR have no listing (prices still come from
 *   displaycatalog, without sale end dates).
 * - The old reco-public deals list is retired by Microsoft (DNS points to `ust-deprecated`).
 */

export interface XboxMarket extends Region {
  /** displaycatalog `market` (upper-case country). */
  market: string;
  /** displaycatalog `languages` and emerald `locale`. */
  locale: string;
  /** Whether emerald browse accepts this locale. */
  listing: boolean;
}

export const XBOX_MARKETS: readonly XboxMarket[] = [
  { code: "us", currency: "USD", market: "US", locale: "en-US", listing: true },
  { code: "gb", currency: "GBP", market: "GB", locale: "en-GB", listing: true },
  { code: "de", currency: "EUR", market: "DE", locale: "de-DE", listing: true },
  { code: "jp", currency: "JPY", market: "JP", locale: "ja-JP", listing: false },
  { code: "br", currency: "BRL", market: "BR", locale: "pt-BR", listing: false },
  { code: "ca", currency: "CAD", market: "CA", locale: "en-CA", listing: true },
];

export const DISPLAYCATALOG_MAX_BATCH = 100;
export const EMERALD_PAGE_SIZE = 25;

/** Game Pass and partner subscriptions as emerald names them (filter choices, 2026-12-02). */
export const XBOX_PASSES: Readonly<Record<string, string>> = {
  CFQ7TTC0KHS0: "Game Pass Ultimate",
  CFQ7TTC0P85B: "Game Pass Premium",
  CFQ7TTC0K5DJ: "Game Pass Essential",
  CFQ7TTC0K6L8: "Game Pass for Console",
  CFQ7TTC0KGQ8: "Game Pass for PC",
  CFQ7TTC0K5DH: "EA Play",
  CFQ7TTC0QH5H: "Ubisoft+",
};

/** Ultimate includes every other Game Pass tier's catalog, so one sweep covers them all. */
const ULTIMATE = "CFQ7TTC0KHS0";

const PRODUCT_ID = /^[0-9A-Z]{12}$/;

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

/** Splits tracked ids into displaycatalog requests. Ids are sorted so batch keys stay stable. */
export function displayCatalogPlan(productIds: readonly string[], market: XboxMarket): PlannedRequest[] {
  const ids = [...new Set(productIds)].sort();
  const plan: PlannedRequest[] = [];
  for (let i = 0; i < ids.length; i += DISPLAYCATALOG_MAX_BATCH) {
    const batch = ids.slice(i, i + DISPLAYCATALOG_MAX_BATCH);
    plan.push({ key: `xbox:dc:${market.code}:${batch[0]}`, url: displayCatalogUrl(batch, market) });
  }
  return plan;
}

export type XboxListing = "sale" | "gamepass";

function listingFilters(listing: XboxListing): Record<string, unknown> {
  // A fixed sort keeps page boundaries stable while a sweep walks the pages.
  const orderby = { id: "orderby", choices: [{ id: "Title Asc" }] };
  return listing === "sale"
    ? { orderby, Price: { id: "Price", choices: [{ id: "OnSale" }] } }
    : { orderby, IncludedInSubscription: { id: "IncludedInSubscription", choices: [{ id: ULTIMATE }] } };
}

function base64Json(value: unknown): string {
  return btoa(JSON.stringify(value));
}

/**
 * One emerald browse page. Page 0 is requested without a continuation; later pages carry a
 * continuation built from the total that page 0 reported. Emerald requires all three
 * continuation fields, and a skip past the total wraps to the first page instead of failing,
 * so callers must only ask for pages below `emeraldPageCount(total)`.
 */
export function emeraldBrowseRequest(
  listing: XboxListing,
  market: XboxMarket,
  page: number,
  total?: number,
): PlannedRequest {
  if (!market.listing) {
    throw new RangeError(`emerald browse does not serve ${market.locale}`);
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

export function emeraldPageCount(total: number): number {
  return Math.ceil(total / EMERALD_PAGE_SIZE);
}

/** Every page after page 0, once page 0 has reported the listing's total. */
export function emeraldFollowPages(listing: XboxListing, market: XboxMarket, total: number): PlannedRequest[] {
  const pages: PlannedRequest[] = [];
  for (let page = 1; page < emeraldPageCount(total); page++) {
    pages.push(emeraldBrowseRequest(listing, market, page, total));
  }
  return pages;
}

/**
 * Requests for one full refresh of one market: every tracked product through displaycatalog,
 * plus the sale and Game Pass listings where emerald serves the locale. Listing counts come from
 * the last sweep's totals (page 0 reports the live total).
 */
export function fullRefreshRequestCount(
  trackedProducts: number,
  market: XboxMarket,
  totals: { sale: number; gamepass: number },
): number {
  const prices = Math.ceil(trackedProducts / DISPLAYCATALOG_MAX_BATCH);
  if (!market.listing) {
    return prices;
  }
  return prices + Math.max(1, emeraldPageCount(totals.sale)) + Math.max(1, emeraldPageCount(totals.gamepass));
}
