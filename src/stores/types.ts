// Interim adapter contract for PRICE-* store adapters.
// GAME-PRICE-CORE owns the final interface; these types are replaced by (or
// mapped onto) its types once that branch merges. Keep everything here pure:
// no D1, R2 or Queue access.

/** One HTTP request an adapter wants made. The runner (Worker fetch or the
 * home-line collector via page-read) executes it and hands back the body. */
export interface FetchRequest {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** What the response body is expected to be. */
  expect: "json" | "html";
  /** Opaque key the parser uses to know which page this was. */
  key: string;
}

export type OfferKind = "game" | "edition" | "dlc" | "bundle" | "currency" | "other";

/** A normalised, store-named price for one purchasable product in one region. */
export interface NormalizedOffer {
  store: "psn" | "battlenet";
  /** Store's own product id (PSN productId / Battle.net product slug or id). */
  storeProductId: string;
  /** Store's parent/concept id that groups editions, when the store has one. */
  storeGroupId?: string;
  title: string;
  /** Edition / variant label as the store shows it, e.g. "Deluxe Edition". */
  edition?: string;
  kind: OfferKind;
  region: string; // ISO 3166-1 alpha-2, upper case
  currency: string; // ISO 4217, upper case
  /** Current price in minor units of `currency` (see currencyScale). */
  priceMinor: number;
  /** Undiscounted price in minor units; equals priceMinor when not on sale. */
  basePriceMinor: number;
  /** Whole-percent discount, 0 when not on sale. */
  discountPercent: number;
  /** ISO timestamp the current discount ends, when the store publishes it. */
  saleEndsAt?: string;
  isFree: boolean;
  /** Listed by the store with no purchasable price here ("Unavailable",
   * catalog-only, not yet released). Prices are 0 and meaningless. */
  unpriced?: boolean;
  /** Subscription availability (PS Plus tiers etc.). */
  subscriptions?: string[];
  /** Subscription-only price (e.g. PS Plus member price), minor units. */
  subscriptionPriceMinor?: number;
  /** Subscription the member price needs, e.g. PS_PLUS. */
  subscriptionProgram?: string;
  /** ISO timestamp the member price ends, when the store publishes it. */
  subscriptionPriceEndsAt?: string;
  /**
   * What a listing shows about a members-only price: `none` (no member
   * upsell, so no member price) or `discount` (a member price exists; only a
   * product read gives its amount). Unset when the listing does not say.
   */
  memberUpsell?: "none" | "discount";
  /** The store's URL slug for the product page, where the store has one. */
  slug?: string;
  url: string;
}

/** Result of parsing one response. A parse with zero offers on a page that
 * should have had some is a block signal (pipeline §4). */
export interface ParseResult {
  offers: NormalizedOffer[];
  /** Follow-up requests discovered from this page (next page, etc.). */
  next: FetchRequest[];
  /** Counts for the parse-success-rate signal. */
  seen: number;
  parsed: number;
  /** Entries that looked purchasable but failed to parse. */
  rejected?: { productId: string; reason: string }[];
}
