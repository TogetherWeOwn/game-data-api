import type { ListingParse, Offer, OfferMeta, PlanEntry, Region } from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import { ZOOM_PRODUCT_ID } from "./plan";

/** Every product card in a list response, however the page nests its sections. */
function cards(value: unknown, found: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) for (const item of value) cards(item, found);
  else if (isRecord(value)) {
    // A card is anything with a slug and a price; a card missing its other fields is rejected by
    // zoomOffer instead of being skipped unseen.
    if (typeof value.slug === "string" && "price" in value) found.push(value);
    else for (const item of Object.values(value)) cards(item, found);
  }
  return found;
}

/**
 * One product card (`price`, `onsale`, `sale_price`, `free`, `sales_allowed`) as an offer, or why
 * not. Off sale, `sale_price` is a placeholder (0 at 100%) and is ignored. The store names no sale
 * end.
 */
export function zoomOffer(card: Record<string, unknown>, region: Region): Offer | string {
  const productId = String(card.slug);
  const meta: OfferMeta = { title: typeof card.name === "string" ? card.name.trim() : undefined, slug: productId };
  if (card.sales_allowed === false) return { productId, status: "unavailable", meta };
  if (card.free === true || card.coming_soon === true) return { productId, status: "no_price", meta };
  if (typeof card.price !== "number" || card.price <= 0) return "missing price";
  // The flag decides which price is charged, so anything but a boolean is unreadable.
  if (typeof card.onsale !== "boolean") return "unreadable sale flag";
  if (!card.onsale) return pricedOffer(productId, region.currency, card.price, null, meta);
  if (typeof card.sale_price !== "number" || card.sale_price <= 0) return "missing sale price";
  return pricedOffer(productId, region.currency, card.price, { major: card.sale_price }, meta);
}

/** One public list page. A product on several sections of the page counts once. */
export function parseZoomList(body: string, region: Region, entry: PlanEntry): ListingParse {
  const json = parseJson(body);
  if (json === undefined) return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable list" }] };
  // Every list held products on 2026-12-03 (36 to 276). One without any is an error answer
  // ({"error": …}), which must not count as a successful read that clears the list's products.
  const found = cards(json);
  if (found.length === 0) return { offers: [], rejected: [{ productId: entry.key, reason: "list without products" }] };
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const seen = new Set<string>();
  for (const card of found) {
    const productId = String(card.slug);
    if (!ZOOM_PRODUCT_ID.test(productId) || seen.has(productId)) continue;
    seen.add(productId);
    const offer = zoomOffer(card, region);
    if (typeof offer === "string") rejected.push({ productId, reason: offer });
    else offers.push(offer);
  }
  return { offers, rejected };
}

/** The product read's own card (`product`). */
export function parseZoomProduct(body: string, region: Region): Offer | string {
  const json = parseJson(body);
  if (!isRecord(json) || !isRecord(json.product)) return "unreadable product";
  return zoomOffer(json.product, region);
}
