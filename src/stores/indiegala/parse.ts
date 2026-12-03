import { decimalTextToMinor } from "../../prices/money";
import type { ListingParse, Offer, OfferMeta, PlanEntry, ResponseClass } from "../../prices/types";
import { discountPercent, editionFromTitle, xmlChild, xmlElements } from "../shared";
import { INDIEGALA_PRODUCT_ID, indieGalaFeedEntry, type IndieGalaRegion } from "./plan";

/** Most feed pages one sweep follows; the store had 19 on 2026-12-03. */
export const INDIEGALA_MAX_PAGES = 60;
/** Items on every page but the last (pages 1 and 2 held exactly this on 2026-12-03). */
export const INDIEGALA_PAGE_SIZE = 500;
/** The feed's way of saying a discount has no end (seen on 7 of 1,000 items on 2026-12-03). */
const NO_END = "2050-02-12T00:59:00Z";

/** A feed page is XML; anything else on a 200 (a challenge page) is a block, and a 404 a moved feed. */
export function classifyIndieGala(response: { status: number; body: string }): ResponseClass {
  if (response.status === 404) return "broken";
  if (response.status !== 200) return "blocked";
  return /^\s*<(\?xml|rss[\s>])/.test(response.body) ? "ok" : "blocked";
}

/**
 * A country list: null when the field is missing, [] for the feed's "None", else upper-case codes
 * (the feed mixes in lower-case ones).
 */
function countries(list: string | undefined): string[] | null {
  if (list === undefined) return null;
  return list.split(",").map((code) => code.trim().toUpperCase()).filter((code) => code !== "" && code !== "NONE");
}

/** `/store/game/<slug>/<id>` → id and slug. Ids keep their case: `1018010_US` is a regional variant. */
export function indieGalaLink(link: string | undefined): { productId: string; slug: string } | null {
  const match = /\/store\/game\/([a-z0-9_-]+)\/([0-9A-Za-z_]+)$/.exec(link ?? "");
  return match === null ? null : { productId: match[2], slug: match[1] };
}

function meta(item: string, slug: string): OfferMeta {
  const title = xmlChild(item, "title");
  // `isDLC` names the base game's id for add-ons and is "None" for full products.
  const dlcOf = xmlChild(item, "isDLC");
  const result: OfferMeta = { kind: dlcOf !== undefined && dlcOf !== "None" && dlcOf !== "" ? "dlc" : "game", slug };
  if (title !== undefined && title !== "") {
    result.title = title;
    const edition = editionFromTitle(title);
    if (edition !== undefined) result.edition = edition;
  }
  return result;
}

