import type { Offer, OfferMeta, ParseResult } from "../../prices/types";
import { editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import { PRODUCT_ID, XBOX_PASSES, type XboxMarket } from "./plan";

type OfferKind = NonNullable<OfferMeta["kind"]>;

/** Microsoft's "no end" sentinel year in availability and price end dates. */
const OPEN_ENDED_YEAR = 9998;

function kindOf(productKind: unknown, title: string): OfferKind {
  if (productKind === "Durable" || productKind === "Consumable") {
    return "dlc";
  }
  return /\bbundle\b/i.test(title) ? "bundle" : "game";
}

function metaFor(productKind: unknown, title: string): OfferMeta {
  const meta: OfferMeta = { title, kind: kindOf(productKind, title) };
  const edition = editionFromTitle(title);
  if (edition !== undefined) {
    meta.edition = edition;
  }
  return meta;
}

interface CatalogPrice {
  CurrencyCode?: unknown;
  ListPrice?: unknown;
  MSRP?: unknown;
}

/**
 * Prices from a displaycatalog `fieldsTemplate=browse` response (the canary's second source).
 *
 * A product can carry several Purchase availabilities: the public offer and member-only ones
 * (EA Play, Game Pass discounts) that the full template marks `RemediationRequired`. The browse
 * template drops that flag but lists availabilities in display-rank order, public first: on 161
 * live products (2026-12-02) the first Purchase availability matched the public price every time.
 * For products on sale the emerald sale listing is the authority (it also has the end date).
 *
 * - No Purchase availability: the store does not sell it here (`unavailable`).
 * - First Purchase availability at 0: free or included only (`no_price`).
 * - Requested ids missing from a well-formed response are `unavailable` in this market.
 * - A product without the availability structure is rejected, never read as unavailable, so a
 *   template change cannot overwrite real prices. Unrequested and repeated products are ignored.
 * - The browse template has no sale end; a discount here leaves `saleEndsAt` out so the end the
 *   HOT listing recorded for the same sale is kept.
 */
export function parseDisplayCatalog(body: string, productIds: readonly string[], market: XboxMarket): ParseResult {
  const result: ParseResult = { offers: [], rejected: [] };
  const json = parseJson(body);
  const products = isRecord(json) ? json.Products : undefined;
  if (!Array.isArray(products)) {
    for (const productId of productIds) {
      result.rejected.push({ productId, reason: "malformed_body" });
    }
    return result;
  }

  // A record we cannot identify might be any requested product: none of the unmatched ids can
  // then be called unavailable.
  if (products.some((product) => !isRecord(product) || typeof product.ProductId !== "string" || !PRODUCT_ID.test(product.ProductId))) {
    for (const productId of productIds) {
      result.rejected.push({ productId, reason: "malformed_body" });
    }
    return result;
  }
  const requested = new Set(productIds);
  const seen = new Set<string>();
  for (const product of products as Record<string, unknown>[]) {
    if (typeof product.ProductId !== "string") {
      continue;
    }
    const productId = product.ProductId;
    if (!requested.has(productId) || seen.has(productId)) {
      continue;
    }
    seen.add(productId);
    const outcome = parseCatalogProduct(productId, product, market);
    if (typeof outcome === "string") {
      result.rejected.push({ productId, reason: outcome });
    } else {
      result.offers.push(outcome);
    }
  }
  for (const productId of productIds) {
    if (!seen.has(productId)) {
      result.offers.push({ productId, status: "unavailable" });
    }
  }
  return result;
}

function parseCatalogProduct(productId: string, product: Record<string, unknown>, market: XboxMarket): Offer | string {
  const localized = Array.isArray(product.LocalizedProperties) ? product.LocalizedProperties[0] : undefined;
  const title = isRecord(localized) && typeof localized.ProductTitle === "string" ? localized.ProductTitle : "";
  const meta = metaFor(product.ProductKind, title);

  const skus = product.DisplaySkuAvailabilities;
  if (!Array.isArray(skus)) {
    return "malformed_availabilities";
  }
  let price: CatalogPrice | undefined;
  for (const sku of skus) {
    if (!isRecord(sku) || !Array.isArray(sku.Availabilities)) {
      return "malformed_availabilities";
    }
    for (const availability of sku.Availabilities) {
      if (
        !isRecord(availability) ||
        !Array.isArray(availability.Actions) ||
        !availability.Actions.every((action) => typeof action === "string")
      ) {
        return "malformed_availabilities";
      }
      if (price === undefined && availability.Actions.includes("Purchase")) {
        const management = availability.OrderManagementData;
        if (!isRecord(management) || !isRecord(management.Price)) {
          return "malformed_price";
        }
        price = management.Price;
      }
    }
  }
  if (price === undefined) {
    return { productId, status: "unavailable", meta };
  }

  const { CurrencyCode: currency, ListPrice: list, MSRP: msrp } = price;
  if (currency !== market.currency) {
    return "currency_mismatch";
  }
  if (typeof list !== "number" || typeof msrp !== "number") {
    return "non_numeric_price";
  }
  if (list === 0 && msrp === 0) {
    return { productId, status: "no_price", meta };
  }
  // MSRP is the regular price and ListPrice what the store charges now. A ListPrice above MSRP
  // is what the buyer pays, so it becomes the regular price rather than being hidden.
  const sale = list < msrp ? { major: list } : null;
  return pricedOffer(productId, market.currency, Math.max(list, msrp), sale, meta);
}

/**
 * Emerald's `MM/DD/YYYY HH:mm:ss` UTC timestamps. null only for Microsoft's open-ended sentinel
 * (year 9998); undefined for a missing or impossible date, so the engine keeps a known end
 * instead of clearing it.
 */
export function parseEmeraldDate(value: unknown): number | null | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (match === null) {
    return undefined;
  }
  const [, month, day, year, hour, minute, second] = match.map(Number);
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(time);
  // Date.UTC rolls 02/30 into March; only a date that reads back unchanged is real.
  const real =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  if (!real) {
    return undefined;
  }
  // Microsoft's open-ended sentinel is 12/30/9998; any other far-future date is not a real end.
  return year === OPEN_ENDED_YEAR ? null : year > OPEN_ENDED_YEAR ? undefined : time;
}

