import { displayToMinor, parsePriceJson } from "../../prices/money";
import {
  FetchFailure,
  type ListingParse,
  type Offer,
  type OfferMeta,
  type ParseResult,
  type PlanEntry,
  type Region,
  type Rejected,
} from "../../prices/types";
import {
  EA_LISTING_MAX,
  EA_PAGE_SIZE,
  EA_SUBSCRIPTION_ID,
  eaGameIdOf,
  eaListingPage,
  eaOffsetOf,
  type EaSubscriptionLevel,
} from "./plan";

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

const DISCOUNT_TOLERANCE = 1;

/** The platform entry for purchases in the EA app (the others link out to Steam, consoles, Epic). */
const EA_APP_PLATFORM = "EA-APP";

function parseJson(body: string): Record<string, unknown> {
  try {
    const data = parsePriceJson(body);
    if (isRecord(data)) {
      return data;
    }
  } catch {}
  // Akamai block pages and challenges are HTML.
  throw new FetchFailure("ea:unparseable", true);
}

/**
 * drop-api silently falls back to the caller's geo-IP country for an unknown
 * `override-country-code`, so a currency other than the region's fails the whole response rather
 * than storing another country's price.
 */
function priceOffer(
  productId: string,
  price: unknown,
  region: Region,
  meta: OfferMeta,
  free: boolean,
): Offer | Rejected {
  // EA says "no EA app price" with `price: null` (mobile and console games) or `price: {}`;
  // a missing or mistyped field is a broken entry and must not overwrite a stored price.
  if (price !== null && !isRecord(price)) {
    return { productId, reason: "bad_price_field" };
  }
  if (price === null || Object.keys(price).length === 0) {
    // Listed on ea.com but not sold in the EA app in this region (retired, console-only, …).
    return free
      ? { productId, status: "no_price", meta }
      : { productId, status: "unavailable", meta };
  }
  const p = price as EaPrice;
  if (p.currency !== region.currency) {
    throw new FetchFailure(
      `ea:currency_mismatch:${region.code}/${region.currency}/${String(p.currency)}`,
      false,
    );
  }
  if (typeof p.displayTotal !== "string" || typeof p.displayTotalWithDiscount !== "string") {
    return { productId, reason: "missing_display_price" };
  }
  const initialMinor = displayToMinor(p.displayTotal, region.currency);
  const finalMinor = displayToMinor(p.displayTotalWithDiscount, region.currency);
  if (
    initialMinor === null ||
    finalMinor === null ||
    !Number.isSafeInteger(initialMinor) ||
    !Number.isSafeInteger(finalMinor)
  ) {
    return { productId, reason: `bad_price:${p.displayTotal}/${p.displayTotalWithDiscount}` };
  }
  if (typeof p.discountPercentage !== "number") {
    return { productId, reason: "missing_discount" };
  }
  const unconfirmedZero: Pick<Rejected, "priceOnly" | "unconfirmedZero"> =
    finalMinor === 0 &&
    Number.isInteger(p.discountPercentage) &&
    p.discountPercentage >= 0 &&
    p.discountPercentage <= 100
      ? { priceOnly: true, unconfirmedZero: true }
      : {};
  if (initialMinor === 0 && finalMinor === 0) {
    // Free (Apex Legends' $0.00 edition, stated 0%): listed without a price.
    return p.discountPercentage === 0
      ? { productId, status: "no_price", meta }
      : { productId, reason: `discount_mismatch:${p.discountPercentage}/0`, ...unconfirmedZero };
  }
  if (initialMinor < finalMinor) {
    return { productId, reason: "base_below_final" };
  }
  const computed =
    finalMinor === initialMinor
      ? 0
      : finalMinor === 0
        ? 100
        : Math.min(99, Math.max(1, Math.round((100 * (initialMinor - finalMinor)) / initialMinor)));
  const confirmed =
    finalMinor === 0
      ? p.discountPercentage === 100
      : p.discountPercentage >= computed - DISCOUNT_TOLERANCE &&
        p.discountPercentage <= computed + DISCOUNT_TOLERANCE;
  if (!confirmed) {
    return {
      productId,
      reason: `discount_mismatch:${String(p.discountPercentage)}/${computed}`,
      ...unconfirmedZero,
    };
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

function push(result: ParseResult, offer: Offer | Rejected): void {
  if ("reason" in offer) {
    result.rejected.push(offer);
  } else {
    result.offers.push(offer);
  }
}

function slugOf(value: unknown): string | null {
  return typeof value === "string" && /^[a-z0-9-]+$/.test(value) ? value : null;
}

export function parseEaListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const data = parseJson(body);
  if (
    !Array.isArray(data.items) ||
    typeof data.totalItems !== "number" ||
    !Number.isSafeInteger(data.totalItems) ||
    data.totalItems < 0
  ) {
    throw new FetchFailure("broken_ea:list_shape", false);
  }
  const total = data.totalItems;
  if (total > EA_LISTING_MAX) {
    throw new FetchFailure(`broken_ea:list_total_${total}`, false);
  }
  const offset = eaOffsetOf(entry);
  if (data.items.length === 0 && offset >= total) {
    return { offers: [], rejected: [], confirmedEmpty: true };
  }
  const result: ListingParse = { offers: [], rejected: [], total };
  if (offset === 0) {
    const sweep = entry.key.startsWith("ea:recheck:") ? "recheck" : "list";
    result.next = [];
    for (let next = EA_PAGE_SIZE; next < total; next += EA_PAGE_SIZE) {
      result.next.push(eaListingPage(region, next, sweep));
    }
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
  // One unconfirmed zero is that game's own fault. Several on one listing page point to the store.
  if (result.rejected.filter(({ priceOnly }) => priceOnly).length > 1) {
    for (const rejected of result.rejected) delete rejected.priceOnly;
  }
  return result;
}

export function parseEaGameDetail(body: string, region: Region, entry: PlanEntry): ParseResult {
  const game = parseJson(body);
  const gameId = eaGameIdOf(entry);
  if (gameId === null || game.slug !== gameId.split("/")[1]) {
    throw new FetchFailure(`ea:detail_mismatch:${entry.key}/${String(game.slug)}`, false);
  }
  const addonsInfo = game.addonsInfo;
  if (
    !Array.isArray(game.platformDetails) ||
    !(addonsInfo === undefined || (isRecord(addonsInfo) && Array.isArray(addonsInfo.items)))
  ) {
    throw new FetchFailure("broken_ea:detail_shape", false);
  }
  const free = game.isFreeToPlay === true;
  const result: ParseResult = { offers: [], rejected: [] };

  const records = (items: unknown[]): Record<string, unknown>[] => {
    if (!items.every(isRecord)) throw new FetchFailure("broken_ea:detail_shape", false);
    return items;
  };
  const platforms = records(game.platformDetails);
  const eaApp = platforms.find((platform) => platform.slug === EA_APP_PLATFORM);
  if (eaApp !== undefined && !Array.isArray(eaApp.editions)) {
    throw new FetchFailure("broken_ea:detail_shape", false);
  }
  const editions = eaApp === undefined ? [] : records(eaApp.editions as unknown[]);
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
    push(
      result,
      priceOffer(
        `${gameId}:${editionSlug}`,
        edition.price,
        region,
        meta,
        free || edition.isFree === true,
      ),
    );
  }

  const addons =
    isRecord(game.addonsInfo) && Array.isArray(game.addonsInfo.items)
      ? records(game.addonsInfo.items)
      : [];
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

/** A special-edition entry also names the game it belongs to (`externalSystemSlug`). */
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
    for (const productId of eaSubscriptionProductIds(item)) {
      availability.push({ productId, plans: [EA_SUBSCRIPTION_ID[level]] });
    }
  }
  return { availability, total: data.totalItems };
}

export function eaSubscriptionProductIds(item: unknown): string[] {
  if (!isRecord(item)) return [];
  const franchise = slugOf(item.franchiseSlug);
  if (!franchise) return [];
  return [...new Set([slugOf(item.slug), slugOf(item.externalSystemSlug)])].flatMap((slug) =>
    slug === null ? [] : [`${franchise}/${slug}`],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
