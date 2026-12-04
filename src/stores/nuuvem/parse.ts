import { CURRENCY_EXPONENT } from "../../prices/money";
import { FetchFailure, type ListingParse, type Offer, type OfferMeta, type ParseResult, type PlanEntry, type Region } from "../../prices/types";
import { isRecord, parseJson } from "../shared";
import { MAX_PAGES, NUUVEM_PRODUCT_ID, PLATFORMS, batchOf, isSlug, listingEntry, locale, nextBatch, type Listing, type SweepKind } from "./plan";

/** A listing page holds 20 cards; more is not a store listing page. */
const MAX_CARDS = 60;
/** Product types that are not games: store credit and gift cards. */
const NOT_GAMES = /\b(?:gift ?card|coins?|subscription)\b/i;
/**
 * The listing does not say whether an `/item/` is a game, DLC or a bundle (only a filter would,
 * at a read per type): names that say so are kept out of catalog links.
 */
const DLC = /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion|Pack|Upgrade|Add-?On)\b/i;
const BUNDLE = /\b(?:Bundle|Collection|Trilogy|Anthology|Double Pack|Triple Pack)\b|^Complete\b/i;
/** A full sweep's publisher list is no smaller than this (637 in Brazil on 2026-12-03). */
export const MIN_PUBLISHERS = 100;

