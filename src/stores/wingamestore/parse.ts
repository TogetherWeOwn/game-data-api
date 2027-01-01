import { decimalTextToMinor, isValidMinorAmount, majorToMinor } from "../../prices/money";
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
  decodeXmlText,
  editionFromTitle,
  groupedNumber,
  hasSingleListingPrice,
  isRecord,
  parseJson,
  pricedOffer,
} from "../shared";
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
 * Only a plain listing price is exact. A discounted listing lacks the regular price and sale
 * end. The product page has both:
 *   JSON-LD Product { sku, name, offers: { price, priceCurrency, availability } }
 *   <div id="price-bar"> … <span class="was"><i>$</i>7.99</span><em><i>$</i>1.09</em>
 *   <div id="time-bar"> <span class="countdown-timer" data-ets="<epoch seconds>">  (timed sales)
 * A sale without a countdown has no published end. (JSON-LD `priceValidUntil` repeats a timed
 * sale's end, but is a rolling six-month date on every other product, so it is not read.)
 */

const ENTRY_START = /<li id="searchpage(\d+)-prod-\d+" class="prodband[^"]*">/g;
const CLICK_BOX =
  /<a class="click-box" href="https:\/\/www\.wingamestore\.com\/product\/([0-9]+)\/([^/"]+)\/" title="([^"]*)"/;
const PRICE_EM =
  /<span class="price">\s*(?:<span class="was">\s*<i>([^<]*)<\/i>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/span>\s*)?<em>\s*<i>([^<]*)<\/i>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/em>/;
const PERCENT_OFF = /<span class="(?:percentoff|save)">\s*-([0-9]{1,3})\s*<i>%<\/i>/;
const PERCENT_LABEL = /<span class="(?:percentoff|save)">[\s\S]*?<\/span>/g;
const FULL_DISCOUNT = /^<span class="(?:percentoff|save)">\s*-100\s*<i>%<\/i>\s*<\/span>$/;
const TOTAL = /<span id="list-results-total">\s*([0-9][0-9,]*)\s+MATCHING\b/;

const DLC =
  /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion|Add-?on|Costume Pack|Skin Pack)\b/i;
const BUNDLE = /\b(?:Bundle|Collection|Franchise Pack)\b/i;

/** Whether the store's only discount label says 100% off. */
function saysFullDiscount(html: string): boolean {
  const labels = html.match(PERCENT_LABEL) ?? [];
  return labels.length === 1 && FULL_DISCOUNT.test(labels[0]);
}

const CURRENCY_SYMBOL: Readonly<Record<string, string>> = { USD: "$" };

/** Kind and edition from the title: the store marks neither anywhere else. */
export function wingamestoreMeta(title: string, slug?: string): OfferMeta {
  const meta: OfferMeta = { title, ...(slug && { slug }) };
  if (DLC.test(title)) return { ...meta, kind: "dlc" };
  if (BUNDLE.test(title)) return { ...meta, kind: "bundle" };
  const edition = editionFromTitle(title);
  return edition === undefined ? { ...meta, kind: "game" } : { ...meta, kind: "edition", edition };
}

function parseEntry(
  html: string,
  region: Region,
  exactPriceIds: Set<string>,
): Offer | { productId: string; reason: string } {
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
  if (price[3].trim() !== CURRENCY_SYMBOL[region.currency])
    return { productId, reason: `currency_${price[3].trim()}` };
  const finalMinor = decimalTextToMinor(price[4], region.currency);
  if (finalMinor === null) return { productId, reason: "inexact_minor_units" };
  const percent = PERCENT_OFF.exec(cost);
  if (finalMinor === 0 && !saysFullDiscount(cost)) {
    return { productId, reason: "unconfirmed_free_price" };
  }
  // A malformed discount label also misses PERCENT_OFF. Require a single plain price.
  if (
    finalMinor > 0 &&
    isValidMinorAmount(finalMinor) &&
    cost.startsWith('<div class="cost">') &&
    !/class=["'][^"']*\b(?:onsale|salebadge|percentoff|save|was|countdown-timer)\b/i.test(html) &&
    !/sold\s*out|out of stock|\bdisabled\b|%/i.test(cost) &&
    html.match(/<span class="price">/g)?.length === 1 &&
    cost.match(/<em>/g)?.length === 1 &&
    hasSingleListingPrice(html, cost.split("</div>", 1)[0])
  )
    exactPriceIds.add(productId);
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: finalMinor,
    finalMinor,
    discountPercent: percent === null ? 0 : Number(percent[1]),
    meta,
  };
}

export function parseWingamestorePage(
  html: string,
  region: Region,
): ListingParse & { total: number; pageShown: number | null } {
  const totalMatch = TOTAL.exec(html);
  const total = totalMatch === null ? null : groupedNumber(totalMatch[1]);
  if (total === null) throw new FetchFailure("broken_wingamestore:not_listing", false);
  const cards = [...html.matchAll(ENTRY_START)];
  if (cards.length > WINGAMESTORE_PAGE_SIZE)
    throw new FetchFailure("broken_wingamestore:oversized_page", false);
  if (
    Math.ceil(total / WINGAMESTORE_PAGE_SIZE) > WINGAMESTORE_MAX_PAGES ||
    (total === 0 && cards.length > 0)
  ) {
    throw new FetchFailure("broken_wingamestore:page_count", false);
  }
  const starts = cards.map((match) => match.index);
  const shown = new Set(cards.map((match) => Number(match[1])));
  if (shown.size > 1) throw new FetchFailure("broken_wingamestore:mixed_pages", false);
  const pageShown = [...shown][0] ?? null;
  if (pageShown !== null && (!Number.isSafeInteger(pageShown) || pageShown < 1)) {
    throw new FetchFailure("broken_wingamestore:wrong_page", false);
  }
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  const exactPriceIds = new Set<string>();
  starts.forEach((start, index) => {
    const end = html.indexOf("</li>", start);
    const entry = html.slice(start, end === -1 ? (starts[index + 1] ?? html.length) : end);
    const parsed = parseEntry(entry, region, exactPriceIds);
    if (seen.has(parsed.productId)) {
      exactPriceIds.delete(parsed.productId);
      return;
    }
    seen.add(parsed.productId);
    if ("reason" in parsed) rejected.push(parsed);
    else offers.push(parsed);
  });
  return { offers, rejected, total, pageShown, exactPriceIds };
}

export function parseWingamestoreListing(
  html: string,
  region: Region,
  entry: PlanEntry,
): ListingParse {
  const { region: code, sweep, page } = wingamestorePageOf(entry.key);
  if (code !== region.code)
    throw new Error(`wingamestore entry ${entry.key} read for region ${region.code}`);
  const { total, pageShown, ...parsed } = parseWingamestorePage(html, region);
  const entries = parsed.offers.length + parsed.rejected.length;
  const pages = Math.ceil(total / WINGAMESTORE_PAGE_SIZE);
  // Past the last page (the listing shrank mid-sweep) a store may serve its last page: the chain
  // ends.
  if (page > pages && page > 1 && (pageShown === pages || entries === 0)) {
    return { offers: [], rejected: [], next: [], confirmedEmpty: true };
  }
  if (pageShown !== null && pageShown !== page) {
    throw new FetchFailure("broken_wingamestore:wrong_page", false);
  }
  if (page > pages && entries > 0) throw new FetchFailure("broken_wingamestore:page_count", false);
  const next = page < pages && entries > 0 ? [wingamestorePageEntry(region, sweep, page + 1)] : [];
  return { ...parsed, ...(page === 1 && { total }), next };
}

const LD_JSON = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;

export function wingamestoreProductData(html: string): Record<string, unknown> | null {
  for (const match of html.matchAll(LD_JSON)) {
    const data = parseJson(match[1]);
    if (isRecord(data) && data["@type"] === "Product") return data;
  }
  return null;
}

/**
 * Only the time bar's own markup is read, so a related product's countdown elsewhere on the page is
 * never taken for this one. The page script adds classes to the timer
 * (`countdown-timer hasCountdown`) and fills in its text.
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

export function parseWingamestoreProduct(
  html: string,
  region: Region,
  entry: PlanEntry,
): ParseResult {
  const productId = /:product:(.+)$/.exec(entry.key)?.[1] ?? entry.key;
  const fail = (reason: string): ParseResult => ({ offers: [], rejected: [{ productId, reason }] });
  const data = wingamestoreProductData(html);
  if (data === null) return fail("no product data on the page");
  if (data.sku !== productId) return fail(`page is product ${JSON.stringify(data.sku)}`);
  if (typeof data.name !== "string" || data.name.trim() === "") return fail("missing_title");
  const meta = wingamestoreMeta(data.name.trim());
  const offer = data.offers;
  if (!isRecord(offer)) return fail("no offer");
  const availability =
    typeof offer.availability === "string"
      ? offer.availability.replace(/^https?:\/\/schema\.org\//, "")
      : "";
  if (NOT_SOLD.has(availability))
    return { offers: [{ productId, status: "unavailable", meta }], rejected: [] };
  if (!BUYABLE.has(availability)) return fail(`availability ${JSON.stringify(offer.availability)}`);
  if (offer.priceCurrency !== region.currency)
    return fail(`page priced in ${JSON.stringify(offer.priceCurrency)}`);
  const ldMinor =
    typeof offer.price === "string"
      ? decimalTextToMinor(offer.price.trim(), region.currency)
      : typeof offer.price === "number"
        ? majorToMinor(offer.price, region.currency)
        : null;
  if (ldMinor === null) return fail(`unreadable price ${JSON.stringify(offer.price)}`);

  const barStart = html.indexOf('<div id="price-bar"');
  if (barStart === -1) return fail("no price bar");
  const barHtml = html.slice(barStart, html.indexOf("</div>", barStart));
  const bar = PRICE_EM.exec(barHtml);
  if (bar === null) return fail("unreadable price bar");
  const symbol = CURRENCY_SYMBOL[region.currency];
  if (bar[3].trim() !== symbol || (bar[1] !== undefined && bar[1].trim() !== symbol))
    return fail("price bar not in dollars");
  const barMinor = decimalTextToMinor(bar[4], region.currency);
  if (barMinor === null || barMinor !== ldMinor) {
    return fail(`price bar ${bar[4]} disagrees with structured data ${String(offer.price)}`);
  }
  const now = Number(bar[4]);
  const regular = bar[2] === undefined ? now : Number(bar[2]);
  const priced = pricedOffer(
    productId,
    region.currency,
    regular,
    regular === now ? null : { major: now, endsAt: saleEnd(html) },
    meta,
    { allowFree: saysFullDiscount(barHtml) },
  );
  return typeof priced === "string" ? fail(priced) : { offers: [priced], rejected: [] };
}
