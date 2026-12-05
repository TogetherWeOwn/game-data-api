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
  /** Steam app id a reseller lists for the product (GMG): the bridge to the catalog's steam id. */
  steamAppId?: string;
  /** IGDB game id a reseller lists (Discover): matched against the catalog's igdb id. */
  igdbId?: string;
  /** Storefront UUID where the public product id is a slug (Discover). */
  productUuid?: string;
}

/** A reseller's hint toward a catalog game (src/stores/catalog-map.ts). */
export interface CatalogHint {
  productId: string;
  steamAppId?: string;
  igdbId?: string;
  /** A title, or a title slug. */
  title?: string;
  /**
   * The title must equal a catalog game's name (normalised); no slug match. For stores whose
   * titles are their only evidence (DreamGame), where "Game+" must not reach "Game" by its slug.
   */
  exactTitle?: boolean;
  /** The store's edition name for this product, stripped from the title as a last resort. */
  edition?: string;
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
  /**
   * Members-only price (PS Plus). `undefined`: the source does not report it (a listing), so the
   * stored member price is kept; `null`: no member price. Part of the change key.
   */
  member?: MemberPrice | null;
  meta?: OfferMeta;
}

export interface MemberPrice {
  /** Subscription the price needs, e.g. PS_PLUS. */
  program: string;
  priceMinor: number;
  /** When the member price ends (epoch ms), where the store says. */
  endsAt: number | null;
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
  /**
   * The network path that reads the prices themselves, where it differs from the route's
   * `fetchStep` (AllYouPlay: only the search key needs the home line; the Worker reads every
   * price from the store's index). Recorded as each price's provenance.
   */
  priceFetchStep?: FetchStep;
  /** Whether prices from this adapter may be resold through the API (legal doc, per route). */
  apiSellable: boolean;
  regions: readonly Region[];
  /** What a product id from this store looks like; the read path rejects anything else. */
  productIdPattern: RegExp;
  /**
   * The store's own page for a product (no affiliate tag): attribution in every price response.
   * `slug` is the store's URL slug where a listing reported one (`OfferMeta.slug`).
   */
  productUrl(productId: string, region: string, slug?: string | null): string;
  /** The product URL uses the ID and region alone, so current reads can skip the slug lookup. */
  productUrlById?: true;
  /** Largest response body a read accepts (default MAX_BODY_BYTES, 8 MB): whole-store feeds run larger. */
  maxBodyBytes?: number;
  /** Optional store-specific block detection; runners fall back to fetchStoreBody's rules. */
  classify?(response: { status: number; location: string | null; body: string }): ResponseClass;
  /** A listing URL that replaces an expired request identified by the store's HTTP 409 response. */
  replaceConflictedListing?(entry: PlanEntry, region: Region, body: string): PlanEntry | null;
  /**
   * HOT sweep (src/prices/listing.ts): a cheap listing of what is on sale now, read more often
   * than the full refresh, for sale end dates and subscription flags. Any adapter mode.
   */
  hotListingPlan?(region: Region): PlanEntry[];
  hotSweepEveryMs?: number;
  /** Reads a HOT page; listing adapters without it use `parseListing`. Batch adapters need it. */
  parseHotListing?(body: string, region: Region, entry: PlanEntry): ListingParse;
  /**
   * The live canary (pipeline §3a), every hour while the store's gate is closed and every 6 h
   * after: read whatever proves the route works (a listing page, a HOT product, a second official
   * source) through `read` and report every disagreement. `read` applies `classify` or the default
   * block rules, so a block throws FetchFailure. A store with a canary is gated: none of its sweeps
   * or refreshes run until the canary has passed 6 runs in a row.
   */
  canary?(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult>;
  /**
   * Resellers IGDB has no ids for (GMG, 2Game): what the store tells about a product that can tie
   * it to a catalog game (a Steam app id, a title or title slug), from a full-sweep listing's
   * offer meta or the product's stored store slug. Null: nothing to go on.
   */
  catalogHint?(productId: string, meta: OfferMeta | undefined, slug: string | null): CatalogHint | null;
  /**
   * Stores whose listing carries no slug: the URL that redirects to a product's slug page, and the
   * slug in that redirect's Location. Read for products without a stored slug (src/prices/slugs.ts).
   */
  slugRedirect?: { url(productId: string): string; slugOf(location: string | null): string | null };
  /**
   * Home-line stores: entries the Worker can read itself (an official feed that answers
   * Cloudflare). The ingest reads these directly instead of trusting the collector's copy, and
   * marks their tickets `direct`, so the collector relays the ticket without reading.
   */
  readsDirectly?(entry: PlanEntry): boolean;
  /**
   * Home-line stores: how long after its sweep started a lost follow-up page may be re-issued
   * (default 24 h). Shorter where entries carry a short-lived store credential.
   */
  followupReissueMs?: number;
}

export type ListingParse = ParseResult & {
  total?: number;
  next?: PlanEntry[];
  /** One signed home-line batch for the sweep, kept separate from direct listing follow-ups. */
  homeFollowup?: { entry: PlanEntry; candidates: number };
  /** Requested IDs with no returned observation. They keep any earlier confirmation. */
  omittedIds?: string[];
  /** The store confirms this page has no offers, for example when it is past the end of a listing. */
  confirmedEmpty?: true;
  /**
   * Products on this page whose detail the adapter wants read even when the listing shows no
   * change (data only the product page has, such as a members-only price). Ids that are not
   * among this page's offers are ignored.
   */
  detailIds?: string[];
};

export interface CanaryResult {
  /** Empty when the canary passed. */
  failures: string[];
  storeCalls: number;
  productsChecked: number;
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
  /** Product UUID from the listing that planned this detail, when the public key is a slug. */
  productUuid?: string;
  /** Request options (PSN GraphQL headers, Xbox POST browse, Battle.net RSC header). Default GET. */
  init?: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string };
  /**
   * What the page that planned this entry knew about the products it prices, keyed by the name
   * the response uses for them (Fortuna's batch answers by title, Muve's by sku): our product id
   * and its catalog hints. Carried with the entry to its parse; never sent to the store.
   */
  known?: Record<string, KnownProduct>;
}