const ENTITIES: Readonly<Record<string, string>> = { "&quot;": '"', "&amp;": "&", "&lt;": "<", "&gt;": ">", "&#39;": "'" };
const unescape = (text: string) => text.replace(/&(?:quot|amp|lt|gt|#39);/g, (entity) => ENTITIES[entity]);

function attribute(segment: string, name: string): Record<string, unknown> | null {
  const match = new RegExp(`${name}="([^"]{1,4000})"`).exec(segment);
  const value = match === null ? undefined : parseJson(unescape(match[1]));
  return isRecord(value) ? value : null;
}

/** `{iv, e, v}`: `v` in the currency's minor units, `iv` its whole units, `e` when it ends. */
function amount(value: Record<string, unknown> | null, currency: string): { minor: number; endsAt: number | null } | null {
  const exponent = CURRENCY_EXPONENT[currency];
  if (value === null || exponent === undefined) return null;
  const { v, iv, e } = value;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || iv !== Math.floor(v / 10 ** exponent)) return null;
  const endsAt = typeof e === "string" ? Date.parse(e) : null;
  if (endsAt !== null && !Number.isFinite(endsAt)) return null;
  return { minor: v, endsAt };
}

function parseCard(classes: string, productId: string, segment: string, region: Region): Offer | { productId: string; reason: string } | null {
  const product = attribute(segment, "data-cart-button-product-data-value");
  if (product === null) return { productId, reason: "no_product_data" };
  if (typeof product.genre === "string" && NOT_GAMES.test(product.genre)) return null;
  if (product.currency !== region.currency) return { productId, reason: "currency_mismatch" };
  const path = typeof product.url === "string" ? /^https:\/\/www\.nuuvem\.com\/[a-z]{2}-[a-z]{2}\/(item|bundle)\/([^/?#]+)$/.exec(product.url) : null;
  if (path === null || !isSlug(path[2])) return { productId, reason: "bad_url" };
  const title = typeof product.name === "string" ? product.name.trim().slice(0, 512) : "";
  const kind = path[1] === "bundle" || BUNDLE.test(title) ? "bundle" : DLC.test(title) ? "dlc" : "game";
  const meta: OfferMeta = { kind, slug: path[1] === "bundle" ? `bundle/${path[2]}` : path[2] };
  if (title) meta.title = title;

  if (!/\bproduct__available\b/.test(classes) || !/\bproduct__purchasable\b/.test(classes)) {
    return { productId, status: "unavailable", meta };
  }
  const final = amount(attribute(segment, "data-price"), region.currency);
  if (final === null) return { productId, reason: "unreadable_price" };
  if (final.minor === 0) return { productId, status: "no_price", meta };
  // No base price is a full price, unless the price says it is a sale (it ends): then the card is
  // broken, as is a base price that does not read.
  const hasBase = segment.includes("data-base-price=");
  if (!hasBase && final.endsAt !== null) return { productId, reason: "sale_without_base_price" };
  const base = hasBase ? amount(attribute(segment, "data-base-price"), region.currency) : final;
  if (base === null) return { productId, reason: "unreadable_price" };
  if (final.minor > base.minor) return { productId, reason: "final_above_base" };
  const discounted = final.minor < base.minor;
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: base.minor,
    finalMinor: final.minor,
    // Rounded down, so a paid price never reads as 100% off.
    discountPercent: discounted ? Math.max(1, Math.floor((100 * (base.minor - final.minor)) / base.minor)) : 0,
    saleEndsAt: discounted ? final.endsAt : null,
    meta,
  };
}

/** Every product card on a page, keeping the first of a product the page repeats. */
export function parseCards(html: string, region: Region): ParseResult & { cards: number } {
  const cards = [...html.matchAll(/<article class="([^"]{0,300})" data-product-id="([^"]{0,64})"/g)];
  if (cards.length > MAX_CARDS) throw new FetchFailure(`nuuvem page with ${cards.length} cards`, true);
  const offers = new Map<string, Offer>();
  const rejected: ParseResult["rejected"] = [];
  cards.forEach((card, index) => {
    const productId = card[2];
    if (!NUUVEM_PRODUCT_ID.test(productId)) {
      // A fixed placeholder: the store's text never reaches the logs.
      rejected.push({ productId: "?", reason: "bad_id" });
      return;
    }
    const end = index + 1 < cards.length ? cards[index + 1].index : html.length;
    const parsed = parseCard(card[1], productId, html.slice(card.index, Math.min(end, card.index + 40_000)), region);
    if (parsed === null) return;
    if ("reason" in parsed) rejected.push(parsed);
    else if (!offers.has(parsed.productId)) offers.set(parsed.productId, parsed);
  });
  return { offers: [...offers.values()], rejected, cards: cards.length };
}

/**
 * The listing's own pager (`data-pager`): the page it answered and the listing's page count. A
 * page without it, or answering another page (a redirect to page 1), is not the page asked for.
 */
export function pager(html: string, page: number): { totalPages: number; totalCount: number } {
  const value = attribute(html, "data-pager");
  const current = value?.current_page;
  const totalPages = value?.total_pages;
  const totalCount = value?.total_count;
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000;
  if (!count(current) || !count(totalPages) || !count(totalCount)) throw new FetchFailure("nuuvem page without its pager", true);
  if (current !== page) throw new FetchFailure(`nuuvem page ${page} answered as another page`, true);
  return { totalPages, totalCount };
}

/** The publisher filter's values, in the store's order. */
export function publishers(html: string): string[] {
  const found = [...html.matchAll(/<input type="radio" name="publishers" id="[^"]*" value="([^"]{1,200})"/g)].map((match) => match[1]);
  return [...new Set(found)].filter(isSlug);
}

/** Further pages 2..last of a listing, within robots.txt's 30. */
function pagesOf(region: Region, sweep: SweepKind, listing: Listing, last: number): PlanEntry[] {
  return Array.from({ length: Math.min(last, MAX_PAGES) - 1 }, (_, index) => listingEntry(region, sweep, listing, index + 2));
}

/** The store's page size. */
const PAGE_SIZE = 20;

/**
 * Reads one listing page. Page 1 of a publisher or promo listing plans the rest of it; each read
 * of the catalog's page 1 (whose own pages the publishers cover) plans one batch of publishers
 * and the next batch of its chain. A publisher past 30 pages is split by platform once; past that its tail is
 * an anomaly.
 */
export function parseListingPage(html: string, region: Region, sweep: SweepKind, listing: Listing, page: number, entry: PlanEntry): ListingParse & { next: PlanEntry[] } {
  if (!html.includes(`/${locale(region)}/`)) throw new FetchFailure("nuuvem page without the region's store links", true);
  const { totalPages, totalCount } = pager(html, page);
  if (totalPages !== Math.ceil(totalCount / PAGE_SIZE)) throw new FetchFailure("nuuvem pager with a page count that does not match its product count", true);
  const { cards, ...parsed } = parseCards(html, region);
  // The pager and the cards must agree: a page inside the listing holds cards (none is a block or
  // a broken render), a page past its end holds none (the listing shrank mid-sweep: empty by
  // right). The promo listing is never empty.
  if (page > totalPages) {
    if (cards > 0) throw new FetchFailure(`nuuvem ${listing.kind} page ${page} with products past the listing's end`, true);
    // Only a publisher may have nothing (in a region, or left after a shrink): the catalog and the
    // promo listing never do.
    if (listing.kind !== "publisher") throw new FetchFailure(`nuuvem ${listing.kind} listing without products`, true);
    return { offers: [], rejected: [], next: [], confirmedEmpty: true };
  }
  if (cards === 0) throw new FetchFailure(`nuuvem ${listing.kind} page ${page} without products`, true);
  if (cards > Math.min(PAGE_SIZE, totalCount - PAGE_SIZE * (page - 1))) {
    throw new FetchFailure(`nuuvem ${listing.kind} page ${page} with more products than its pager counts`, true);
  }
  if (page !== 1) return { ...parsed, next: [] };
  const last = totalPages;
  const next: PlanEntry[] = [];
  if (listing.kind === "promo") {
    // HOT reads the first 30 pages of what is on sale; the full sweep covers the rest.
    next.push(...pagesOf(region, sweep, listing, last));
  } else if (listing.kind === "publisher") {
    if (listing.platform === undefined && last > MAX_PAGES) {
      next.push(...PLATFORMS.map((platform) => listingEntry(region, sweep, { ...listing, platform }, 1)));
    } else {
      if (last > MAX_PAGES) parsed.rejected.push({ productId: entry.key, reason: `over_cap_${last - MAX_PAGES}_pages_unreachable` });
      next.push(...pagesOf(region, sweep, listing, last));
    }
  } else if (listing.kind === "index" && sweep === "full") {
    // The catalog's filter is the one list of publishers; a thin one would leave publishers out.
    const all = publishers(html);
    if (all.length < MIN_PUBLISHERS) throw new FetchFailure(`nuuvem catalog with only ${all.length} publishers`, true);
    const batch = listing.batch ?? 0;
    next.push(...all.filter((slug) => batchOf(slug) === batch).map((publisher) => listingEntry(region, sweep, { kind: "publisher", publisher }, 1)));
    const following = nextBatch(batch);
    if (following !== null) next.push(listingEntry(region, sweep, { kind: "index", batch: following }, 1));
  }
  return { ...parsed, next };
}
