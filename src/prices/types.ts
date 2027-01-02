export type SourceRoute = "store_api" | "scrape" | "affiliate_feed";

export type FetchStep = "direct" | "home_proxy";

export type OfferStatus = "priced" | "no_price" | "unavailable";

export interface OfferMeta {
  psnConceptId?: string;
  title?: string;
  otherTitles?: { title: string; edition?: string }[];
  slug?: string;
  kind?: "game" | "dlc" | "bundle" | "edition" | "software" | "currency";
  edition?: string;
  subscriptions?: string[];
  steamAppId?: string;
  igdbId?: string;
  parentSlug?: string;
  productUuid?: string;
}

/** What the store calls the parent of a product. */
export interface ParentHint {
  /** The games that it can be. */
  gameIds: string[];
  /** Whether the product may link to it. A parent that is only known by name can just rule games out. */
  linkable: boolean;
}

/** The product's own page, which a shopper opens. */
export interface PageHint {
  /** The slug, without a tag or an edition if it names no game with them. */
  slug: string;
  /** The games that this slug names. */
  gameIds: string[];
  /** Only for the whole slug of the page: the games that are listed with it or have, or had, the name that it spells. */
  ownIds?: string[];
}

export interface CatalogHint {
  productId: string;
  steamAppId?: string;
  igdbId?: string;
  title?: string;
  /** The store gave only a slug spelling of the title. */
  titleFromSlug?: true;
  exactTitle?: boolean;
  edition?: string;
  /** The store lists the product without a PC offer, so it can be a console game. */
  noPcOffer?: true;
  page?: PageHint;
  parent?: ParentHint;
}

export interface PricedOffer {
  productId: string;
  status: "priced";
  currency: string;
  initialMinor: number;
  finalMinor: number;
  discountPercent: number;
  saleEndsAt?: number | null;
  member?: MemberPrice | null;
  meta?: OfferMeta;
}

export interface MemberPrice {
  program: string;
  priceMinor: number;
  endsAt: number | null;
}

export interface UnpricedOffer {
  productId: string;
  status: "no_price" | "unavailable";
  meta?: OfferMeta;
}

export type Offer = PricedOffer | UnpricedOffer;

export interface Rejected {
  productId: string;
  reason: string;
  /** The entry is sound apart from an unconfirmed price, so a refresh leaves it out of the page's parse rate. */
  priceOnly?: true;
  /** The entry was refused as an unconfirmed zero, kept for operator warnings even when counted toward a pause. */
  unconfirmedZero?: true;
  /** What the product is, where the store states that apart from the price it was refused for. */
  meta?: OfferMeta;
}

export interface ParseResult {
  offers: Offer[];
  rejected: Rejected[];
}

export interface Region {
  code: string;
  currency: string;
}

interface AdapterBase {
  store: string;
  route: SourceRoute;
  fetchStep: FetchStep;
  priceFetchStep?: FetchStep;
  apiSellable: boolean;
  saleEndsAreFirm?: boolean;
  regions: readonly Region[];
  productIdPattern: RegExp;
  productUrl(productId: string, region: string, slug?: string | null): string;
  productUrlById?: true;
  maxBodyBytes?: number;
  classify?(response: { status: number; location: string | null; body: string }): ResponseClass;
  /** An "empty" redirect with a body over the size cap fails the read, as an unread challenge page must not count as a recovery. */
  emptyRedirectNeedsBody?: true;
  replaceConflictedListing?(entry: PlanEntry, region: Region, body: string): PlanEntry | null;
  hotListingPlan?(region: Region): PlanEntry[];
  hotSweepEveryMs?: number;
  parseHotListing?(body: string, region: Region, entry: PlanEntry): ListingParse;
  canary?(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult>;
  catalogHint?(
    productId: string,
    meta: OfferMeta | undefined,
    slug: string | null,
    status?: OfferStatus,
  ): CatalogHint | null;
  slugRedirect?: { url(productId: string): string; slugOf(location: string | null): string | null };
  readsDirectly?(entry: PlanEntry): boolean;
  followupReissueMs?: number;
}

export type ListingParse = ParseResult & {
  twoGameRelease?: { shard: number; manifest: string; generatedAt: number; revision: number };
  total?: number;
  /** Inclusive upper bound, only when this page establishes the entire listing range. */
  listingLast?: number;
  next?: PlanEntry[];
  homeFollowup?: { entry: PlanEntry; candidates: number };
  /** Products this read gives no usable price for. They keep their stored price and confirmation, even when listed in `offers`. */
  omittedIds?: string[];
  confirmedEmpty?: true;
  detailIds?: string[];
  /** On a signal-only page, cards that give an exact regular price without a detail read. */
  exactPriceIds?: ReadonlySet<string>;
};

export interface CanaryResult {
  failures: string[];
  storeCalls: number;
  productsChecked: number;
}

export interface BatchAdapter extends AdapterBase {
  mode: "batch";
  maxBatch: number;
  batchUrl(productIds: readonly string[], region: Region): string;
  parseBatch(body: string, productIds: readonly string[], region: Region): ParseResult;
}

export interface PlanEntry {
  gogPromo?: { offer: PricedOffer; listedAt: number; slug?: string };
  /** Keep a changed PSN sale ahead of routine checks across deferrals. */
  psnSale?: true;
  key: string;
  url: string;
  productUuid?: string;
  init?: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string };
  known?: Record<string, KnownProduct>;
}