export interface KnownProduct {
  id: string;
  title?: string;
  slug?: string;
  kind?: OfferMeta["kind"];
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
   *
   * `fetchedAt` is when the response was read (epoch ms); stores whose answer is a price timeline
   * (2Game) price that moment, so the written price matches the observation time.
   */
  parseListing(body: string, region: Region, entry: PlanEntry, fetchedAt?: number): ListingParse;
  /** How often a full sweep of every region starts. */
  sweepEveryMs: number;
  /** Required for listing stores: their whole route is gated by it. */
  canary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult>;
  /**
   * Optional product page read for products whose listing entry changed (applyOffers returns
   * `changedProductIds`), for data the listing lacks: every edition, add-ons, sale end.
   */
  detailRequest?(productId: string, region: Region, meta?: OfferMeta): PlanEntry;
  /** Recover an older queued detail without an identity, with any prerequisite store reads counted. */
  resolveLegacyDetail?(entry: PlanEntry, region: Region, read: (entry: PlanEntry) => Promise<string | null>): Promise<PlanEntry>;
  /**
   * Detail checks and other optional refreshes can use this prefix to stay out of the
   * stale-region alert, which tracks regularly scheduled coverage.
   */
  detailKeyPrefix?: string;
  /**
   * The listing lags the store (GMG's index is rebuilt about daily), so its rows are change
   * signals only (`listing_signal`): the runner writes no price from them and reads
   * `detailRequest` for every product whose listing entry is new or changed, or whose page has not
   * yet validated its current entry, writing that page's result instead. A listing read still
   * confirms products whose entry is unchanged since their page validated it.
   */
  listingIsSignalOnly?: boolean;
  /**
   * The store's published sale end is when its discount stops, and a sweep may not see the product
   * again soon after: past the end the stored discount is served without an amount until a read
   * confirms the price again.
   */
  saleEndsAreFirm?: boolean;
  /**
   * Most product page reads one listing page may ask for per sweep (signal-only stores, whose
   * pages cost a home-line read each). The rest stay pending for the next sweep.
   */
  detailsPerPage?: number;
  /**
   * Signal-only stores: how long after a product page read an unchanged listing entry has its page
   * read again (default SIGNAL_REVALIDATE_AFTER_MS, 7 days). Shorter where the signal cannot see a
   * regular-price change (Discover's signal is only the discount and its end).
   */
  signalRevalidateAfterMs?: number;
  parseDetail?(body: string, region: Region, entry: PlanEntry, fetchedAt?: number): ParseResult;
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

export type SweepKind = "full" | "hot";

/** One listing request of a sweep (a plan entry, or a `next` page found while reading one). */
export interface PriceListingMessage {
  kind: "price.listing";
  store: string;
  region: string;
  entry: PlanEntry;
  sweep: SweepKind;
  /** When the sweep started: with `entry.key` it makes follow-up work happen once per sweep. */
  sweepAt: number;
  /** A plan entry rather than a follow-up: an empty answer that claims a total is a block signal. */
  first: boolean;
}

/** One product page read because its listing entry changed. */
export interface PriceDetailMessage {
  kind: "price.detail";
  store: string;
  region: string;
  entry: PlanEntry;
  sweepAt: number;
  /**
   * When the read was asked for (a collector ticket's issue time): the store cannot have been read
   * earlier, so it bounds the read from below where the arrival time would overstate it.
   */
  requestedAt?: number;
}

export interface PriceCanaryMessage {
  kind: "price.canary";
  store: string;
  scheduledAt: number;
}

export interface PriceGogHotMessage {
  kind: "price.gog-hot";
  scheduledAt: number;
  replacesSweep: boolean;
}

export interface PriceSeedMessage {
  kind: "price.seed";
  store: string;
  scheduledAt: number;
  /** Set on continuation steps: which run, where the step starts, and the claim version it expects. */
  step?: { run: number; listing: "topsellers" | "reviews"; start: number; version: number };
}

/** Slug redirects to read for products without a stored slug (src/prices/slugs.ts). */
export interface PriceSlugsMessage {
  kind: "price.slugs";
  store: string;
  productIds: string[];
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

/**
 * Thrown by a fetcher that relays a collector's reads (src/ingest.ts) when it has not read that
 * request yet. It asks for more input; it is not a store failure, so it passes through untouched.
 */
export class MissingRelayBody extends Error {
  constructor(readonly key: string) {
    super(`not relayed yet: ${key}`);
  }
}
