import { FetchFailure, type Offer, type OfferMeta, type ParseResult, type Region } from "../../prices/types";

/** ISO 4217 exponents for every currency a GOG region can return. */
const EXPONENT: Readonly<Record<string, number>> = {
  USD: 2, GBP: 2, EUR: 2, BRL: 2, CAD: 2, AUD: 2, PLN: 2, RUB: 2, CNY: 2, JPY: 0,
};

/** GOG product slugs: lower-case words joined by underscores (no dots, slashes or encoding). */
export const GOG_SLUG = /^[a-z0-9][a-z0-9_-]{0,119}$/;

/** GOG accepts `limit` up to ~140; anything longer is not a catalog page. */
const GOG_MAX_PAGE_PRODUCTS = 150;
/** No game costs a million major units; a larger amount is a parse error, not a price. */
const MAX_MINOR = 100_000_000;

interface GogMoney {
  amount: string;
  currency: string;
}

interface GogProduct {
  id: string;
  slug?: string;
  title?: string;
  productType?: string;
  productState?: string;
  price: null | {
    final?: string;
    base?: string;
    discount?: string | null;
    finalMoney?: GogMoney;
    baseMoney?: GogMoney;
  };
}

interface GogCatalogPage {
  pages: number;
  productCount: number;
  products: GogProduct[];
}

export interface GogListingResult extends ParseResult {
  /** `productCount` for the query: drives follow-up paging and the completeness check. */
  total: number;
  pages: number;
}

/**
 * Converts a GOG decimal amount ("2.49", "1300", "0.00") into ISO minor units.
 * GOG prints whole-unit currencies (RUB, CNY) without decimals, so the string's own scale is used.
 * Returns null if the value has more decimals than the currency allows, so a malformed price
 * is rejected instead of rounded.
 */
export function decimalToMinor(amount: string, currency: string): number | null {
  const exponent = Object.hasOwn(EXPONENT, currency) ? EXPONENT[currency] : null;
  // Bounded first: no price needs more than 20 characters, and the regexes stay linear.
  if (typeof amount !== "string" || amount.length > 20) return null;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (exponent === null || !match) return null;
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > exponent) return null;
  const minor = Number(match[1] + fraction.padEnd(exponent, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}

/**
 * A GOG display price ("$2.49", "2,25 €", "84 ₽", "1 300 ₽") in ISO minor units: a final `.` or
 * `,` followed by one or two digits is the decimal mark, anything else groups thousands.
 */
export function displayToMinor(text: string, currency: string): number | null {
  if (typeof text !== "string" || text.length > 32) return null;
  const number = text.replace(/[^\d.,]/g, "");
  const match = /^(\d[\d.,]*?)(?:[.,](\d{1,2}))?$/.exec(number);
  if (!match) return null;
  const whole = match[1].replace(/[.,]/g, "");
  return decimalToMinor(match[2] === undefined ? whole : `${whole}.${match[2]}`, currency);
}

const KIND: Readonly<Record<string, OfferMeta["kind"]>> = { game: "game", dlc: "dlc", pack: "bundle" };

function metaOf(p: GogProduct): OfferMeta {
  const meta: OfferMeta = {};
  if (p.title) meta.title = p.title;
  if (typeof p.slug === "string" && GOG_SLUG.test(p.slug)) meta.slug = p.slug;
  const kind = p.productType ? KIND[p.productType] : undefined;
  if (kind) meta.kind = kind;
  return meta;
}

function parseProduct(p: GogProduct, region: Region): Offer | { reject: string } {
  const meta = metaOf(p);
  if (p.price === null) {
    // Listed but not purchasable yet. Any other product without a price (GOG answers an
    // unsupported currency with `price: null` everywhere) is rejected, so a page of them fails
    // the parse-rate check instead of overwriting real prices with "no price".
    return p.productState === "coming-soon" ? { productId: p.id, status: "no_price", meta } : { reject: "price_missing" };
  }
  const final = p.price.finalMoney;
  const base = p.price.baseMoney;
  if (!final || !base) return { reject: "missing_money" };
  if (final.currency !== region.currency || base.currency !== region.currency) {
    return { reject: "currency_mismatch" };
  }
  const finalMinor = decimalToMinor(final.amount, final.currency);
  const initialMinor = decimalToMinor(base.amount, base.currency);
  if (finalMinor === null || initialMinor === null || initialMinor > MAX_MINOR) {
    return { reject: "bad_amount" };
  }
  if (finalMinor > initialMinor) return { reject: "final_above_base" };
  // Both display strings must say the same amount as the numeric fields, in minor units: this
  // catches a numeric field off by a factor (2.49 vs 249) that a digits-only check would pass.
  if (
    (p.price.final !== undefined && displayToMinor(p.price.final, final.currency) !== finalMinor) ||
    (p.price.base !== undefined && displayToMinor(p.price.base, base.currency) !== initialMinor)
  ) {
    return { reject: "display_mismatch" };
  }
  const discountPercent = initialMinor === 0 ? 0 : Math.round(((initialMinor - finalMinor) * 100) / initialMinor);
  return {
    productId: p.id,
    status: "priced",
    currency: region.currency,
    initialMinor,
    finalMinor,
    discountPercent,
    // The listing does not carry the sale end; only the product page does (parseGogPromoEnd).
    saleEndsAt: discountPercent > 0 ? undefined : null,
    meta,
  };
}

/** Parses one page of catalog.gog.com/v1/catalog for one region. */
export function parseGogCatalogPage(body: string, region: Region): GogListingResult {
  let page: GogCatalogPage;
  try {
    page = JSON.parse(body) as GogCatalogPage;
  } catch {
    throw new FetchFailure("gog catalog: body is not JSON", false);
  }
  if (
    !page ||
    !Array.isArray(page.products) ||
    !Number.isSafeInteger(page.productCount) ||
    page.productCount < 0 ||
    !Number.isSafeInteger(page.pages) ||
    page.pages < 0
  ) {
    // GOG answers bad parameters with a JSON array of error strings.
    throw new FetchFailure("gog catalog: unexpected shape", false);
  }
  if (page.products.length > GOG_MAX_PAGE_PRODUCTS) {
    throw new FetchFailure("gog catalog: more products than one page holds", false);
  }
  const result: GogListingResult = { offers: [], rejected: [], total: page.productCount, pages: page.pages };
  const seen = new Set<string>();
  for (const product of page.products) {
    if (typeof product?.id !== "string" || !/^\d{1,15}$/.test(product.id)) {
      // Counted, so a page of malformed entries fails the parse-rate check instead of passing empty.
      result.rejected.push({ productId: "?", reason: "malformed_id" });
      continue;
    }
    if (seen.has(product.id)) continue;
    seen.add(product.id);
    const parsed = parseProduct(product, region);
    if ("reject" in parsed) result.rejected.push({ productId: product.id, reason: parsed.reject });
    else result.offers.push(parsed);
  }
  return result;
}

/**
 * Reads the sale end from a gog.com product page:
 * `window.productcardData.cardProductPromoEndDate = {"date":"2026-12-03 09:59:59.000000","timezone_type":1,"timezone":"+02:00"}`.
 * Returns epoch ms, or null when the page shows no running promotion.
 */
export function parseGogPromoEnd(html: string): number | null {
  const match = /cardProductPromoEndDate\s*=\s*(\{[^}]*\}|null)/.exec(html);
  if (!match || match[1] === "null") return null;
  let value: { date?: string; timezone?: string };
  try {
    value = JSON.parse(match[1]) as typeof value;
  } catch {
    return null;
  }
  const date = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/.exec(value.date ?? "");
  const zone = /^[+-]\d{2}:\d{2}$/.test(value.timezone ?? "") ? value.timezone : value.timezone === "UTC" ? "Z" : null;
  if (!date || !zone) return null;
  const ms = Date.parse(`${date[1]}T${date[2]}${zone}`);
  return Number.isNaN(ms) ? null : ms;
}

