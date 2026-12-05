import { decimalTextToMinor } from "../../prices/money";
import { FetchFailure } from "../../prices/types";
import type { ListingParse, Offer, OfferMeta, ParseResult, PlanEntry, Region, ResponseClass } from "../../prices/types";
import { discountPercent, editionFromTitle, isRecord, parseJson } from "../shared";
import {
  MACGAMESTORE_ORIGIN, MACGAMESTORE_PAGE_SIZE, MACGAMESTORE_PRODUCT_ID, macGameStorePageEntry, macGameStorePageOf,
} from "./plan";

/*
 * Category page (/category/<id>/<name>/?page=<n>&orderby=title), 50 products a page:
 *   <li id="searchpage1-prod-1" class="prodband ..."> <a class="click-box" href=".../product/<id>/<slug>/" title="<title>">
 *     ... <span class="percentoff">-27<i>%</i></span> ... <span class="price"><em><i>$</i>7.29</em></span> </li>
 *   <div class="new_ResultsTotalString">338 MATCHING GAMES</div>
 * The page shows the price now and the discount, not the regular price, so it is a change signal
 * only. Product page (/product/<id>/):
 *   <div id="price-bar" class="wabit onsale"> ... <span class="price"><span class="was"><i>$</i>14.99</span><em><i>$</i>6.59</em></span></div>
 *   <div id="time-bar"> <span class="countdown-timer" data-ets="<sale end, epoch s>"> </div>
 *   JSON-LD Product { sku, name, offers: { price, priceCurrency, availability } }
 */

const ITEM = /<li id="searchpage\d+-prod-\d+" class="prodband[^"]*">([\s\S]*?)<\/li>/g;
const ITEM_LINK = /<a class="click-box" href="https:\/\/www\.macgamestore\.com\/product\/(\d+)\/[^"]*" title="([^"]*)"/;
const DOLLARS = /<em><i>\$<\/i>([0-9]{1,5}(?:\.[0-9]{1,2})?)<\/em>/;
const PERCENT_OFF = /<span class="percentoff">-([0-9]{1,3})<i>%<\/i><\/span>/;
const TOTAL = /<div class="new_ResultsTotalString">([0-9,]+) MATCHING/;

/** The rejection a product page behind the store's age gate gets. */
export const AGE_GATE = "age gate";

const OUT_OF_STOCK = new Set(["OutOfStock", "SoldOut", "Discontinued"].map((state) => `https://schema.org/${state}`));

function hasClass(classes: string, name: string): boolean {
  return classes.split(/\s+/).includes(name);
}

function decode(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .trim();
}

function metaFor(title: string): OfferMeta {
  const edition = editionFromTitle(title);
  return { title, kind: edition === undefined ? "game" : "edition", ...(edition && { edition }) };
}

/**
 * One category page. Signal offers carry the price now and the shown discount; their regular
 * price is not known here, so it is set to the price now (the runner never writes signal rows).
 */
export function parseMacGameStoreListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const at = macGameStorePageOf(entry.key);
  if (at === null) throw new Error(`not a macgamestore listing key: ${entry.key}`);
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const [, item] of body.matchAll(ITEM)) {
    const link = ITEM_LINK.exec(item);
    if (link === null) {
      rejected.push({ productId: "(no link)", reason: "unreadable_item" });
      continue;
    }
    const productId = link[1];
    if (seen.has(productId)) continue;
    seen.add(productId);
    const dollars = DOLLARS.exec(item);
    const finalMinor = dollars === null ? null : decimalTextToMinor(dollars[1], region.currency);
    if (finalMinor === null) {
      rejected.push({ productId, reason: "unreadable_price" });
      continue;
    }
    const percent = Number(PERCENT_OFF.exec(item)?.[1] ?? 0);
    offers.push({
      productId, status: "priced", currency: region.currency, initialMinor: finalMinor, finalMinor,
      discountPercent: percent, meta: metaFor(decode(link[2])),
    });
  }
  // Every category page, the last included, states the category's total; a page without it is not
  // a category page (a past-the-end page has neither the total nor products, and is never planned).
  const totalMatch = TOTAL.exec(body);
  if (totalMatch === null) throw new FetchFailure("broken_macgamestore_no_total", false);
  const total = Number(totalMatch[1].replace(/,/g, ""));
  if (at.page !== 1) return { offers, rejected, total };
  const pages = Math.ceil(total / MACGAMESTORE_PAGE_SIZE);
  const next = Array.from({ length: Math.max(0, pages - 1) }, (_, index) => macGameStorePageEntry(region, at.categoryId, index + 2));
  return { offers, rejected, total, next };
}

