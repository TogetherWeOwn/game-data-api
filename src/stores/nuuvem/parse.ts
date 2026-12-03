import { CURRENCY_EXPONENT } from "../../prices/money";
import { FetchFailure, type Offer, type OfferMeta, type ParseResult, type PlanEntry, type Region } from "../../prices/types";
import { isRecord, parseJson } from "../shared";
import { CHAINS, MAX_PAGES, NUUVEM_PRODUCT_ID, PLATFORMS, isSlug, listingEntry, locale, type Listing, type SweepKind } from "./plan";

/** A listing page holds 20 cards; more is not a store listing page. */
const MAX_CARDS = 60;
/** Product types that are not games: store credit and gift cards. */
const NOT_GAMES = /\b(?:gift ?card|coins?|subscription)\b/i;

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
  const meta: OfferMeta = { kind: path[1] === "bundle" ? "bundle" : "game", slug: path[1] === "bundle" ? `bundle/${path[2]}` : path[2] };
  if (typeof product.name === "string" && product.name.trim()) meta.title = product.name.trim().slice(0, 512);

  if (!/\bproduct__available\b/.test(classes) || !/\bproduct__purchasable\b/.test(classes)) {
    return { productId, status: "unavailable", meta };
  }
  const final = amount(attribute(segment, "data-price"), region.currency);
  if (final === null) return { productId, reason: "unreadable_price" };
  if (final.minor === 0) return { productId, status: "no_price", meta };
  const baseAttribute = attribute(segment, "data-base-price");
  const base = baseAttribute === null ? final : amount(baseAttribute, region.currency);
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
      rejected.push({ productId: productId.slice(0, 100) || "?", reason: "bad_id" });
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

/** The last page a listing's pagination links to (1 when it has none). */
export function lastPage(html: string, entry: PlanEntry): number {
  const path = new URL(entry.url).pathname.replace(/\/page\/\d+$/, "");
  let last = 1;
  for (const match of html.matchAll(/href="(?:https:\/\/www\.nuuvem\.com)?([^"?#]{1,400})\/page\/(\d{1,4})"/g)) {
    if (match[1] === path) last = Math.max(last, Number(match[2]));
  }
  return last;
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

/**
 * Reads one listing page. Page 1 of a publisher or promo listing plans the rest of it; the
 * catalog's page 1 (whose own pages the publishers cover) starts the publisher chains, and each
 * publisher's page 1 continues its chain. A publisher past 30 pages is split by platform once;
 * past that its tail is an anomaly.
 */
export function parseListingPage(html: string, region: Region, sweep: SweepKind, listing: Listing, page: number, entry: PlanEntry): ParseResult & { next: PlanEntry[] } {
  if (!html.includes(`/${locale(region)}/`)) throw new FetchFailure("nuuvem page without the region's store links", true);
  const { cards, ...parsed } = parseCards(html, region);
  // A later page exists only because page 1 linked it, and the promo listing is never empty: no
  // cards there is a block or a broken render. A publisher's page 1 may be empty in a region.
  if (cards === 0 && (page > 1 || listing.kind === "promo")) {
    throw new FetchFailure(`nuuvem ${listing.kind} page ${page} without products`, true);
  }
  if (page !== 1) return { ...parsed, next: [] };
  const last = lastPage(html, entry);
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
  }
  if (sweep === "full" && (listing.kind === "index" || (listing.kind === "publisher" && listing.platform === undefined))) {
    const all = publishers(html);
    const position = listing.kind === "index" ? -1 : all.indexOf(listing.publisher);
    const chained = listing.kind === "index" ? all.slice(0, CHAINS) : position >= 0 ? all.slice(position + CHAINS, position + CHAINS + 1) : [];
    if (listing.kind === "index" && all.length < 100) throw new FetchFailure(`nuuvem catalog with only ${all.length} publishers`, true);
    next.push(...chained.map((publisher) => listingEntry(region, sweep, { kind: "publisher", publisher }, 1)));
  }
  return { ...parsed, next };
}
