import { FetchFailure, type ListingParse, type Offer, type OfferMeta, type PlanEntry, type Region } from "../../prices/types";
import { decodeXmlText, editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import { GAMERSGATE_MAX_PAGES, GAMERSGATE_PAGE_SIZE, GAMERSGATE_PRODUCT_ID, gamersgatePageEntry, gamersgatePageOf } from "./plan";

/*
 * GET /api/games/?page=N&per_page=90&sort=alphabetically (and /api/offers/, the same shape)
 *   → { number_of_pages, page_number, catalog: [{ id, sku, name, link: "/product/<slug>/",
 *       raw_price: "1.00", price: "$ 1.00", baseprice: "$ 9.99", currency_code: "USD",
 *       discount_percent, labels: { dlc?, discount?, preorder? }, is_available }] }
 * `raw_price` is the price now and `baseprice` the regular price (a display string). Neither the
 * listing nor the product page publishes a sale end, so sales are written without one and the HOT
 * sweep bounds how long an ended sale shows.
 */

const SLUG = /^\/product\/([a-z0-9][a-z0-9-]{0,199})\/$/;
const DECIMAL = /^[0-9]{1,6}(?:\.[0-9]{1,2})?$/;
const BUNDLE = /\b(?:Bundle|Collection|Pack)\b/i;

/** `"$ 9.99"`, `"&#36; 1,299.00"` → 9.99 / 1299, or null. */
export function displayAmount(text: string, symbol: string): number | null {
  const decoded = decodeXmlText(text).replace(/\s+/g, " ").trim();
  if (!decoded.startsWith(symbol)) return null;
  const amount = decoded.slice(symbol.length).trim().replaceAll(",", "");
  return DECIMAL.test(amount) ? Number(amount) : null;
}

const SYMBOLS: Readonly<Record<string, string>> = { USD: "$" };

function parseProduct(item: Record<string, unknown>, region: Region): Offer | { productId: string; reason: string } {
  const productId = typeof item.id === "number" && Number.isSafeInteger(item.id) ? String(item.id) : "";
  if (!GAMERSGATE_PRODUCT_ID.test(productId)) return { productId: productId || "(missing id)", reason: "bad_id" };
  if (typeof item.name !== "string" || item.name.trim() === "") return { productId, reason: "missing_title" };
  const title = decodeXmlText(item.name).trim();
  const labels = isRecord(item.labels) ? item.labels : {};
  const slug = typeof item.link === "string" ? SLUG.exec(item.link)?.[1] : undefined;
  const edition = editionFromTitle(title);
  const kind: OfferMeta["kind"] = "dlc" in labels ? "dlc" : BUNDLE.test(title) ? "bundle" : edition !== undefined ? "edition" : "game";
  const meta: OfferMeta = { title, kind, ...(kind === "edition" && { edition }), ...(slug && { slug }) };
  if (item.is_available === false) return { productId, status: "unavailable", meta };
  if (item.currency_code !== region.currency) return { productId, reason: `currency_${String(item.currency_code)}` };
  const symbol = SYMBOLS[region.currency];
  const now = typeof item.raw_price === "string" && DECIMAL.test(item.raw_price) ? Number(item.raw_price) : null;
  const regular = typeof item.baseprice === "string" ? displayAmount(item.baseprice, symbol) : null;
  if (now === null) return { productId, reason: `bad_price_${JSON.stringify(item.raw_price)}` };
  if (regular === null) return { productId, reason: `bad_baseprice_${JSON.stringify(item.baseprice)}` };
  // The display price must say what raw_price says: a mismatch means a field changed meaning.
  if (typeof item.price !== "string" || displayAmount(item.price, symbol) !== now) return { productId, reason: "price_mismatch" };
  const offer = pricedOffer(productId, region.currency, regular, now === regular ? null : { major: now }, meta);
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

/** One catalog page. Throws when the body is not one (an error or challenge page, a changed API). */
export function parseGamersgatePage(body: string, region: Region): ListingParse & { page: number; pages: number } {
  const page = parseJson(body);
  if (page === undefined) throw new FetchFailure("gamersgate: invalid JSON", false);
  if (!isRecord(page) || !Array.isArray(page.catalog)) {
    throw new FetchFailure("broken_gamersgate:not_listing", false);
  }
  if (page.catalog.length > GAMERSGATE_PAGE_SIZE) throw new FetchFailure("broken_gamersgate:oversized_page", false);
  const pages = page.number_of_pages;
  if (typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 0 || pages > GAMERSGATE_MAX_PAGES ||
      (pages === 0 && page.catalog.length > 0)) {
    throw new FetchFailure("broken_gamersgate:page_count", false);
  }
  // The API echoes the page it served as a string ("1").
  const served = typeof page.page_number === "string" || typeof page.page_number === "number" ? Number(page.page_number) : Number.NaN;
  if (!Number.isSafeInteger(served) || served < 1) throw new FetchFailure("broken_gamersgate:wrong_page", false);
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const item of page.catalog) {
    const parsed = isRecord(item) ? parseProduct(item, region) : { productId: "(not an object)", reason: "bad_entry" };
    if (seen.has(parsed.productId)) continue;
    seen.add(parsed.productId);
    if ("reason" in parsed) rejected.push(parsed);
    else offers.push(parsed);
  }
  return { offers, rejected, page: served, pages };
}

/**
 * A catalog page and, while the reported page count says there are more, the next one. Pages are
 * chained rather than all planned from page 1, so the collector never holds a sweep's worth of
 * 30-minute tickets at once; an empty later page (the catalog shrank mid-sweep) ends the chain.
 */
export function parseGamersgateListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const { region: code, sweep, page } = gamersgatePageOf(entry.key);
  if (code !== region.code) throw new Error(`gamersgate entry ${entry.key} read for region ${region.code}`);
  const { page: served, pages, ...parsed } = parseGamersgatePage(body, region);
  const entries = parsed.offers.length + parsed.rejected.length;
  // An API that ignored the page number would serve page 1 under every later page's key.
  // Past the last page (the listing shrank mid-sweep) a store may serve its last page: the chain ends.
  if (page > pages && page > 1 && (served === pages || entries === 0)) {
    return { offers: [], rejected: [], next: [], confirmedEmpty: true };
  }
  if (served !== page) throw new FetchFailure("broken_gamersgate:wrong_page", false);
  if (page > pages && entries > 0) throw new FetchFailure("broken_gamersgate:page_count", false);
  const next = page < pages && entries > 0 ? [gamersgatePageEntry(region, sweep, page + 1)] : [];
  // Page 1 reports a total, so an empty first page of a non-empty catalog is a block signal. A later
  // page reports none: the catalog can shrink by a page while a sweep reads it.
  return { ...parsed, ...(page === 1 && { total: pages * GAMERSGATE_PAGE_SIZE }), next };
}