/** A JSON-LD block of the requested type, or null. */
function structuredData(html: string, type: "Product" | "OnlineStore"): Record<string, unknown> | null {
  for (const [, json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    const data = parseJson(json);
    if (isRecord(data) && data["@type"] === type) return data;
  }
  return null;
}

/** The store's own product page: the price now, the regular price, and the sale end. */
export function parseMacGameStoreProduct(html: string, region: Region, entry: PlanEntry): ParseResult {
  const productId = /:product:(\d+)$/.exec(entry.key)?.[1] ?? entry.key;
  const fail = (reason: string): ParseResult => ({ offers: [], rejected: [{ productId, reason }] });
  if (!MACGAMESTORE_PRODUCT_ID.test(productId)) return fail("bad_id");
  // Mature products ask for a birth date before showing the price (product 10148, 2026-12-03). We
  // never submit it: the product stays pending and the store is not backed off.
  if (/name="gate_submit"|class="ageform\b/.test(html)) return fail(AGE_GATE);
  const data = structuredData(html, "Product");
  // The collector's browser follows redirects: a removed product (a 302 to the home page) arrives as
  // the home page, and an unknown id as the "Game Not Found" product (sku "0").
  if (/<body id="home-page"/.test(html) || (data?.sku === "0" && data.name === "Game Not Found")) {
    return { offers: [{ productId, status: "unavailable" }], rejected: [] };
  }
  if (data === null) return fail("no product data on the page");
  if (data.sku !== productId) return fail("product not on its own page");
  const offer = isRecord(data.offers) ? data.offers : null;
  if (offer === null || typeof data.name !== "string") return fail("incomplete product data");
  const meta = metaFor(decode(data.name));
  // Only a stated out-of-stock is a delisting; a missing or unknown availability is unreadable.
  if (OUT_OF_STOCK.has(String(offer.availability))) return { offers: [{ productId, status: "unavailable", meta }], rejected: [] };
  if (offer.availability !== "https://schema.org/InStock" && offer.availability !== "https://schema.org/PreOrder") {
    return fail(`availability ${JSON.stringify(offer.availability)}`);
  }
  if (offer.priceCurrency !== region.currency) return fail(`page priced in ${JSON.stringify(offer.priceCurrency)}`);
  const bar = /<div id="price-bar" class="([^"]*)">([\s\S]*?)<\/div>/.exec(html);
  // An in-stock product with no price bar is a page we do not understand, not a delisting.
  if (bar === null || !hasClass(bar[1], "wabit")) return fail("no price bar");
  const shown = DOLLARS.exec(bar[2]);
  const finalMinor = shown === null ? null : decimalTextToMinor(shown[1], region.currency);
  const ldMinor = typeof offer.price === "string" ? decimalTextToMinor(offer.price, region.currency) : null;
  if (finalMinor === null || finalMinor !== ldMinor) return fail(`price bar ${shown?.[1]} and product data ${String(offer.price)} disagree`);
  const spans = [...bar[2].matchAll(/<span class="([^"]*)">(?:<i>\$<\/i>([0-9]{1,5}(?:\.[0-9]{1,2})?)<\/span>)?/g)];
  const wasSpan = spans.find((span) => hasClass(span[1], "was"));
  if (wasSpan !== undefined && wasSpan[2] === undefined) return fail("unreadable was-price");
  const wasMajor = wasSpan?.[2];
  // A bar marked as a sale, or showing a saving, must show the regular price it is measured from.
  const ets = /<div id="time-bar"[^>]*>[\s\S]*?data-ets="([0-9]{9,11})"/.exec(html);
  const saleShown = hasClass(bar[1], "onsale") || ets !== null
    || spans.some((span) => ["save", "percentoff"].some((name) => hasClass(span[1], name)));
  if (wasMajor === undefined && saleShown) return fail("sale without a readable was-price");
  const initialMinor = wasMajor === undefined ? finalMinor : decimalTextToMinor(wasMajor, region.currency);
  if (initialMinor === null || initialMinor < finalMinor) return fail(`unreadable was-price ${wasMajor}`);
  const onSale = initialMinor > finalMinor;
  return {
    offers: [{
      productId, status: "priced", currency: region.currency, initialMinor, finalMinor,
      discountPercent: discountPercent(initialMinor, finalMinor),
      // A sale without a countdown keeps any end another read recorded.
      ...(onSale ? (ets === null ? {} : { saleEndsAt: Number(ets[1]) * 1000 }) : { saleEndsAt: null }),
      meta,
    }],
    rejected: [],
  };
}

/**
 * The store answers a removed product with a 302 to its home page (`empty`: the product is gone).
 * Any other redirect, a 403/429/5xx, or a 200 that is not one of its pages is a block.
 */
export function classifyMacGameStore(response: { status: number; location: string | null; body: string }): ResponseClass {
  const { status, location, body } = response;
  if (status === 302 && (location === "/" || location === `${MACGAMESTORE_ORIGIN}/`)) return "empty";
  if (status === 200 && body.includes("</html>")) {
    // The collector checks the destination. This identifies the storefront template in its reply.
    const url = structuredData(body, "OnlineStore")?.url;
    if (url === MACGAMESTORE_ORIGIN || url === `${MACGAMESTORE_ORIGIN}/`) return "ok";
  }
  if (status === 404 || status === 410) return "empty";
  return "blocked";
}
