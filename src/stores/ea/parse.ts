import { displayToMinor } from "../../prices/money";
import { FetchFailure, type Offer, type OfferMeta, type ParseResult, type PlanEntry, type Region } from "../../prices/types";
import { EA_LISTING_CAP, EA_SUBSCRIPTION_ID, eaGameIdOf, type EaSubscriptionLevel } from "./plan";

/** One product's membership in a subscription catalogue. */
export interface SubscriptionAvailability {
  productId: string;
  plans: string[];
}

/** drop-api's price object: display strings only, no numeric amount. */
interface EaPrice {
  displayTotal?: unknown;
  displayTotalWithDiscount?: unknown;
  discountPercentage?: unknown;
  currency?: unknown;
}

type Rejection = { productId: string; reason: string };

/** A stated percent may differ from the recomputed one by rounding, never by more. */
const DISCOUNT_TOLERANCE = 1;

/** The platform entry for purchases in the EA app (the others link out to Steam, consoles, Epic). */
const EA_APP_PLATFORM = "EA-APP";

function parseJson(body: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(body);
    if (isRecord(data)) {
      return data;
    }
  } catch {
    // fall through
  }
  // Akamai block pages and challenges are HTML.
  throw new FetchFailure("ea:unparseable", true);
}

/**
 * Converts one drop-api price to an offer. drop-api silently falls back to the caller's
 * geo-IP country for an unknown `override-country-code`, so a currency other than the
 * region's fails the whole response rather than storing another country's price.
 */
function priceOffer(productId: string, price: unknown, region: Region, meta: OfferMeta, free: boolean): Offer | Rejection {
  if (!isRecord(price) || Object.keys(price).length === 0) {
    // Listed on ea.com but not sold in the EA app in this region (retired, console-only, …).
    return free ? { productId, status: "no_price", meta } : { productId, status: "unavailable", meta };
  }
  const p = price as EaPrice;
  if (p.currency !== region.currency) {
    throw new FetchFailure(`ea:currency_mismatch:${region.code}/${region.currency}/${String(p.currency)}`, false);
  }
  if (typeof p.displayTotal !== "string" || typeof p.displayTotalWithDiscount !== "string") {
    return { productId, reason: "missing_display_price" };
  }
  const initialMinor = displayToMinor(p.displayTotal, region.currency);
  const finalMinor = displayToMinor(p.displayTotalWithDiscount, region.currency);
  if (initialMinor === null || finalMinor === null) {
    return { productId, reason: `bad_price:${p.displayTotal}/${p.displayTotalWithDiscount}` };
  }
  if (finalMinor === 0) {
    return { productId, status: "no_price", meta };
  }
  if (initialMinor < finalMinor) {
    return { productId, reason: "base_below_final" };
  }
  const computed = Math.round((1 - finalMinor / initialMinor) * 100);
  if (typeof p.discountPercentage === "number" && Math.abs(p.discountPercentage - computed) > DISCOUNT_TOLERANCE) {
    return { productId, reason: `discount_mismatch:${p.discountPercentage}/${computed}` };
  }
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor,
    finalMinor,
    discountPercent: computed,
    // EA publishes no sale end date on its store pages or drop-api.
    saleEndsAt: null,
    meta,
  };
}

function push(result: ParseResult, offer: Offer | Rejection): void {
  if ("reason" in offer) {
    result.rejected.push(offer);
  } else {
    result.offers.push(offer);
  }
}

function slugOf(value: unknown): string | null {
  return typeof value === "string" && /^[a-z0-9-]+$/.test(value) ? value : null;
}

/**
 * One page of `/game/list`: one offer per game (product id `<franchise>/<game>`, the path of its
 * ea.com page) at its lowest-priced edition. A game whose entry changed is re-read with
 * `parseEaGameDetail`.
 */