export interface EmeraldPage extends ParseResult {
  /** The listing's total item count, used to plan the remaining pages. */
  total?: number;
  /** Product ids in listing order, so a sweep can detect a short or shifted page. */
  productIds: string[];
  /** The continuation emerald returned for the next page, if any. */
  continuation?: unknown;
}

/**
 * One emerald browse page (full catalog, sale or Game Pass listing). Uses the public offer
 * (eligibility `None`); member-only prices are never sold as the store price. Game Pass tiers and
 * partner subscriptions that include a product go in `meta.subscriptions`.
 */
export function parseEmeraldBrowse(body: string, market: XboxMarket): EmeraldPage {
  const page: EmeraldPage = { offers: [], rejected: [], productIds: [] };
  const json = parseJson(body);
  const channel = isRecord(json) && isRecord(json.channels) ? json.channels.BROWSE : undefined;
  if (!isRecord(json) || !isRecord(channel) || !Array.isArray(json.productSummaries)) {
    page.rejected.push({ productId: "*", reason: "malformed_body" });
    return page;
  }
  if (typeof channel.totalItems === "number") {
    page.total = channel.totalItems;
  }
  page.continuation = channel.encodedCT;

  for (const summary of json.productSummaries) {
    if (!isRecord(summary) || typeof summary.productId !== "string" || !PRODUCT_ID.test(summary.productId)) {
      page.rejected.push({ productId: "?", reason: "malformed_summary" });
      continue;
    }
    const productId = summary.productId;
    page.productIds.push(productId);

    const outcome = parseEmeraldSummary(productId, summary, market);
    if (typeof outcome === "string") {
      page.rejected.push({ productId, reason: outcome });
    } else {
      page.offers.push(outcome);
    }
  }
  return page;
}

function parseEmeraldSummary(productId: string, summary: Record<string, unknown>, market: XboxMarket): Offer | string {
  const title = typeof summary.title === "string" ? summary.title : "";
  const meta = metaFor(summary.productKind, title);
  const passIds = Array.isArray(summary.includedWithPassesProductIds) ? summary.includedWithPassesProductIds : [];
  const passes = passIds.flatMap((id) => (typeof id === "string" && Object.hasOwn(XBOX_PASSES, id) ? [XBOX_PASSES[id]] : []));
  if (passes.length > 0) {
    meta.subscriptions = [...new Set(passes)].sort();
  }
  const prices = isRecord(summary.specificPrices) ? summary.specificPrices.purchaseable : undefined;
  // Every entry must be readable before "no public offer" can mean the product is not sold.
  if (
    !Array.isArray(prices) ||
    !prices.every(
      (entry) => isRecord(entry) && isRecord(entry.eligibilityInfo) && typeof entry.eligibilityInfo.eligibility === "string",
    )
  ) {
    return "malformed_prices";
  }
  const offer = prices.find(
    (entry) => isRecord(entry) && isRecord(entry.eligibilityInfo) && entry.eligibilityInfo.eligibility === "None",
  );
  if (!isRecord(offer)) {
    return { productId, status: "unavailable", meta };
  }
  const { currency, listPrice, msrp } = offer;
  if (currency !== market.currency) {
    return "currency_mismatch";
  }
  if (typeof listPrice !== "number" || typeof msrp !== "number") {
    return "non_numeric_price";
  }
  if (listPrice === 0 && msrp === 0) {
    return { productId, status: "no_price", meta };
  }
  const sale = listPrice < msrp ? { major: listPrice, endsAt: parseEmeraldDate(offer.endDateUtc) } : null;
  return pricedOffer(productId, market.currency, Math.max(listPrice, msrp), sale, meta);
}