export interface KnownProduct {
  id: string;
  title?: string;
  slug?: string;
  kind?: OfferMeta["kind"];
  /** The listing shows the product at zero. */
  free?: true;
}

export type ResponseClass = "ok" | "blocked" | "empty" | "broken";

/** Canonical page keys are prefix + position + suffix, scoped to one independent listing. */
export interface ListingPage {
  prefix: string;
  suffix: string;
  first: number;
  position: number;
}

export interface ListingAdapter extends AdapterBase {
  mode: "listing";
  listingPage?(entry: PlanEntry, region: Region): ListingPage | undefined;
  listingPlan(region: Region): PlanEntry[];
  parseListing(body: string, region: Region, entry: PlanEntry, fetchedAt?: number): ListingParse;
  sweepEveryMs: number;
  canary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult>;
  detailRequest?(productId: string, region: Region, meta?: OfferMeta): PlanEntry;
  resolveLegacyDetail?(
    entry: PlanEntry,
    region: Region,
    read: (entry: PlanEntry) => Promise<string | null>,
  ): Promise<PlanEntry>;
  detailKeyPrefix?: string;
  /**
   * For an entry whose products no other entry of the region ever reports, tells which IDs are its products. Undefined
   * for any other entry. It goes by the entry alone, as a listing message can also read a product's own page.
   */
  ownedProducts?(entry: PlanEntry): ((productId: string) => boolean) | undefined;
  /** Rows signal changes for detail reads, except exactPriceIds on WinGameStore and previously priced GameBillet products. */
  listingIsSignalOnly?: boolean;
  detailsPerPage?: number;
  signalRevalidateAfterMs?: number;
  parseDetail?(body: string, region: Region, entry: PlanEntry, fetchedAt?: number): ParseResult;
}

export type StoreAdapter = BatchAdapter | ListingAdapter;

export interface PriceRefreshMessage {
  kind: "price.refresh";
  store: string;
  region: string;
  bucket: number;
  productIds: string[];
  scheduledAt: number;
}

export type SweepKind = "full" | "hot";

export interface PriceListingMessage {
  kind: "price.listing";
  store: string;
  region: string;
  entry: PlanEntry;
  sweep: SweepKind;
  sweepAt: number;
  first: boolean;
}

export interface PriceDetailMessage {
  kind: "price.detail";
  store: string;
  region: string;
  entry: PlanEntry;
  sweepAt: number;
  requestedAt?: number;
  /** When the listing read that asked for this product was made. Set only while a PSN daily cap, or what it left waiting, applies. */
  stagedAt?: number;
  /** Set only when an unsent charged PSN read failed to refund before commit, so queue retry settles it once D1 recovers. */
  refund?: { claimId: string; startedAt: number; claimUntil: number };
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
  step?: { run: number; listing: "topsellers" | "reviews"; start: number; version: number };
}

export interface PriceSlugsMessage {
  kind: "price.slugs";
  store: string;
  productIds: string[];
}

export interface PriceArchiveMessage {
  kind: "price.archive";
  store: string;
  day: string;
}

export class FetchFailure extends Error {
  constructor(
    readonly signal: string,
    readonly blocked: boolean,
  ) {
    super(signal);
  }
}

export class MissingRelayBody extends Error {
  constructor(readonly key: string) {
    super(`not relayed yet: ${key}`);
  }
}
