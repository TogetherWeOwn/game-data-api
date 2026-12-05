import { CURRENCY_EXPONENT } from "../../prices/money";
import { FetchFailure, type ListingParse, type Offer, type OfferMeta, type ParseResult, type PlanEntry, type Region } from "../../prices/types";
import { isRecord, parseJson } from "../shared";
import { NUUVEM_PRODUCT_ID, campaignEntries, homeEntry, isSlug, sellersEntry } from "./plan";

/** The best-seller widget normally holds 12 cards and campaigns hold four. */
const MAX_CARDS = 60;
/** Product types that are not games: store credit and gift cards. */
const NOT_GAMES = /\b(?:gift ?card|coins?|subscription)\b/i;
/**
 * The listing does not say whether an `/item/` is a game, DLC or a bundle (only a filter would,
 * at a read per type): names that say so are kept out of catalog links.
 */
const DLC = /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion|Pack|Upgrade|Add-?On)\b/i;
const BUNDLE = /\b(?:Bundle|Collection|Trilogy|Anthology|Double Pack|Triple Pack)\b|^Complete\b/i;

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
  cards.forEach((card) => {
    const productId = card[2];
    if (!NUUVEM_PRODUCT_ID.test(productId)) {
      // A fixed placeholder: the store's text never reaches the logs.
      rejected.push({ productId: "?", reason: "bad_id" });
      return;
    }
    const end = html.indexOf("</article>", card.index);
    const parsed = parseCard(card[1], productId, end === -1 ? "" : html.slice(card.index, Math.min(end, card.index + 40_000)), region);
    if (parsed === null) return;
    if ("reason" in parsed) rejected.push(parsed);
    else if (!offers.has(parsed.productId)) offers.set(parsed.productId, parsed);
  });
  return { offers: [...offers.values()], rejected, cards: cards.length };
}

/** Fastly can still serve cards after their stated end. Leave those offers unconfirmed. */
export function parseNuuvemListing(body: string, region: Region, entry: PlanEntry, fetchedAt = Date.now()): ListingParse {
  if (entry.key === homeEntry(region).key) {
    if (!body.includes(`data-nuuvem-lazy-load-url="${sellersEntry(region).url}"`)) {
      throw new FetchFailure("nuuvem homepage without its regional widgets", true);
    }
    return { offers: [], rejected: [], next: campaignEntries(body, region), confirmedEmpty: true };
  }

  const sellers = entry.key === sellersEntry(region).key;
  if (!sellers && body.trim() === "") return { offers: [], rejected: [], confirmedEmpty: true };
  // A retired campaign may return a different highlight, including a non-product banner.
  const widget = sellers
    ? /^\s*<section id="home-products-best-sellers"(?=[\s>])/
    : /^\s*<section id="(?:campaign|banner)-[0-9a-f]{24}"(?=[\s>])/;
  if (!widget.test(body)) throw new FetchFailure("nuuvem response without its widget", true);

  const { cards, offers, rejected } = parseCards(body, region);
  if (cards === 0 && (sellers || body.trimStart().startsWith('<section id="campaign-'))) {
    throw new FetchFailure("nuuvem product widget without cards", true);
  }
  const current = offers.filter((offer) => offer.status !== "priced" || offer.saleEndsAt == null || offer.saleEndsAt > fetchedAt);
  return { offers: current, rejected, confirmedEmpty: current.length === 0 ? true : undefined };
}
