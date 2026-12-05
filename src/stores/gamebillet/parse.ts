import { majorToMinor } from "../../prices/money";
import { FetchFailure, type ListingParse, type Offer, type OfferMeta, type ParseResult, type PlanEntry, type Region } from "../../prices/types";
import { decodeXmlText, editionFromTitle, pricedOffer } from "../shared";
import { GAMEBILLET_MAX_PAGES, GAMEBILLET_PAGE_SIZE, GAMEBILLET_PRODUCT_ID, gamebilletPageEntry, gamebilletPageOf } from "./plan";

/*
 * Listing page (`/allproducts?orderby=5&pagenumber=N`, nopCommerce), as the home line's browser
 * renders it:
 *   <div class="total-pages">1 / 361</div>
 *   <div class="grid-item grid-item--card clearfix">
 *     <a href="/<slug>" title="Show details for <title>" …>
 *     … <a href="#" class="btn …" onclick="AjaxCart.addproducttocart_catalog('/addproducttocart/catalog/<id>/1/1');…">Sale 92%</a> <span>$4.21</span>
 * A card shows the price now and the discount percent ("Sold Out" instead when it cannot be bought),
 * never the regular price or the sale end, so the listing is a change signal only. The product page
 * (`/<slug>`) has both:
 *   <span class="activate-product">…ACTIVATES IN US</span>
 *   <div class="buy-block …"> … id="add-to-cart-button-<id>" …>Add to cart <ins>-92%</ins></a> <span>$4.21</span>
 *     … <del class="buy-timer-sale">$49.99</del>
 *   <script> ConvertUTCTimeToLocalTime('12/03/2026 18:00:00 UTC'); …   (a timed sale's end, in UTC)
 */

const CARD_START = /<div class="grid-item grid-item--card[^"]*">/g;
const CARD_LINK = /<a href="\/([^"/?#]{1,600})" title="Show details for ([^"]*)"/;
const CARD_BUY = /addproducttocart\/catalog\/[0-9]+\/[^>]*>\s*([^<]*?)\s*<\/a>\s*(?:<span>\s*([^<]*?)\s*<\/span>)?/;
const TOTAL_PAGES = /<div class="total-pages">\s*([0-9]+)\s*\/\s*([0-9]+)\s*<\/div>/;
const SALE = /^Sale\s+([0-9]{1,3})\s*%$/i;
const SOLD_OUT = /^Sold\s*Out$/i;
const BUY_NOW = /^Buy\s*Now$/i;

const DLC = /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion|Add-?on|Costume Pack|Skin Pack)\b/i;
const BUNDLE = /\b(?:Bundle|Collection|Franchise Pack)\b/i;
const SYMBOLS: Readonly<Record<string, string>> = { USD: "$" };

/** Kind and edition from the title: the store marks neither in its markup. */
export function gamebilletMeta(title: string, slug?: string): OfferMeta {
  const meta: OfferMeta = { title, ...(slug && { slug }) };
  if (DLC.test(title)) return { ...meta, kind: "dlc" };
  if (BUNDLE.test(title)) return { ...meta, kind: "bundle" };
  const edition = editionFromTitle(title);
  return edition === undefined ? { ...meta, kind: "game" } : { ...meta, kind: "edition", edition };
}

/** `$4.21`, `$1,299.00` → 4.21 / 1299 (major units), or null when it is not `currency`. */
export function gamebilletAmount(text: string, currency: string): number | null {
  const decoded = decodeXmlText(text).replace(/\s+/g, "");
  const symbol = SYMBOLS[currency];
  if (symbol === undefined || !decoded.startsWith(symbol)) return null;
  const amount = decoded.slice(symbol.length).replaceAll(",", "");
  return /^[0-9]{1,6}(?:\.[0-9]{1,2})?$/.test(amount) ? Number(amount) : null;
}

