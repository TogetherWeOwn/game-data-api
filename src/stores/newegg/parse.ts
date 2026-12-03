import type { ListingParse, Offer, OfferMeta, Region, ResponseClass } from "../../prices/types";
import type { PlanEntry } from "../../prices/types";
import { editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import { NEWEGG_MAX_PAGES, NEWEGG_PAGE_SIZE, NEWEGG_PARTITIONS, NEWEGG_PRODUCT_ID, neweggPageEntry, neweggPageOf } from "./plan";

/*
 * A search page embeds its results as `window.__initialState__ = { TotalItemCount, Products: [
 *   { ItemCell: { Item: "32-886-136", Description: { Title }, UnitCost, FinalPrice, Instock,
 *     Seller: { SellerName } } } ] }</script>`. `UnitCost` is the regular price and `FinalPrice` the
 * price now (UnitCost less any instant saving), in USD. Promo-code savings are not applied. No sale
 * end is published.
 */

/** The page's embedded search state, or null when the page has none (a block or error page). */
export function neweggState(html: string): Record<string, unknown> | null {
  // The page also reads the state elsewhere (`var state=window.__initialState__;`): find the assignment.
  const assignment = /window\.__initialState__\s*=\s*\{/.exec(html);
  if (assignment === null) return null;
  const open = assignment.index + assignment[0].length - 1;
  const end = html.indexOf("</script>", open);
  if (end === -1) return null;
  const state = parseJson(html.slice(open, end).trim().replace(/;$/, ""));
  return isRecord(state) ? state : null;
}

/** "Hogwarts Legacy - PC [Steam Game Code]" → "Hogwarts Legacy". */
export function neweggTitle(title: string): string {
  return title
    .replace(/\s*\[[^\]]*\]\s*$/, "")
    .replace(/\s+-\s+(?:PC|Windows(?: 10| 11)?|Mac|Xbox[^-]*|Steam|Epic)(?:\s*\/\s*[^-]+)?\s*$/i, "")
    .trim();
}

function parseItem(cell: Record<string, unknown>, region: Region, kind: OfferMeta["kind"]): Offer | { productId: string; reason: string } | null {
  const productId = typeof cell.Item === "string" ? cell.Item : "";
  if (!NEWEGG_PRODUCT_ID.test(productId)) return { productId: productId || "(missing id)", reason: "bad_id" };
  // Sold by Newegg only: a marketplace seller's listing is not the store's own offer.
  if (isRecord(cell.Seller) && typeof cell.Seller.SellerName === "string" && cell.Seller.SellerName !== "") return null;
  const description = isRecord(cell.Description) ? cell.Description : {};
  if (typeof description.Title !== "string" || description.Title.trim() === "") return { productId, reason: "missing_title" };
  const title = neweggTitle(description.Title);
  const edition = kind === "game" ? editionFromTitle(title) : undefined;
  const meta: OfferMeta = { title, kind: edition === undefined ? kind : "edition", ...(edition && { edition }) };
  if (cell.Instock === false || cell.Active === "0") return { productId, status: "unavailable", meta };
  const { UnitCost: regular, FinalPrice: now } = cell;
  if (typeof regular !== "number" || typeof now !== "number" || !(regular > 0) || now < 0) return { productId, reason: "bad_price" };
  const offer = pricedOffer(productId, region.currency, regular, now === regular ? null : { major: now }, meta);
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

/** One search page; `kind` is the partition's product kind. */
export function parseNeweggPage(html: string, region: Region, kind: OfferMeta["kind"]): ListingParse & { total: number } {
  const state = neweggState(html);
  if (state === null || !Array.isArray(state.Products) || typeof state.TotalItemCount !== "number") {
    throw new Error("newegg page without search state");
  }
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const product of state.Products) {
    // Newegg's own combos (several items sold together) carry a ComboCell and no item price.
    if (isRecord(product) && product.ItemCell == null && (product.IsCombo === true || isRecord(product.ComboCell))) continue;
    const cell = isRecord(product) && isRecord(product.ItemCell) ? product.ItemCell : null;
    const parsed = cell === null ? { productId: "(no item cell)", reason: "bad_entry" } : parseItem(cell, region, kind);
    if (parsed === null || seen.has(parsed.productId)) continue;
    seen.add(parsed.productId);
    if ("reason" in parsed) rejected.push(parsed);
    else offers.push(parsed);
  }
  return { offers, rejected, total: state.TotalItemCount };
}

/** A partition page; page 1 plans the partition's other pages from its total. */
export function parseNeweggListing(html: string, region: Region, entry: PlanEntry): ListingParse {
  const at = neweggPageOf(entry.key);
  if (at === null) throw new Error(`not a newegg listing key: ${entry.key}`);
  const parsed = parseNeweggPage(html, region, NEWEGG_PARTITIONS[at.partition].kind);
  if (at.page !== 1) return parsed;
  const pages = Math.min(NEWEGG_MAX_PAGES, Math.ceil(parsed.total / NEWEGG_PAGE_SIZE));
  return { ...parsed, next: Array.from({ length: Math.max(0, pages - 1) }, (_, index) => neweggPageEntry(region, at.partition, index + 2)) };
}

/** A challenge or a page without search state is a block; a missing page is empty. */
export function classifyNewegg(response: { status: number; location: string | null; body: string }): ResponseClass {
  if ([403, 429, 503].includes(response.status) || (response.status >= 300 && response.status < 400)) return "blocked";
  if (/<title>\s*(?:Are you a human|Just a moment|Access Denied)/i.test(response.body) || /\bcf-chl-|captcha/i.test(response.body.slice(0, 20_000))) return "blocked";
  if (response.status === 404 || response.status === 410) return "empty";
  if (response.status !== 200) return "broken";
  return /window\.__initialState__\s*=\s*\{/.test(response.body) ? "ok" : "broken";
}
