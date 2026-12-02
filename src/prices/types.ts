/** How a price reached us. `manual` and `link_only` do not exist by design. */
export type SourceRoute = "store_api" | "scrape" | "affiliate_feed";

/** Which network path fetched it: the Worker itself, or the owner's home line via page-read. */
export type FetchStep = "direct" | "home_proxy";

/**
 * `priced`: the store sells it in this region at this price.
 * `no_price`: the store lists it in this region without a price (free to play, not yet released).
 * `unavailable`: the store does not sell it in this region.
 */
export type OfferStatus = "priced" | "no_price" | "unavailable";

/** Catalog hints a store returns alongside prices. The price engine ignores them. */
export interface OfferMeta {
  title?: string;
  slug?: string;
  kind?: "game" | "dlc" | "bundle" | "edition" | "software" | "currency";
  /** Edition name where the store lists each edition as its own product ("Deluxe Edition"). */
  edition?: string;
  /** Subscriptions that include the product (PS_PLUS_EXTRA, GAME_PASS, EA_PLAY, UBISOFT_PLUS). */
  subscriptions?: string[];
}

export interface PricedOffer {
  productId: string;
  status: "priced";
  currency: string;
  initialMinor: number;
  finalMinor: number;
  discountPercent: number;
  /** When the current discount ends (epoch ms), where the store says. Part of the change key. */
  saleEndsAt?: number | null;
  meta?: OfferMeta;
}

export interface UnpricedOffer {
  productId: string;
  status: "no_price" | "unavailable";
  meta?: OfferMeta;
}

export type Offer = PricedOffer | UnpricedOffer;

export interface ParseResult {
  offers: Offer[];
  /** Products whose entry failed validation; they are not written and are counted as anomalies. */
  rejected: { productId: string; reason: string }[];
}

export interface Region {
  /**
   * Lower-case region key: the ISO 3166-1 alpha-2 country where the store prices per country,
   * otherwise the store's own shop region (Battle.net `eu`, `kr`).
   */
  code: string;
  /** The currency the store is expected to charge there. */
  currency: string;
}

/**
 * One store adapter. The engine owns scheduling, change detection, storage, provenance and
 * back-off; an adapter only knows how to ask its store and how to read the answer.
 */
interface AdapterBase {
  store: string;
  route: SourceRoute;
  fetchStep: FetchStep;
  /** Whether prices from this adapter may be resold through the API (legal doc, per route). */
  apiSellable: boolean;
  regions: readonly Region[];
  /** What a product id from this store looks like; the read path rejects anything else. */
  productIdPattern: RegExp;
  /** The store's own page for a product (no affiliate tag): attribution in every price response. */
  productUrl(productId: string, region: string): string;
  /** Optional store-specific block detection; runners fall back to fetchStoreBody's rules. */
  classify?(response: { status: number; location: string | null; body: string }): ResponseClass;
}

/** Stores that price a list of product ids per request (Steam appdetails). */
export interface BatchAdapter extends AdapterBase {
  mode: "batch";
  /** Most products one request may ask for. */
  maxBatch: number;
  batchUrl(productIds: readonly string[], region: Region): string;
  parseBatch(body: string, productIds: readonly string[], region: Region): ParseResult;
}

/** One request of a listing sweep. `key` is stable across sweeps and names the page's check row. */
export interface PlanEntry {
  key: string;
  url: string;
  /** Request options (PSN GraphQL headers, Xbox POST browse, Battle.net RSC header). Default GET. */
  init?: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string };
}

/**
 * How an adapter reads a raw response before parsing. Runners fetch with `redirect: "manual"`
 * and pass the Location header. `blocked` backs the store off; `broken` (for example a retired
 * persisted-query hash) fails without back-off and alerts; `empty` is a valid page with no offers.
 */
export type ResponseClass = "ok" | "blocked" | "empty" | "broken";

/** Stores whose bulk source is a paged listing (GOG catalog, Epic search, Nintendo index). */
export interface ListingAdapter extends AdapterBase {
  mode: "listing";
  /** Every page of one sweep known up front. */
  listingPlan(region: Region): PlanEntry[];
  /**
   * `next` lists follow-up requests found while reading this page (continuation tokens, or an
   * index slice over its hit cap split into smaller slices); they run in the same sweep.
   */
  parseListing(body: string, region: Region, entry: PlanEntry): ParseResult & { total?: number; next?: PlanEntry[] };
  /**
   * Optional product page read for products whose listing entry changed (applyOffers returns
   * `changedProductIds`), for data the listing lacks: every edition, add-ons, sale end.
   */
  detailRequest?(productId: string, region: Region): PlanEntry;
  parseDetail?(body: string, region: Region, entry: PlanEntry): ParseResult;
}

export type StoreAdapter = BatchAdapter | ListingAdapter;

/** The body of every message on REFRESH_QUEUE; `kind` picks the handler. */
export interface PriceRefreshMessage {
  kind: "price.refresh";
  store: string;
  region: string;
  bucket: number;
  productIds: string[];
  scheduledAt: number;
}

export interface PriceSeedMessage {
  kind: "price.seed";
  store: string;
  scheduledAt: number;
  /** Set on continuation steps: which run, where the step starts, and the claim version it expects. */
  step?: { run: number; listing: "topsellers" | "reviews"; start: number; version: number };
}

export interface PriceArchiveMessage {
  kind: "price.archive";
  store: string;
  /** UTC day to export, YYYY-MM-DD. */
  day: string;
}

/** A blocked or failed fetch. `blocked` triggers store back-off; other failures are retried. */
export class FetchFailure extends Error {
  constructor(
    readonly signal: string,
    readonly blocked: boolean,
  ) {
    super(signal);
  }
}
