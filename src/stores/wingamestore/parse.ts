import { majorToMinor } from "../../prices/money";
import { FetchFailure, type ListingParse, type Offer, type OfferMeta, type ParseResult, type PlanEntry, type Region } from "../../prices/types";
import { decodeXmlText, editionFromTitle, isRecord, pricedOffer } from "../shared";
import {
  WINGAMESTORE_MAX_PAGES,
  WINGAMESTORE_PAGE_SIZE,
  WINGAMESTORE_PRODUCT_ID,
  wingamestorePageEntry,
  wingamestorePageOf,
} from "./plan";

/*
 * Listing page (`/listing/<name>/?newmaxitems=100&page=N`), server-rendered HTML:
 *   <span id="list-results-total">8624 MATCHING GAMES</span>
 *   <li id="searchpageN-prod-M" class="prodband odd onsale">
 *     <a class="click-box" href="https://www.wingamestore.com/product/<id>/<slug>/" title="<title>">
 *     … <div class="cost onsale"> … <span class="percentoff">-86<i>%</i></span>
 *       <span class="price"><em><i>$</i>1.09</em></span>
 * The listing shows the price now and the discount percent, never the regular price or the sale
 * end, so it is a change signal only. The product page has both:
 *   JSON-LD Product { sku, name, offers: { price, priceCurrency, availability } }
 *   <div id="price-bar"> … <span class="was"><i>$</i>7.99</span><em><i>$</i>1.09</em>
 *   <div id="time-bar"> <span class="countdown-timer" data-ets="<epoch seconds>">  (timed sales)
 * A sale without a countdown has no published end. (JSON-LD `priceValidUntil` repeats a timed
 * sale's end, but is a rolling six-month date on every other product, so it is not read.)
 */