interface GogPricesResponse {
  _embedded?: {
    items?: {
      _embedded?: {
        product?: { id?: number };
        prices?: { currency?: { code?: string }; basePrice?: string; finalPrice?: string }[];
      };
    }[];
  };
}

/** api.gog.com/products/prices: `{productId: {initialMinor, finalMinor}}` in the region's currency (canary cross-check). */
export function parseGogPrices(
  body: string, region: Region, { requireExactQuotes = false } = {},
): Map<string, { initialMinor: number; finalMinor: number }> {
  const out = new Map<string, { initialMinor: number; finalMinor: number }>();
  let data: GogPricesResponse;
  try {
    data = JSON.parse(body) as GogPricesResponse;
  } catch {
    throw new FetchFailure("gog prices: body is not JSON", false);
  }
  const minor = (s: unknown) => {
    if (typeof s !== "string" || s.length > 24) return null;
    const m = /^(\d{1,12}) ([A-Z]{3})$/.exec(s);
    return m && m[2] === region.currency ? Number(m[1]) : null;
  };
  const items = data?._embedded?.items;
  if (!Array.isArray(items)) throw new FetchFailure("gog prices: unexpected shape", false);
  for (const item of items) {
    const id = item?._embedded?.product?.id;
    const prices = item?._embedded?.prices;
    if (!Number.isSafeInteger(id) || !Array.isArray(prices)) {
      if (requireExactQuotes) throw new FetchFailure("gog prices: invalid item", false);
      continue;
    }
    const matches = prices.filter((p) => p?.currency?.code === region.currency);
    const initialMinor = minor(matches[0]?.basePrice);
    const finalMinor = minor(matches[0]?.finalPrice);
    const key = String(id);
    if (requireExactQuotes && (out.has(key) || matches.length !== 1 || initialMinor === null || finalMinor === null ||
      initialMinor > MAX_MINOR || finalMinor > initialMinor)) {
      throw new FetchFailure("gog prices: expected one valid regional quote per product", false);
    }
    if (initialMinor !== null && finalMinor !== null) out.set(key, { initialMinor, finalMinor });
  }
  return out;
}
