import {
  FetchFailure,
  type ListingParse,
  type Offer,
  type OfferMeta,
  type ParseResult,
  type PlanEntry,
  type Region,
} from "../../prices/types";
import {
  balancedObject,
  editionFromTitle,
  groupedNumber,
  isRecord,
  parseJson,
  pricedOffer,
} from "../shared";
import { DREAMGAME_PRODUCT_ID, pageEntry, type SweepKind } from "./plan";

const MAX_PAGES = 500;
/** The store's fixed page size (`AllowCustomersToSelectPageSize: false`). */
const PAGE_SIZE = 24;

const DOLLARS = /^\$([0-9,]+(?:\.[0-9]{1,2})?)$/;
const DLC = /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion)\b/i;
const BUNDLE = /\b(?:Bundle|Collection)\b/i;

export function pageModel(html: string): Record<string, unknown> | null {
  const marker = /this\.Model\s*=\s*\{/.exec(html);
  if (marker === null) return null;
  const text = balancedObject(html, marker.index + marker[0].length - 1);
  const model = text === null ? undefined : parseJson(text);
  return isRecord(model) ? model : null;
}

function dollars(text: unknown): number | null {
  const match = typeof text === "string" ? DOLLARS.exec(text.trim()) : null;
  return match === null ? null : groupedNumber(match[1]);
}

function parseProduct(
  product: Record<string, unknown>,
  region: Region,
): Offer | { productId: string; reason: string } {
  const productId = typeof product.Id === "string" ? product.Id : "";
  if (!DREAMGAME_PRODUCT_ID.test(productId))
    return { productId: productId.slice(0, 100) || "?", reason: "bad_id" };
  const title = typeof product.Name === "string" ? product.Name.trim().slice(0, 512) : "";
  const meta: OfferMeta = {
    kind: DLC.test(title) ? "dlc" : BUNDLE.test(title) ? "bundle" : "game",
  };
  if (title) meta.title = title;
  if (typeof product.SeName === "string" && /^[\w-]{1,200}$/.test(product.SeName))
    meta.slug = product.SeName;
  const edition = title ? editionFromTitle(title) : undefined;
  if (edition) meta.edition = edition;

  const price = isRecord(product.ProductPrice) ? product.ProductPrice : null;
  if (price === null) return { productId, reason: "no_price_block" };
  if (price.DisableBuyButton === true) return { productId, status: "unavailable", meta };
  const final = price.PriceValue;
  const old = price.OldPriceValue;
  if (typeof final !== "number" || (old !== null && typeof old !== "number"))
    return { productId, reason: "non_numeric_price" };
  if (dollars(price.Price) !== final) return { productId, reason: "currency_mismatch" };
  const discounted = typeof old === "number" && old > final;
  const showsOldPrice = typeof price.OldPrice === "string" && price.OldPrice.trim() !== "";
  if (final === 0 && (!discounted || price.Discount !== "100" || !showsOldPrice))
    return { productId, status: "no_price", meta };
  if (discounted && dollars(price.OldPrice) !== old)
    return { productId, reason: "currency_mismatch" };
  // No sale end is published (`EndTime` is always null).
  const offer = pricedOffer(
    productId,
    region.currency,
    discounted ? old : final,
    discounted ? { major: final } : null,
    meta,
    // The check above let a zero through only with the store's own 100% label.
    { allowFree: price.Discount === "100" },
  );
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

export function parseListingPage(
  html: string,
  region: Region,
  sweep: SweepKind,
  page: number,
): ListingParse & { next: PlanEntry[] } {
  const model = pageModel(html);
  const paging =
    model !== null && isRecord(model.PagingFilteringContext) ? model.PagingFilteringContext : null;
  if (model === null || paging === null || !Array.isArray(model.Products))
    throw new FetchFailure("dreamgame page without its catalog model", true);
  const totalItems = paging.TotalItems;
  const totalPages = paging.TotalPages;
  if (
    typeof totalItems !== "number" ||
    !Number.isSafeInteger(totalItems) ||
    typeof totalPages !== "number" ||
    !Number.isSafeInteger(totalPages) ||
    totalPages > MAX_PAGES
  ) {
    throw new FetchFailure("dreamgame page without a page count", true);
  }
  if (paging.PageSize !== PAGE_SIZE || totalPages !== Math.ceil(totalItems / PAGE_SIZE)) {
    throw new FetchFailure(
      `dreamgame paging ${totalItems} items in ${totalPages} pages, not pages of ${PAGE_SIZE}`,
      true,
    );
  }
  if (paging.PageNumber !== page)
    throw new FetchFailure(`dreamgame page ${page} answered as another page`, true);
  if (model.Products.length > PAGE_SIZE)
    throw new FetchFailure(`dreamgame page with ${model.Products.length} products`, true);
  if (model.Products.length === 0 && page <= totalPages)
    throw new FetchFailure(`dreamgame page ${page} empty in a listing of ${totalItems}`, true);

  const offers = new Map<string, Offer>();
  const rejected: ParseResult["rejected"] = [];
  for (const raw of model.Products) {
    const parsed = parseProduct(isRecord(raw) ? raw : {}, region);
    if ("reason" in parsed) rejected.push(parsed);
    else if (!offers.has(parsed.productId)) offers.set(parsed.productId, parsed);
  }
  const next =
    page === 1
      ? Array.from({ length: Math.max(0, totalPages - 1) }, (_, index) =>
          pageEntry(region, sweep, index + 2),
        )
      : [];
  if (model.Products.length === 0)
    return { offers: [], rejected: [], next: [], confirmedEmpty: true };
  return { offers: [...offers.values()], rejected, total: totalItems, next };
}