export function parseEaListing(body: string, region: Region): ParseResult & { total: number } {
  const data = parseJson(body);
  if (!Array.isArray(data.items) || typeof data.totalItems !== "number") {
    throw new FetchFailure("ea:no_items", false);
  }
  const result: ParseResult & { total: number } = { offers: [], rejected: [], total: data.totalItems };
  if (data.totalItems > EA_LISTING_CAP) {
    result.rejected.push({ productId: "*", reason: `listing_truncated:${EA_LISTING_CAP}/${data.totalItems}` });
  }
  for (const item of data.items as unknown[]) {
    const slug = isRecord(item) ? slugOf(item.slug) : null;
    const franchise = isRecord(item) ? slugOf(item.franchiseSlug) : null;
    if (!isRecord(item) || slug === null || franchise === null) {
      result.rejected.push({ productId: slug ?? "?", reason: "missing_slug" });
      continue;
    }
    const productId = `${franchise}/${slug}`;
    const meta: OfferMeta = { kind: "game", slug };
    if (typeof item.title === "string") {
      meta.title = item.title;
    }
    push(result, priceOffer(productId, item.price, region, meta, item.isFreeToPlay === true));
  }
  return result;
}

/**
 * `/game/{slug}`: every EA app edition (`<franchise>/<game>:<edition>`) and every add-on
 * (`<franchise>/<game>/<addon>`, bundles and currency kept apart from DLC) with its own price.
 * The game id comes from the request entry, so detail ids always extend the listing's id.
 */
export function parseEaGameDetail(body: string, region: Region, entry: PlanEntry): ParseResult {
  const game = parseJson(body);
  const gameId = eaGameIdOf(entry);
  if (gameId === null || game.slug !== gameId.split("/")[1]) {
    throw new FetchFailure(`ea:detail_mismatch:${entry.key}/${String(game.slug)}`, false);
  }
  const free = game.isFreeToPlay === true;
  const result: ParseResult = { offers: [], rejected: [] };

  const platforms = Array.isArray(game.platformDetails) ? game.platformDetails.filter(isRecord) : [];
  const eaApp = platforms.find((platform) => platform.slug === EA_APP_PLATFORM);
  const editions = eaApp && Array.isArray(eaApp.editions) ? eaApp.editions.filter(isRecord) : [];
  for (const edition of editions) {
    const editionSlug = slugOf(edition.slug);
    if (editionSlug === null) {
      result.rejected.push({ productId: gameId, reason: "edition_without_slug" });
      continue;
    }
    const meta: OfferMeta = { kind: "edition", slug: game.slug };
    if (typeof edition.name === "string") {
      meta.edition = edition.name;
    }
    if (typeof game.name === "string") {
      meta.title = meta.edition === undefined ? game.name : `${game.name} - ${meta.edition}`;
    }
    push(result, priceOffer(`${gameId}:${editionSlug}`, edition.price, region, meta, free || edition.isFree === true));
  }

  const addons = isRecord(game.addonsInfo) && Array.isArray(game.addonsInfo.items) ? game.addonsInfo.items.filter(isRecord) : [];
  for (const addon of addons) {
    const addonSlug = slugOf(addon.slug);
    if (addonSlug === null) {
      result.rejected.push({ productId: gameId, reason: "addon_without_slug" });
      continue;
    }
    const type = isRecord(addon.addonType) ? addon.addonType.slug : undefined;
    const kind = type === "bundle-packs" ? "bundle" : type === "currency" ? "currency" : "dlc";
    const meta: OfferMeta = { kind, slug: addonSlug };
    if (typeof addon.title === "string") {
      meta.title = addon.title;
    }
    push(result, priceOffer(`${gameId}/${addonSlug}`, addon.price, region, meta, false));
  }
  return result;
}

/**
 * One page of `/game/list/subscription`: the games in an EA Play tier, as listing product ids.
 * A special-edition entry also names the game it belongs to (`externalSystemSlug`).
 */
export function parseEaSubscriptionPage(
  body: string,
  level: EaSubscriptionLevel,
): { availability: SubscriptionAvailability[]; total: number } {
  const data = parseJson(body);
  if (!Array.isArray(data.items) || typeof data.totalItems !== "number") {
    throw new FetchFailure("ea:no_items", false);
  }
  const availability: SubscriptionAvailability[] = [];
  for (const item of data.items as unknown[]) {
    const franchise = isRecord(item) ? slugOf(item.franchiseSlug) : null;
    if (!isRecord(item) || franchise === null) {
      continue;
    }
    for (const slug of new Set([slugOf(item.slug), slugOf(item.externalSystemSlug)])) {
      if (slug !== null) {
        availability.push({ productId: `${franchise}/${slug}`, plans: [EA_SUBSCRIPTION_ID[level]] });
      }
    }
  }
  return { availability, total: data.totalItems };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