const ENTRY_START = /<li id="searchpage(\d+)-prod-\d+" class="(prodband[^"]*)">/g;
/** A card off sale, by its markup alone: no sale class, badge, struck price or percent anywhere. */
const PLAIN_CARD = /^prodband (?:odd|even)$/;
const SALE_MARK = /\bonsale\b|\bsalebadge\b|class="was"|class="(?:percentoff|save)"/;
const CLICK_BOX = /<a class="click-box" href="https:\/\/www\.wingamestore\.com\/product\/([0-9]+)\/([^/"]+)\/" title="([^"]*)"/;
const PRICE_EM = /<span class="price">\s*(?:<span class="was">\s*<i>([^<]*)<\/i>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/span>\s*)?<em>\s*<i>([^<]*)<\/i>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/em>/;
const PERCENT_OFF = /<span class="(?:percentoff|save)">\s*-([0-9]{1,3})\s*<i>%<\/i>/;
const TOTAL = /<span id="list-results-total">\s*([0-9][0-9,]*)\s+MATCHING\b/;

const DLC = /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion|Add-?on|Costume Pack|Skin Pack)\b/i;
const BUNDLE = /\b(?:Bundle|Collection|Franchise Pack)\b/i;

const CURRENCY_SYMBOL: Readonly<Record<string, string>> = { USD: "$" };

/** Kind and edition from the title: the store marks neither anywhere else. */
export function wingamestoreMeta(title: string, slug?: string): OfferMeta {
  const meta: OfferMeta = { title, ...(slug && { slug }) };
  if (DLC.test(title)) return { ...meta, kind: "dlc" };
  if (BUNDLE.test(title)) return { ...meta, kind: "bundle" };
  const edition = editionFromTitle(title);
  return edition === undefined ? { ...meta, kind: "game" } : { ...meta, kind: "edition", edition };
}

type Entry = (Offer & { exact?: boolean }) | { productId: string; reason: string };

function parseEntry(html: string, cardClass: string, region: Region): Entry {
  const link = CLICK_BOX.exec(html);
  if (link === null) return { productId: "(missing link)", reason: "no_product_link" };
  const [, productId, slug, rawTitle] = link;
  if (!WINGAMESTORE_PRODUCT_ID.test(productId)) return { productId, reason: "bad_id" };
  const title = decodeXmlText(rawTitle).trim();
  if (title === "") return { productId, reason: "missing_title" };
  const meta = wingamestoreMeta(title, slug);
  const cost = html.slice(html.indexOf('<div class="cost'));
  const price = PRICE_EM.exec(cost);
  if (price === null) return { productId, status: "no_price", meta };
  if (price[3].trim() !== CURRENCY_SYMBOL[region.currency]) return { productId, reason: `currency_${price[3].trim()}` };
  const finalMinor = majorToMinor(Number(price[4]), region.currency);
  if (finalMinor === null) return { productId, reason: "inexact_minor_units" };
  const percent = PERCENT_OFF.exec(cost);
  // Exact (`exactIds`: the listed price is the regular price) only on positive evidence of a card
  // off sale: the plain card class, a plain cost block, and no sale mark at all. Anything else is a
  // change signal whose product page supplies the regular price, and a sale mark without a
  // readable percent is a changed layout.
  const exact = PLAIN_CARD.test(cardClass) && cost.startsWith('<div class="cost">') && !SALE_MARK.test(html);
  if (!exact && percent === null && SALE_MARK.test(html)) return { productId, reason: "sale_without_percent" };
  return {
    exact,
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: finalMinor,
    finalMinor,
    discountPercent: percent === null ? 0 : Number(percent[1]),
    meta,
  };
}

/** One listing page. Throws when the body is not a listing page (a changed layout, an error page). */
export function parseWingamestorePage(html: string, region: Region): ListingParse & { total: number; exactIds: string[]; pageShown: number | null } {
  const total = TOTAL.exec(html);
  if (total === null) throw new FetchFailure("wingamestore: not a listing page", false);
  const cards = [...html.matchAll(ENTRY_START)];
  const starts = cards.map((match) => match.index);
  const shown = new Set(cards.map((match) => Number(match[1])));
  if (shown.size > 1) throw new FetchFailure("wingamestore: cards from more than one page", false);
  const offers: Offer[] = [];
  const exactIds: string[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  starts.forEach((start, index) => {
    const end = html.indexOf("</li>", start);
    const entry = html.slice(start, end === -1 ? starts[index + 1] ?? html.length : end);
    const parsed = parseEntry(entry, cards[index][2], region);
    if (seen.has(parsed.productId)) return;
    seen.add(parsed.productId);
    if ("reason" in parsed) {
      rejected.push(parsed);
      return;
    }
    const { exact, ...offer } = parsed;
    offers.push(offer);
    if (exact && offer.status === "priced") exactIds.push(offer.productId);
  });
  return { offers, rejected, total: Number(total[1].replaceAll(",", "")), exactIds, pageShown: shown.size === 0 ? null : [...shown][0] };
}

/**
 * A listing page and, while the listing's total says there are more, the next one. Pages are read
 * one after another, never all planned at once: every planned page and product read gets a
 * 30-minute ticket when its page is relayed, so a chain keeps the collector's queue at one listing
 * page plus that page's product reads, however slow the home line is.
 *
 * Only page 1 reports the total to the engine (an empty page 1 of a non-empty listing is a block);
 * a later page may come back empty when the listing shrinks during a sweep, which ends the chain.
 * Cards plainly off sale are exact (their listed price is the regular price, `exactIds`): only
 * the others need their product page.
 */
export function parseWingamestoreListing(html: string, region: Region, entry: PlanEntry): ListingParse {
  const { region: code, sweep, page } = wingamestorePageOf(entry.key);
  if (code !== region.code) throw new Error(`wingamestore entry ${entry.key} read for region ${region.code}`);
  const { total, pageShown, ...parsed } = parseWingamestorePage(html, region);
  // Card ids carry the page served (`searchpageN-prod-M`): a store that ignored the page number
  // would serve page 1 under every later page's key.
  if (pageShown !== null && pageShown !== page) throw new FetchFailure(`wingamestore: asked for page ${page}, got ${pageShown}`, false);
  const entries = parsed.offers.length + parsed.rejected.length;
  if (entries > WINGAMESTORE_PAGE_SIZE) throw new FetchFailure("wingamestore: oversized page", false);
  const pages = Math.ceil(total / WINGAMESTORE_PAGE_SIZE);
  if (pages > WINGAMESTORE_MAX_PAGES) throw new FetchFailure("wingamestore: page count too large", false);
  const next = page < pages && entries > 0 ? [wingamestorePageEntry(region, sweep, page + 1)] : [];
  return { ...parsed, ...(page === 1 && { total }), next };
}

const LD_JSON = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;

/** The page's schema.org Product, or null when it has none (a challenge or error page). */
export function wingamestoreProductData(html: string): Record<string, unknown> | null {
  for (const match of html.matchAll(LD_JSON)) {
    let data: unknown;
    try {
      data = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (isRecord(data) && data["@type"] === "Product") return data;
  }
  return null;
}

/**
 * The countdown inside the page's own time bar (epoch ms), or null. Only the time bar's own markup
 * is read, so a related product's countdown elsewhere on the page is never taken for this one. The
 * page script adds classes to the timer (`countdown-timer hasCountdown`) and fills in its text.
 */
function saleEnd(html: string): number | null {
  const start = html.indexOf('<div id="time-bar"');
  if (start === -1) return null;
  const bar = html.slice(start, html.indexOf("</div>", start));
  const countdown = /<span class="countdown-timer\b[^"]*"[^>]*\bdata-ets="([0-9]{9,11})"/.exec(bar);
  return countdown === null ? null : Number(countdown[1]) * 1000;
}

const BUYABLE = new Set(["InStock", "PreOrder", "PreSale", "OnlineOnly", "LimitedAvailability"]);
const NOT_SOLD = new Set(["OutOfStock", "SoldOut", "Discontinued"]);

/**
 * A product page: the written price. The JSON-LD offer and the page's price bar must agree on the
 * price now; the price bar's `was` is the regular price; a countdown is the sale's end.
 */
export function parseWingamestoreProduct(html: string, region: Region, entry: PlanEntry): ParseResult {
  const productId = /:product:(.+)$/.exec(entry.key)?.[1] ?? entry.key;
  const fail = (reason: string): ParseResult => ({ offers: [], rejected: [{ productId, reason }] });
  const data = wingamestoreProductData(html);
  if (data === null) return fail("no product data on the page");
  if (data.sku !== productId) return fail(`page is product ${JSON.stringify(data.sku)}`);
  if (typeof data.name !== "string" || data.name.trim() === "") return fail("missing_title");
  const meta = wingamestoreMeta(data.name.trim());
  const offer = data.offers;
  if (!isRecord(offer)) return fail("no offer");
  const availability = typeof offer.availability === "string" ? offer.availability.replace(/^https?:\/\/schema\.org\//, "") : "";
  if (NOT_SOLD.has(availability)) return { offers: [{ productId, status: "unavailable", meta }], rejected: [] };
  if (!BUYABLE.has(availability)) return fail(`availability ${JSON.stringify(offer.availability)}`);
  if (offer.priceCurrency !== region.currency) return fail(`page priced in ${JSON.stringify(offer.priceCurrency)}`);
  const ldPrice = typeof offer.price === "string" || typeof offer.price === "number" ? Number(offer.price) : Number.NaN;
  if (!Number.isFinite(ldPrice) || ldPrice < 0) return fail(`unreadable price ${JSON.stringify(offer.price)}`);

  const barStart = html.indexOf('<div id="price-bar"');
  if (barStart === -1) return fail("no price bar");
  const bar = PRICE_EM.exec(html.slice(barStart, html.indexOf("</div>", barStart)));
  if (bar === null) return fail("unreadable price bar");
  const symbol = CURRENCY_SYMBOL[region.currency];
  if (bar[3].trim() !== symbol || (bar[1] !== undefined && bar[1].trim() !== symbol)) return fail("price bar not in dollars");
  const now = Number(bar[4]);
  if (majorToMinor(now, region.currency) !== majorToMinor(ldPrice, region.currency)) {
    return fail(`price bar ${bar[4]} disagrees with structured data ${String(offer.price)}`);
  }
  const regular = bar[2] === undefined ? now : Number(bar[2]);
  const priced = pricedOffer(productId, region.currency, regular, regular === now ? null : { major: now, endsAt: saleEnd(html) }, meta);
  return typeof priced === "string" ? fail(priced) : { offers: [priced], rejected: [] };
}