function parseCard(card: string, region: Region): Offer | { productId: string; reason: string } {
  const link = CARD_LINK.exec(card);
  if (link === null) return { productId: "(missing link)", reason: "no_product_link" };
  const productId = link[1];
  if (!GAMEBILLET_PRODUCT_ID.test(productId)) return { productId, reason: "bad_slug" };
  const title = decodeXmlText(link[2]).trim();
  if (title === "") return { productId, reason: "missing_title" };
  const meta = gamebilletMeta(title, productId);
  const buy = CARD_BUY.exec(card);
  if (buy === null) return { productId, status: "no_price", meta };
  const label = decodeXmlText(buy[1]).trim();
  if (SOLD_OUT.test(label)) return { productId, status: "unavailable", meta };
  const sale = SALE.exec(label);
  // Only the labels the store uses: a new one (a changed badge) is rejected, not read as full price.
  if (sale === null && !BUY_NOW.test(label)) return { productId, reason: `label_${label.slice(0, 40)}` };
  if (buy[2] === undefined) return { productId, status: "no_price", meta };
  const now = gamebilletAmount(buy[2], region.currency);
  const finalMinor = now === null ? null : majorToMinor(now, region.currency);
  if (finalMinor === null) return { productId, reason: `price_${buy[2]}` };
  // A change signal only, never written: a card shows neither the regular price nor where the key
  // activates, so the product page supplies both.
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: finalMinor,
    finalMinor,
    discountPercent: sale === null ? 0 : Number(sale[1]),
    meta,
  };
}

/** One listing page. Throws when the body is not a listing page (a challenge, a changed layout). */
export function parseGamebilletPage(html: string, region: Region): ListingParse & { page: number; pages: number } {
  const total = TOTAL_PAGES.exec(html);
  const starts = [...html.matchAll(CARD_START)].map((match) => match.index);
  // An empty listing has no pager; anything else without one is not a listing page.
  if (total === null && starts.length > 0) throw new FetchFailure("broken_gamebillet:missing_pager", false);
  if (total === null && !/class="catalog-page/.test(html)) throw new FetchFailure("broken_gamebillet:not_listing", false);
  if (starts.length > GAMEBILLET_PAGE_SIZE) throw new FetchFailure("broken_gamebillet:oversized_page", false);
  const page = total === null ? 1 : Number(total[1]);
  const pages = total === null ? 0 : Number(total[2]);
  if (pages > GAMEBILLET_MAX_PAGES || (pages === 0 && starts.length > 0)) {
    throw new FetchFailure("broken_gamebillet:page_count", false);
  }
  if (!Number.isSafeInteger(page) || page < 1) throw new FetchFailure("broken_gamebillet:wrong_page", false);
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  starts.forEach((start, index) => {
    const parsed = parseCard(html.slice(start, starts[index + 1] ?? html.length), region);
    if (seen.has(parsed.productId)) return;
    seen.add(parsed.productId);
    if ("reason" in parsed) rejected.push(parsed);
    else offers.push(parsed);
  });
  return { offers, rejected, page, pages };
}

/**
 * A listing page and, while the pager says there are more, the next one. Pages are read one after
 * another (as WinGameStore's are), so a relay adds one listing page and at most a few product
 * reads to the collector's queue and no 30-minute ticket waits behind a whole sweep. Only page 1
 * reports a total; an empty later page (the listing shrank mid-sweep) ends the chain. Every card is
 * a change signal: off sale or not, only the product page shows where the key activates.
 */
export function parseGamebilletListing(html: string, region: Region, entry: PlanEntry): ListingParse {
  const { region: code, sweep, page } = gamebilletPageOf(entry.key);
  if (code !== region.code) throw new Error(`gamebillet entry ${entry.key} read for region ${region.code}`);
  const { page: shown, pages, ...parsed } = parseGamebilletPage(html, region);
  // A store that ignored the page number would serve page 1 under every later page's key.
  // Past the last page (the listing shrank mid-sweep) a store may serve its last page: the chain ends.
  const entries = parsed.offers.length + parsed.rejected.length;
  if (page > pages && page > 1 && (shown === pages || entries === 0)) {
    return { offers: [], rejected: [], next: [], confirmedEmpty: true };
  }
  if (shown !== page) throw new FetchFailure("broken_gamebillet:wrong_page", false);
  if (page > pages && entries > 0) throw new FetchFailure("broken_gamebillet:page_count", false);
  const next = page < pages && entries > 0 ? [gamebilletPageEntry(region, sweep, page + 1)] : [];
  return { ...parsed, ...(page === 1 && { total: pages * GAMEBILLET_PAGE_SIZE }), next };
}

const TITLE = /<title>([^<]*)<\/title>/;
const ACTIVATES = /<span class="activate-product">(?:<[^>]*>|\s)*ACTIVATES IN ([^<]*?)\s*<\/span>/i;
const BUY_BUTTON = /id="add-to-cart-button-[0-9]+"[^>]*>([^<]*?)(?:<ins>\s*-([0-9]{1,3})\s*%\s*<\/ins>)?\s*<\/a>\s*<span>\s*([^<]*?)\s*<\/span>/;
const WAS = /<del\b[^>]*>\s*([^<]*?)\s*<\/del>/;
const SALE_END = /ConvertUTCTimeToLocalTime\('([0-9]{2})\/([0-9]{2})\/([0-9]{4}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) UTC'\)/;

/** The index just past the `</div>` that closes the `<div` at `start`, or null when it never closes. */
function divEnd(html: string, start: number): number | null {
  const tags = /<div\b|<\/div>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let match = tags.exec(html); match !== null; match = tags.exec(html)) {
    depth += match[0] === "</div>" ? -1 : 1;
    if (depth === 0) return match.index + match[0].length;
  }
  return null;
}

