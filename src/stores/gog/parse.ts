import { FetchFailure, type Offer, type OfferMeta, type ParseResult, type Region } from "../../prices/types";

/** ISO 4217 exponents for every currency a GOG region can return. */
const EXPONENT: Readonly<Record<string, number>> = {
  USD: 2, GBP: 2, EUR: 2, BRL: 2, CAD: 2, AUD: 2, PLN: 2, RUB: 2, CNY: 2, JPY: 0,
};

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
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (exponent === null || !match) return null;
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > exponent) return null;
  const minor = Number(match[1] + fraction.padEnd(exponent, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}

/** Digits of a display string ("$2.49", "1 300 ₽") for a sanity check against the numeric field. */
function digitsOf(text: string): string {
  return text.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
}

const KIND: Readonly<Record<string, OfferMeta["kind"]>> = { game: "game", dlc: "dlc", pack: "bundle" };

function metaOf(p: GogProduct): OfferMeta {
  const meta: OfferMeta = {};
  if (p.title) meta.title = p.title;
  if (p.slug) meta.slug = p.slug;
  const kind = p.productType ? KIND[p.productType] : undefined;
  if (kind) meta.kind = kind;
  return meta;
}

function parseProduct(p: GogProduct, region: Region): Offer | { reject: string } {
  const meta = metaOf(p);
  if (p.price === null) {
    // Listed but not purchasable yet (productState "coming-soon"), or no price in this currency.
    return { productId: p.id, status: "no_price", meta };
  }
  const final = p.price.finalMoney;
  const base = p.price.baseMoney;
  if (!final || !base) return { reject: "missing finalMoney/baseMoney" };
  if (final.currency !== region.currency || base.currency !== region.currency) {
    return { reject: `currency ${final.currency}/${base.currency}, expected ${region.currency}` };
  }
  const finalMinor = decimalToMinor(final.amount, final.currency);
  const initialMinor = decimalToMinor(base.amount, base.currency);
  if (finalMinor === null || initialMinor === null || initialMinor > MAX_MINOR) {
    return { reject: `bad amount ${final.amount}/${base.amount}` };
  }
  if (finalMinor > initialMinor) return { reject: `final ${finalMinor} above base ${initialMinor}` };
  if (p.price.final !== undefined && digitsOf(p.price.final) !== digitsOf(final.amount)) {
    return { reject: `display ${p.price.final} disagrees with ${final.amount}` };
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
  if (!page || !Array.isArray(page.products) || typeof page.productCount !== "number") {
    // GOG answers bad parameters with a JSON array of error strings.
    throw new FetchFailure(`gog catalog: unexpected shape ${body.slice(0, 120)}`, false);
  }
  if (page.products.length > GOG_MAX_PAGE_PRODUCTS) {
    throw new FetchFailure("gog catalog: more products than one page holds", false);
  }
  const result: GogListingResult = { offers: [], rejected: [], total: page.productCount, pages: page.pages };
  const seen = new Set<string>();
  for (const product of page.products) {
    if (typeof product?.id !== "string" || !/^\d{1,15}$/.test(product.id)) {
      // Counted, so a page of malformed entries fails the parse-rate check instead of passing empty.
      result.rejected.push({ productId: String(product?.id ?? "?").slice(0, 32), reason: "malformed id" });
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
export function parseGogPrices(body: string, region: Region): Map<string, { initialMinor: number; finalMinor: number }> {
  const out = new Map<string, { initialMinor: number; finalMinor: number }>();
  const data = JSON.parse(body) as GogPricesResponse;
  const minor = (s: string | undefined) => {
    const m = /^(\d+) ([A-Z]{3})$/.exec(s ?? "");
    return m && m[2] === region.currency ? Number(m[1]) : null;
  };
  for (const item of data._embedded?.items ?? []) {
    const id = item._embedded?.product?.id;
    const price = item._embedded?.prices?.find((p) => p.currency?.code === region.currency);
    if (id === undefined || !price) continue;
    const initialMinor = minor(price.basePrice);
    const finalMinor = minor(price.finalPrice);
    if (initialMinor !== null && finalMinor !== null) out.set(String(id), { initialMinor, finalMinor });
  }
  return out;
}