function headerNumber(body: string, tag: string): number | null {
  const value = Number(new RegExp(`<${tag}>\\s*([0-9]{1,6})\\s*</${tag}>`).exec(body)?.[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The channel header, read only before the first item (never from item text): this page's number,
 * the page count and the store's game count. Null when any is missing or the count of pages does
 * not fit the game count at INDIEGALA_PAGE_SIZE a page.
 */
export function indieGalaHeader(body: string): { page: number; pages: number; games: number } | null {
  const firstItem = body.indexOf("<item>");
  const channel = firstItem === -1 ? body : body.slice(0, firstItem);
  const page = headerNumber(channel, "currentPage");
  const pages = headerNumber(channel, "totalPages");
  const games = headerNumber(channel, "totalGames");
  if (page === null || pages === null || games === null || pages !== Math.ceil(games / INDIEGALA_PAGE_SIZE)) return null;
  return { page, pages, games };
}

/** Items the feed's own counts say this page holds. */
export function indieGalaPageItems(header: { page: number; pages: number; games: number }): number {
  return header.page < header.pages ? INDIEGALA_PAGE_SIZE : header.games - (header.pages - 1) * INDIEGALA_PAGE_SIZE;
}

/** The feed's timestamp form (`2026-12-17T23:59:00Z`) as epoch ms, or null unless it is a real UTC time. */
export function indieGalaTime(text: string | undefined): number | null {
  if (text === undefined || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(text)) return null;
  const value = Date.parse(text);
  // Date.parse rolls 2026-02-30 over to March: only a round trip proves the calendar date exists.
  return Number.isFinite(value) && new Date(value).toISOString().slice(0, 19) === text.slice(0, 19) ? value : null;
}

function pageOf(entry: PlanEntry): number {
  return Number(/:page:([0-9]+)$/.exec(entry.key)?.[1]);
}

type Priced = { initialMinor: number; finalMinor: number; saleEndsAt: number | null } | string;

/** The price this region pays at `fetchedAt`, or the reason the item cannot be priced. */
function price(item: string, currency: string, fetchedAt: number): Priced {
  const initialMinor = decimalTextToMinor(xmlChild(item, `price${currency}`) ?? "", currency);
  const saleMinor = decimalTextToMinor(xmlChild(item, `discountPrice${currency}`) ?? "", currency);
  if (initialMinor === null || saleMinor === null) return "bad_price";
  if (saleMinor > initialMinor) return "inconsistent_discount";
  if (saleMinor === initialMinor) return { initialMinor, finalMinor: initialMinor, saleEndsAt: null };
  // A discount is applied only inside a readable window: a malformed date never opens or extends one.
  const startText = xmlChild(item, "discountStart");
  const endText = xmlChild(item, "discountEnd");
  const start = indieGalaTime(startText);
  const end = indieGalaTime(endText);
  if (start === null || end === null) return "bad_discount_window";
  const running = start <= fetchedAt && fetchedAt < end;
  if (!running) return { initialMinor, finalMinor: initialMinor, saleEndsAt: null };
  return { initialMinor, finalMinor: saleMinor, saleEndsAt: endText === NO_END ? null : end };
}

/**
 * One page of the games feed. Each item carries its regular price, discounted price and discount
 * window per currency; the discount counts only while `fetchedAt` is inside its window. A product
 * that is not `available`, that the region lists exclude, or that has no stock for this country
 * is `unavailable`. A page whose header is missing, names another page, is cut, or holds other than
 * the item count the header implies is rejected whole, so it never confirms products. Page 1 plans
 * the rest of the sweep.
 */
export function parseIndieGalaPage(body: string, region: IndieGalaRegion, entry: PlanEntry, fetchedAt: number): ListingParse {
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const header = indieGalaHeader(body);
  const items = xmlElements(body, "item");
  const page = pageOf(entry);
  const broken =
    header === null ? "no_header"
    : header.page !== page ? "wrong_page"
    : items === null || !/<\/rss>\s*$/.test(body) ? "incomplete_page"
    : items.length !== indieGalaPageItems(header) ? `items_${items.length}_of_${indieGalaPageItems(header)}`
    : null;
  if (broken !== null || header === null || items === null) {
    return { offers, rejected: [{ productId: entry.key, reason: broken ?? "incomplete_page" }], next: [] };
  }
  const currency = region.currency;
  for (const item of items) {
    const link = indieGalaLink(xmlChild(item, "link"));
    if (link === null || !INDIEGALA_PRODUCT_ID.test(link.productId)) {
      rejected.push({ productId: (xmlChild(item, "sku") ?? "unknown").slice(0, 48), reason: "bad_link" });
      continue;
    }
    const { productId } = link;
    const offerMeta = meta(item, link.slug);
    const blocked = countries(xmlChild(item, "notAvailableRegions"));
    const allowed = countries(xmlChild(item, "regionAvailable"));
    const stocked = countries(xmlChild(item, "regionStockAvailable"));
    if (blocked === null || allowed === null || stocked === null) {
      rejected.push({ productId, reason: "missing_regions" });
      continue;
    }
    const sellable = xmlChild(item, "state") === "available" && !blocked.includes(region.country) &&
      (allowed.length === 0 || allowed.includes(region.country)) && stocked.includes(region.country);
    if (!sellable) {
      offers.push({ productId, status: "unavailable", meta: offerMeta });
      continue;
    }
    const priced = price(item, currency, fetchedAt);
    if (typeof priced === "string") {
      rejected.push({ productId, reason: priced });
      continue;
    }
    offers.push({
      productId,
      status: "priced",
      currency,
      initialMinor: priced.initialMinor,
      finalMinor: priced.finalMinor,
      discountPercent: discountPercent(priced.initialMinor, priced.finalMinor),
      saleEndsAt: priced.saleEndsAt,
      meta: offerMeta,
    });
  }
  const next: PlanEntry[] = [];
  if (page === 1) {
    for (let more = 2; more <= Math.min(header.pages, INDIEGALA_MAX_PAGES); more += 1) next.push(indieGalaFeedEntry(region, more));
  }
  return { offers, rejected, next };
}
