import { majorToMinor } from "../prices/money";
import type { OfferMeta, PricedOffer } from "../prices/types";

/** Helpers shared by the store price adapters under src/stores/. */

/** A canary listing page parsing below this share of entries counts as broken (pipeline §4). */
export const MIN_PARSE_RATE = 0.8;

/**
 * Defined here, not imported from prices/engine: engine imports every adapter, so an adapter
 * reading engine's constants at load time would see them before they are initialised (NaN).
 */
export const HOUR_MS = 3_600_000;

/** Whole-number discount from minor units; never 0 while the final price is below the initial. */
export function discountPercent(initialMinor: number, finalMinor: number): number {
  if (finalMinor >= initialMinor || initialMinor === 0) {
    return 0;
  }
  return Math.max(1, Math.round((1 - finalMinor / initialMinor) * 100));
}

/**
 * Builds a priced offer from major-unit amounts, or returns the rejection reason.
 * `sale` is the discounted price and its end; null means no discount. A sale whose source does not
 * report an end (`endsAt` undefined) leaves `saleEndsAt` out, so the engine keeps the end another
 * source recorded for the same sale instead of clearing it.
 */
export function pricedOffer(
  productId: string,
  currency: string,
  regularMajor: number,
  sale: { major: number; endsAt?: number | null } | null,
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
  const offer: PricedOffer = {
    productId,
    status: "priced",
    currency,
    initialMinor,
    finalMinor: saleMinor,
    discountPercent: discountPercent(initialMinor, saleMinor),
    saleEndsAt: discounted && sale !== null ? (sale.endsAt ?? null) : null,
    meta,
  };
  if (discounted && sale !== null && sale.endsAt === undefined) {
    delete offer.saleEndsAt;
  }
  return offer;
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

/** The balanced `{…}` starting at `start` (string contents skipped), or null. */
export function balancedObject(html: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return html.slice(start, index + 1);
    }
  }
  return null;
}
