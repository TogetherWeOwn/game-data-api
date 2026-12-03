import type { Offer, OfferMeta, ParseResult, PlanEntry, Region } from "../../prices/types";
import { balancedObject, editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import { DREAMGAME_PRODUCT_ID, pageEntry, type SweepKind } from "./plan";

/** More pages than this is not the store's catalog (2,218 games are 93 pages). */
const MAX_PAGES = 500;

const DLC = /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion)\b/i;
const BUNDLE = /\b(?:Bundle|Collection)\b/i;

/** The page's `this.Model = {…}` object, or null when the page has none (an error or interstitial page). */
export function pageModel(html: string): Record<string, unknown> | null {
  const marker = /this\.Model\s*=\s*\{/.exec(html);
  if (marker === null) return null;
  const text = balancedObject(html, marker.index + marker[0].length - 1);
  const model = text === null ? undefined : parseJson(text);
  return isRecord(model) ? model : null;
}

/** "$1,299.99" → 1299.99 in the listing's currency, which must be US dollars; null otherwise. */
function dollars(text: unknown): number | null {
  const match = typeof text === "string" ? /^\$([0-9][0-9,]*(?:\.[0-9]{1,2})?)$/.exec(text.trim()) : null;
  return match === null ? null : Number(match[1].replace(/,/g, ""));
}

/** The one Steam app id a product's description shows images of; none when it shows several. */
function steamAppId(description: unknown): string | undefined {
  if (typeof description !== "string") return undefined;
  const ids = new Set([...description.matchAll(/steam\/apps\/([1-9][0-9]{0,9})\//g)].map((match) => match[1]));
  return ids.size === 1 ? [...ids][0] : undefined;
}

function parseProduct(product: Record<string, unknown>, region: Region): Offer | { productId: string; reason: string } {
  const productId = typeof product.Id === "string" ? product.Id : "";
  if (!DREAMGAME_PRODUCT_ID.test(productId)) return { productId: productId.slice(0, 100) || "?", reason: "bad_id" };
  const title = typeof product.Name === "string" ? product.Name.trim().slice(0, 512) : "";
  const meta: OfferMeta = { kind: DLC.test(title) ? "dlc" : BUNDLE.test(title) ? "bundle" : "game" };
  if (title) meta.title = title;
  if (typeof product.SeName === "string" && /^[\w-]{1,200}$/.test(product.SeName)) meta.slug = product.SeName;
  const edition = title ? editionFromTitle(title) : undefined;
  if (edition) meta.edition = edition;
  const steam = steamAppId(product.FullDescription);
  if (steam) meta.steamAppId = steam;

  const price = isRecord(product.ProductPrice) ? product.ProductPrice : null;
  if (price === null) return { productId, reason: "no_price_block" };
  if (price.DisableBuyButton === true) return { productId, status: "unavailable", meta };
  const final = price.PriceValue;
  const old = price.OldPriceValue;
  if (typeof final !== "number" || (old !== null && typeof old !== "number")) return { productId, reason: "non_numeric_price" };
  // The shown price must be dollars and say the same amount: a session in another currency would not.
  if (dollars(price.Price) !== final) return { productId, reason: "currency_mismatch" };
  if (final <= 0) return { productId, status: "no_price", meta };
  const discounted = typeof old === "number" && old > final;
  if (discounted && dollars(price.OldPrice) !== old) return { productId, reason: "currency_mismatch" };
  // No sale end is published (`EndTime` is always null).
  const offer = pricedOffer(productId, region.currency, discounted ? old : final, discounted ? { major: final } : null, meta);
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

/**
 * Reads one listing page. Page 1 reports the listing's page count, and its `next` is every
 * further page. A page without its model is an error, not an empty listing.
 */
export function parseListingPage(html: string, region: Region, sweep: SweepKind, page: number): ParseResult & { total: number; next: PlanEntry[] } {
  const model = pageModel(html);
  const paging = model !== null && isRecord(model.PagingFilteringContext) ? model.PagingFilteringContext : null;
  if (model === null || paging === null || !Array.isArray(model.Products)) throw new Error("dreamgame page without its catalog model");
  const totalItems = paging.TotalItems;
  const totalPages = paging.TotalPages;
  if (typeof totalItems !== "number" || typeof totalPages !== "number" || !Number.isSafeInteger(totalPages) || totalPages > MAX_PAGES) {
    throw new Error("dreamgame page without a page count");
  }
  if (paging.PageNumber !== page) throw new Error(`dreamgame page ${page} answered as page ${String(paging.PageNumber)}`);

  const offers = new Map<string, Offer>();
  const rejected: ParseResult["rejected"] = [];
  for (const raw of model.Products) {
    const parsed = parseProduct(isRecord(raw) ? raw : {}, region);
    if ("reason" in parsed) rejected.push(parsed);
    else if (!offers.has(parsed.productId)) offers.set(parsed.productId, parsed);
  }
  const next = page === 1 ? Array.from({ length: Math.max(0, totalPages - 1) }, (_, index) => pageEntry(region, sweep, index + 2)) : [];
  return { offers: [...offers.values()], rejected, total: totalItems, next };
}
