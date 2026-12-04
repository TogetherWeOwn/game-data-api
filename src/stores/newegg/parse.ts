import { FetchFailure } from "../../prices/types";
import type { ListingParse, Offer, OfferMeta, Region, ResponseClass } from "../../prices/types";
import type { PlanEntry } from "../../prices/types";
import { editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import {
  NEWEGG_DEPARTMENT_NVALUE, NEWEGG_MAX_PAGES, NEWEGG_PAGE_SIZE, NEWEGG_PARTITIONS, NEWEGG_PRODUCT_ID, NEWEGG_SOLD_BY_NEWEGG_NVALUE,
  neweggPageEntry, neweggPageOf,
} from "./plan";

/*
 * A search page embeds its results as `window.__initialState__ = { TotalItemCount, Products: [
 *   { ItemCell: { Item: "32-886-136", Description: { Title }, UnitCost, FinalPrice, Instock,
 *     Seller: { SellerId, SellerName } } } ], ToolBar: [{ NValue }], Breadcrumbs: [{ NValue }] }</script>`.
 * ToolBar lists the selected facets and Breadcrumbs the department; the page number is only in the
 * canonical link (`page=N`, absent on page 1), and a page past the end is served as the last page. `UnitCost` is the regular price and `FinalPrice` the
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
  // Sold by Newegg only: a marketplace seller's listing is not the store's own offer.
  if (isRecord(cell.Seller) && [cell.Seller.SellerId, cell.Seller.SellerName].some((value) => typeof value === "string" && value !== "")) return null;
  const productId = typeof cell.Item === "string" ? cell.Item : "";
  if (!NEWEGG_PRODUCT_ID.test(productId)) return { productId: productId || "(missing id)", reason: "bad_id" };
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

/** What a search page must show: the selected facets besides the department, and the page. */
export interface NeweggExpectation {
  facets: readonly number[];
  page: number;
}

function nValues(list: unknown): number[] {
  return Array.isArray(list) ? list.flatMap((entry) => (isRecord(entry) && typeof entry.NValue === "number" ? [entry.NValue] : [])) : [];
}

/** The page the canonical link names (page 1 has no `page` parameter), or null without one. */
function canonicalPage(html: string): number | null {
  const link = /<link rel="canonical" href="([^"]*)"/.exec(html);
  if (link === null) return null;
  const page = /[?&;]page=([0-9]+)/.exec(link[1]);
  return page === null ? 1 : Number(page[1]);
}

/**
 * One search page; `kind` is the partition's product kind. Throws unless the page is the requested
 * one: the "Downloadable Games" department, "Sold by Newegg" plus exactly the expected facets, and
 * the expected page number. `total` is for planning only and stays out of the runner's parse.
 */
export function parseNeweggPage(html: string, region: Region, kind: OfferMeta["kind"], expected: NeweggExpectation): ListingParse & { total: number } {
  const state = neweggState(html);
  if (state === null || !Array.isArray(state.Products) || typeof state.TotalItemCount !== "number") {
    throw new FetchFailure("broken_newegg_no_search_state", false);
  }
  const want = [NEWEGG_SOLD_BY_NEWEGG_NVALUE, ...expected.facets].sort((a, b) => a - b).join(",");
  const got = nValues(state.ToolBar).sort((a, b) => a - b).join(",");
  if (got !== want) throw new FetchFailure(`broken_newegg_facets_${got}_expected_${want}`, false);
  if (nValues(state.Breadcrumbs).at(-1) !== NEWEGG_DEPARTMENT_NVALUE) throw new FetchFailure("broken_newegg_department", false);
  const total = state.TotalItemCount;
  const pastEnd = total <= (expected.page - 1) * NEWEGG_PAGE_SIZE;
  const page = canonicalPage(html);
  if (page !== expected.page) {
    // The partition shrank after page 1 planned this page: Newegg serves its last page instead.
    if (page !== null && page < expected.page && pastEnd) return { offers: [], rejected: [], total };
    throw new FetchFailure(`broken_newegg_page_${page ?? "unknown"}_expected_${expected.page}`, false);
  }
  // An empty result list where the total says products remain is a broken page, not the end.
  if (state.Products.length === 0 && !pastEnd) throw new FetchFailure(`broken_newegg_empty_page_of_${total}`, false);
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
  return { offers, rejected, total };
}

/**
 * A partition page; page 1 plans the partition's other pages from its total. The total is not
 * returned: a page whose rows were all skipped (combos, marketplace) is not an empty page.
 */
export function parseNeweggListing(html: string, region: Region, entry: PlanEntry): ListingParse {
  const at = neweggPageOf(entry.key);
  if (at === null) throw new Error(`not a newegg listing key: ${entry.key}`);
  const partition = NEWEGG_PARTITIONS[at.partition];
  const { offers, rejected, total } = parseNeweggPage(html, region, partition.kind, { facets: [Number(partition.facet)], page: at.page });
  const parsed: ListingParse = { offers, rejected };
  if (offers.length === 0 && rejected.length === 0) parsed.confirmedEmpty = true;
  if (at.page !== 1) return parsed;
  const pages = Math.min(NEWEGG_MAX_PAGES, Math.ceil(total / NEWEGG_PAGE_SIZE));
  const next = Array.from({ length: Math.max(0, pages - 1) }, (_, index) => neweggPageEntry(region, at.partition, index + 2));
  return { ...parsed, ...(next.length > 0 && { next }) };
}

/** A challenge is a block; any other answer without search state (404s included) is broken. */
export function classifyNewegg(response: { status: number; location: string | null; body: string }): ResponseClass {
  if ([403, 429, 503].includes(response.status) || (response.status >= 300 && response.status < 400)) return "blocked";
  if (/<title>\s*(?:Are you a human|Just a moment|Access Denied)/i.test(response.body) || /\bcf-chl-|captcha/i.test(response.body.slice(0, 20_000))) return "blocked";
  if (response.status !== 200) return "broken";
  return /window\.__initialState__\s*=\s*\{/.test(response.body) ? "ok" : "broken";
}
