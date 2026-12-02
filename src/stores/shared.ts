/**
 * Helpers shared by the store price adapters under src/stores/.
 *
 * The Offer, ParseResult and Region shapes mirror GAME-PRICE-CORE's src/prices/types.ts so the
 * adapters drop into its engine unchanged; once that lands on main these local copies are
 * replaced by imports from it.
 */

export type OfferKind = "game" | "dlc" | "bundle" | "edition" | "software";

export interface OfferMeta {
  title?: string;
  kind?: OfferKind;
  /** The edition named in the store's title ("Deluxe Edition"); each edition is its own product. */
  edition?: string;
}

export interface PricedOffer {
  productId: string;
  status: "priced";
  currency: string;
  initialMinor: number;
  finalMinor: number;
  discountPercent: number;
  /** When the current discount ends (epoch ms), where the store says. */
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
  rejected: { productId: string; reason: string }[];
}

export interface Region {
  /** Lower-case ISO 3166-1 alpha-2 country code. */
  code: string;
  currency: string;
}

/** One HTTP request in a fetch plan. `key` is stable across sweeps and names the page's check row. */
export interface PlannedRequest {
  key: string;
  url: string;
  init?: { method: "POST"; headers: Record<string, string>; body: string };
}

const CURRENCY_EXPONENT: Readonly<Record<string, number>> = {
  USD: 2,
  GBP: 2,
  EUR: 2,
  JPY: 0,
  BRL: 2,
  CAD: 2,
  AUD: 2,
  MXN: 2,
  KRW: 0,
};

/**
 * Converts a decimal amount in the major unit (19.99, or JPY 12280.0) into ISO minor units.
 * Returns null for an unknown currency or an amount that is not exact in that currency, so a
 * malformed price is never rounded into a plausible wrong one.
 */
export function majorToMinor(amount: number, currency: string): number | null {
  if (!Object.hasOwn(CURRENCY_EXPONENT, currency) || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  const scaled = amount * 10 ** CURRENCY_EXPONENT[currency];
  const minor = Math.round(scaled);
  return Math.abs(scaled - minor) < 1e-6 && Number.isSafeInteger(minor) ? minor : null;
}

/** Whole-number discount from minor units; never 0 while the final price is below the initial. */
export function discountPercent(initialMinor: number, finalMinor: number): number {
  if (finalMinor >= initialMinor || initialMinor === 0) {
    return 0;
  }
  return Math.max(1, Math.round((1 - finalMinor / initialMinor) * 100));
}

/**
 * Builds a priced offer from major-unit amounts, or returns the rejection reason.
 * `sale` is the discounted price and its end; omitted or null means no discount.
 */
export function pricedOffer(
  productId: string,
  currency: string,
  regularMajor: number,
  sale: { major: number; endsAt: number | null } | null,
  meta: OfferMeta,
): PricedOffer | string {
  const initialMinor = majorToMinor(regularMajor, currency);
  const saleMinor = sale === null ? initialMinor : majorToMinor(sale.major, currency);
  if (initialMinor === null || saleMinor === null) {
    return "inexact_minor_units";
  }
  if (saleMinor > initialMinor) {
    return "inconsistent_discount";
  }
  const discounted = saleMinor < initialMinor;
  return {
    productId,
    status: "priced",
    currency,
    initialMinor,
    finalMinor: saleMinor,
    discountPercent: discountPercent(initialMinor, saleMinor),
    saleEndsAt: discounted && sale !== null ? sale.endsAt : null,
    meta,
  };
}

const NAMED_EDITIONS =
  /\b(Game of the Year|GOTY|Digital Deluxe|Super Deluxe|Deluxe|Ultimate|Standard|Gold|Premium|Definitive|Complete|Special|Collector's|Legendary|Anniversary|Enhanced|Launch|Cross-Gen|Champions|Royal|Vault|Year \d+|Season \d+)\s+Edition\b/i;
const ANY_EDITION = /\b([\p{L}\p{N}'’+-]+)\s+Edition\b/iu;

/** The edition a store title names ("Ultimate Edition"), or undefined when it names none. */
export function editionFromTitle(title: string): string | undefined {
  const match = NAMED_EDITIONS.exec(title) ?? ANY_EDITION.exec(title);
  return match ? `${match[1]} Edition` : undefined;
}

/** Narrows an unknown JSON value to a plain object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a JSON body, returning undefined instead of throwing on malformed input. */
export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}
