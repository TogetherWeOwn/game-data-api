import { isCurrencyAffix } from "../../prices/money";
import {
  FetchFailure,
  type Offer,
  type OfferMeta,
  type ParseResult,
  type Region,
} from "../../prices/types";

const EXPONENT: Readonly<Record<string, number>> = {
  USD: 2,
  GBP: 2,
  EUR: 2,
  BRL: 2,
  CAD: 2,
  AUD: 2,
  PLN: 2,
  RUB: 2,
  CNY: 2,
  JPY: 0,
};

export const GOG_SLUG = /^[a-z0-9][a-z0-9_-]{0,119}$/;

/** GOG accepts `limit` up to ~140; anything longer is not a catalog page. */
const GOG_MAX_PAGE_PRODUCTS = 150;
const MAX_MINOR = 100_000_000;

interface GogMoney {
  amount: string;
  currency: string;
  discount?: string;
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
  total: number;
  pages: number;
}

/**
 * GOG prints whole-unit currencies (RUB, CNY) without decimals, so the string's own scale is used.
 */
export function decimalToMinor(amount: string, currency: string): number | null {
  const exponent = Object.hasOwn(EXPONENT, currency) ? EXPONENT[currency] : null;
  if (typeof amount !== "string" || amount.length > 20) return null;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (exponent === null || !match) return null;
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > exponent) return null;
  const minor = Number(match[1] + fraction.padEnd(exponent, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}

export function displayToMinor(text: string, currency: string): number | null {
  const exponent = Object.hasOwn(EXPONENT, currency) ? EXPONENT[currency] : null;
  if (
    exponent === null ||
    typeof text !== "string" ||
    text.length > 32 ||
    /[-+\u2212()]/.test(text)
  ) {
    return null;
  }
  const match = /^([^\d]*)(\d(?:[\d.,\s\u00a0\u202f']*\d)?)([^\d]*)$/.exec(text);
  if (!match || !isCurrencyAffix(match[1], currency) || !isCurrencyAffix(match[3], currency)) {
    return null;
  }
  const token = match[2];
  let intPart = token;
  let frac = "";
  const dec = /([.,])(\d{1,2})$/.exec(token);
  if (dec && exponent > 0) {
    intPart = token.slice(0, dec.index);
    frac = dec[2];
  }
  if (!/^(?:0|[1-9]\d*)$/.test(intPart)) {
    const group = /^[1-9]\d{0,2}([.,\s\u00a0\u202f'])\d{3}(?:\1\d{3})*$/.exec(intPart);
    if (!group || (frac !== "" && group[1] === dec![1])) return null;
  }
  const whole = intPart.replace(/\D/g, "");
  return decimalToMinor(frac === "" ? whole : `${whole}.${frac}`, currency);
}

const KIND: Readonly<Record<string, OfferMeta["kind"]>> = {
  game: "game",
  dlc: "dlc",
  pack: "bundle",
};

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
    return p.productState === "coming-soon"
      ? { productId: p.id, status: "no_price", meta }
      : { reject: "price_missing" };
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
  if (finalMinor === 0 && (typeof p.price.final !== "string" || typeof p.price.base !== "string")) {
    return { reject: "display_mismatch" };
  }
  if (
    (p.price.final !== undefined && displayToMinor(p.price.final, final.currency) !== finalMinor) ||
    (p.price.base !== undefined && displayToMinor(p.price.base, base.currency) !== initialMinor)
  ) {
    return { reject: "display_mismatch" };
  }
  if (
    final.discount !== undefined &&
    decimalToMinor(final.discount, final.currency) !== initialMinor - finalMinor
  ) {
    return { reject: "discount_mismatch" };
  }
  const discountPercent =
    initialMinor === 0 || finalMinor === initialMinor
      ? 0
      : finalMinor === 0
        ? 100
        : Math.min(99, Math.max(1, Math.round(((initialMinor - finalMinor) * 100) / initialMinor)));
  const statedDiscount = p.price.discount;
  if (finalMinor === 0 && initialMinor > 0 && statedDiscount !== "-100%") {
    return { reject: "unconfirmed_free_price" };
  }
  if (
    initialMinor === 0 &&
    finalMinor === 0 &&
    statedDiscount !== null &&
    statedDiscount !== undefined
  ) {
    return { reject: "discount_mismatch" };
  }
  if (statedDiscount !== null && statedDiscount !== undefined) {
    const pct = /^-([1-9]\d?|100)%$/.exec(statedDiscount);
    if (
      !pct ||
      (finalMinor > 0 && Number(pct[1]) === 100) ||
      Math.abs(Number(pct[1]) - discountPercent) > 1
    ) {
      return { reject: "discount_mismatch" };
    }
  }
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
  const result: GogListingResult = {
    offers: [],
    rejected: [],
    total: page.productCount,
    pages: page.pages,
  };
  const seen = new Set<string>();
  for (const product of page.products) {
    if (typeof product?.id !== "string" || !/^\d{1,15}$/.test(product.id)) {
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
  const zone = /^[+-]\d{2}:\d{2}$/.test(value.timezone ?? "")
    ? value.timezone
    : value.timezone === "UTC"
      ? "Z"
      : null;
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

export function parseGogPrices(
  body: string,
  region: Region,
  { requireExactQuotes = false } = {},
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
    if (
      requireExactQuotes &&
      (out.has(key) ||
        matches.length !== 1 ||
        initialMinor === null ||
        finalMinor === null ||
        initialMinor > MAX_MINOR ||
        finalMinor > initialMinor)
    ) {
      throw new FetchFailure("gog prices: expected one valid regional quote per product", false);
    }
    if (
      initialMinor !== null &&
      finalMinor !== null &&
      initialMinor <= MAX_MINOR &&
      finalMinor <= initialMinor
    ) {
      out.set(key, { initialMinor, finalMinor });
    }
  }
  return out;
}