/** The sale end the page's countdown script is given (`MM/DD/YYYY HH:mm:ss UTC`), epoch ms, or null. */
export function gamebilletSaleEnd(block: string): number | null {
  const match = SALE_END.exec(block);
  if (match === null) return null;
  const [, month, day, year, hour, minute, second] = match.map(Number);
  const at = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(at);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day &&
    check.getUTCHours() === hour && check.getUTCMinutes() === minute && check.getUTCSeconds() === second ? at : null;
}

/**
 * A product page: the written price. The activation region must be the US; the add-to-cart
 * button's price is the price now, the struck-through price the regular one, and the countdown
 * script's UTC time a timed sale's end. Only timed sales show a regular price: an untimed discount
 * (a standing -15% or -17%, about 4 in 10 discounted products on 2026-12-03) publishes only the
 * price now and the percent, so it is rejected rather than written with a guessed regular price.
 */
export function parseGamebilletProduct(html: string, region: Region, entry: PlanEntry): ParseResult {
  const productId = /:product:(.+)$/.exec(entry.key)?.[1] ?? entry.key;
  const fail = (reason: string): ParseResult => ({ offers: [], rejected: [{ productId, reason }] });
  const title = TITLE.exec(html);
  if (title === null || decodeXmlText(title[1]).trim() === "") return fail("missing_title");
  const meta = gamebilletMeta(decodeXmlText(title[1]).trim(), productId);
  const blockStart = html.indexOf('<div class="buy-block');
  if (blockStart === -1) return fail("no buy block");
  // The buy block itself, and the countdown script when it follows the block directly: never the
  // page's other products, whose prices come later.
  const blockEnd = divEnd(html, blockStart);
  if (blockEnd === null) return fail("unclosed buy block");
  const block = html.slice(blockStart, blockEnd);
  const activates = ACTIVATES.exec(html);
  if (activates !== null && !/\bUS\b/.test(activates[1])) return { offers: [{ productId, status: "unavailable", meta }], rejected: [] };
  const button = BUY_BUTTON.exec(block);
  if (button === null) {
    return /Sold\s*Out|Out of stock/i.test(block) ? { offers: [{ productId, status: "unavailable", meta }], rejected: [] } : fail("no add-to-cart price");
  }
  // A product that cannot be bought keeps its button, disabled and labelled "Sold Out".
  if (/Sold\s*Out/i.test(button[1])) return { offers: [{ productId, status: "unavailable", meta }], rejected: [] };
  if (activates === null) return fail("no activation region");
  const now = gamebilletAmount(button[3], region.currency);
  if (now === null) return fail(`price ${JSON.stringify(button[3])}`);
  const was = WAS.exec(block);
  const regular = was === null ? now : gamebilletAmount(was[1], region.currency);
  if (regular === null) return fail(`regular price ${JSON.stringify(was?.[1])}`);
  if (button[2] !== undefined && Number(button[2]) > 0 && was === null) return fail("discount without a regular price");
  const script = /^\s*<script(?=[\t\n\f\r />])[^>]*>([\s\S]*?)<\/script(?:[\t\n\f\r /][^>]*)?>/i.exec(html.slice(blockEnd));
  const endsAt = gamebilletSaleEnd(block) ?? gamebilletSaleEnd(script?.[1] ?? "");
  // A running countdown whose end cannot be read is a changed page, not an untimed sale.
  if (regular !== now && endsAt === null && /class="countdown-timer\b/.test(block)) return fail("countdown without a readable end");
  const priced = pricedOffer(productId, region.currency, regular, regular === now ? null : { major: now, endsAt }, meta);
  return typeof priced === "string" ? fail(priced) : { offers: [priced], rejected: [] };
}
