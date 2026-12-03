import { majorToMinor } from "../../prices/money";
import {
  FetchFailure,
  type Offer,
  type OfferMeta,
  type ParseResult,
  type PlanEntry,
  type Region,
  type ResponseClass,
} from "../../prices/types";
import { ubisoftSlices } from "./plan";
import { UBISOFT_PRODUCT_ID } from "./sites";

/** One Algolia hit, as far as the parser trusts it. Every field is checked before use. */
interface UbisoftHit {
  id?: unknown;
  name?: unknown;
  Edition?: unknown;
  dlcType?: unknown;
  link?: unknown;
  product_type?: unknown;
  price?: unknown;
  default_price?: unknown;
  promotion_percentage?: unknown;
  availability?: unknown;
  partofSubscriptionOffer?: unknown;
}

export interface UbisoftListingResult extends ParseResult {
  /**
   * Products the index (or slice) says it holds. Left out when the page hands off to `next`
   * slices, so the runner's empty-page-with-total block check does not fire on the hand-off.
   */
  total?: number;
  /** Per-product-type slices when the index holds more than one page returns. */
  next?: PlanEntry[];
}

/** Ubisoft+ plan names as the index spells them, mapped to stored subscription ids. */
const SUBSCRIPTION_ID: Readonly<Record<string, string>> = {
  "Ubisoft+ Premium": "UBISOFT_PLUS_PREMIUM",
  "Ubisoft+ Classics": "UBISOFT_PLUS_CLASSICS",
};

const INVALID_KEY = "Invalid Application-ID or API key";

/**
 * Store-specific response classes. Throttling, 401/403 and server errors are blocks. A rejected
 * search key, a redirect (the config page moved) and a 200 page that is neither Algolia JSON nor
 * a store page with the search config (the store changed) are `broken`: alert, no back-off.
 * Challenge and captcha pages come with 403/429/503 on both Ubisoft hosts.
 */
export function classifyUbisoftResponse(response: { status: number; body: string }): ResponseClass {
  if (response.body.includes(INVALID_KEY)) {
    return "broken";
  }
  if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500) {
    return "blocked";
  }
  if (response.status !== 200) {
    return "broken";
  }
  const body = response.body.trimStart();
  return body.startsWith("{") || body.includes('"ALGOLIA_API_KEY"') ? "ok" : "broken";
}

/** A stated percent may differ from the recomputed one by rounding, never by more. */
const DISCOUNT_TOLERANCE = 1;

/**
 * Turns one Ubisoft search-index response into offers for `region`.
 *
 * - `price` is the current price and `default_price` the base, both keyed by currency.
 * - A product without the region's currency is not sold there (`unavailable`).
 * - Price 0 is free to play or not yet priced (`no_price`).
 * - Products with no `product_type` are Ubisoft+ subscription SKUs, not games, and are skipped.
 * - Ubisoft+ membership goes to `meta.subscriptions`.
 * - Ubisoft publishes no sale end date, so `saleEndsAt` is null.
 * - An index holding more than one page returns per-product-type slices as `next`; a slice
 *   that is itself over the cap fails as `broken` before anything commits, so no product loses
 *   its last confirmation to a partial read.
 * - A hit whose price map is missing or malformed is rejected, never written as unavailable.
 */
export function parseUbisoftListing(body: string, region: Region, entry?: PlanEntry): UbisoftListingResult {
  let data: { hits?: unknown; nbHits?: unknown; message?: unknown };
  try {
    data = JSON.parse(body);
  } catch {
    throw new FetchFailure("ubisoft:unparseable", true);
  }
  if (!Array.isArray(data.hits) || typeof data.nbHits !== "number") {
    const message = typeof data.message === "string" ? data.message : "no hits";
    throw new FetchFailure(`${message.includes(INVALID_KEY) ? "broken_" : ""}ubisoft:${message}`, false);
  }

  const hits = data.hits as UbisoftHit[];
  const currency = region.currency;
  const maps = hits.filter((hit) => isRecord(hit.price));
  if (maps.length > 0 && maps.filter((hit) => currency in (hit.price as object)).length * 2 < maps.length) {
    // Most products lack the region's currency: the region/site map is wrong, not the store.
    throw new FetchFailure(`broken_ubisoft:currency_mismatch:${region.code}/${currency}`, false);
  }

  if (hits.length < data.nbHits) {
    const slices = entry === undefined ? [] : ubisoftSlices(entry);
    if (slices.length > 0) {
      // The slices re-read every product; this page's partial hits are dropped.
      return { offers: [], rejected: [], next: slices };
    }
    // A slice over the cap cannot be completed: commit nothing rather than a partial read.
    throw new FetchFailure(`broken_ubisoft:slice_over_cap:${hits.length}/${data.nbHits}`, false);
  }

  const result: UbisoftListingResult = { offers: [], rejected: [], total: data.nbHits };
  for (const hit of hits) {
    if (typeof hit.id !== "string" || !UBISOFT_PRODUCT_ID.test(hit.id)) {
      result.rejected.push({ productId: typeof hit.id === "string" ? hit.id : "?", reason: "bad_id" });
      continue;
    }
    const kind = kindOf(hit);
    if (kind === null) {
      continue;
    }
    const offer = toOffer(hit.id, hit, currency, metaOf(hit, kind));
    if ("reason" in offer) {
      result.rejected.push(offer);
    } else {
      result.offers.push(offer);
    }
  }
  return result;
}

function toOffer(
  productId: string,
  hit: UbisoftHit,
  currency: string,
  meta: OfferMeta,
): Offer | { productId: string; reason: string } {
  if (!isRecord(hit.price) || !(hit.default_price === undefined || hit.default_price === null || isRecord(hit.default_price))) {
    return { productId, reason: "bad_price_map" };
  }
  const finalRaw = hit.price[currency];
  if (finalRaw === undefined || hit.availability === 0) {
    // A valid map without the region's currency: not sold there.
    return { productId, status: "unavailable", meta };
  }
  const finalMinor = typeof finalRaw === "number" ? majorToMinor(finalRaw, currency) : null;
  if (finalMinor === null) {
    return { productId, reason: `bad_price:${String(finalRaw)}` };
  }
  if (finalMinor === 0) {
    return { productId, status: "no_price", meta };
  }
  const baseRaw = isRecord(hit.default_price) ? hit.default_price[currency] : undefined;
  const initialMinor =
    baseRaw === undefined || baseRaw === null ? finalMinor : typeof baseRaw === "number" ? majorToMinor(baseRaw, currency) : null;
  if (initialMinor === null) {
    return { productId, reason: `bad_base_price:${String(baseRaw)}` };
  }
  if (initialMinor < finalMinor) {
    return { productId, reason: "base_below_final" };
  }
  const computed = Math.round((1 - finalMinor / initialMinor) * 100);
  const stated = hit.promotion_percentage;
  if (typeof stated === "number" && Math.abs(stated - computed) > DISCOUNT_TOLERANCE) {
    return { productId, reason: `discount_mismatch:${stated}/${computed}` };
  }
  return {
    productId,
    status: "priced",
    currency,
    initialMinor,
    finalMinor,
    discountPercent: computed,
    saleEndsAt: null,
    meta,
  };
}

function kindOf(hit: UbisoftHit): OfferMeta["kind"] | null {
  switch (hit.product_type) {
    case "Games":
      return "game";
    case "DLCs":
      return hit.dlcType === "currency" ? "currency" : "dlc";
    default:
      return null;
  }
}

function metaOf(hit: UbisoftHit, kind: OfferMeta["kind"]): OfferMeta {
  const meta: OfferMeta = { kind };
  if (typeof hit.name === "string") {
    meta.title = hit.name;
  }
  if (typeof hit.Edition === "string" && hit.Edition !== "") {
    meta.edition = hit.Edition;
  }
  const plans = Array.isArray(hit.partofSubscriptionOffer)
    ? hit.partofSubscriptionOffer.filter((plan): plan is string => typeof plan === "string" && plan !== "")
    : [];
  if (plans.length > 0) {
    meta.subscriptions = plans.map((plan) => SUBSCRIPTION_ID[plan] ?? plan.toUpperCase().replace(/\W+/g, "_"));
  }
  if (typeof hit.link === "string") {
    // https://store.ubisoft.com/us/<slug>/<id>.html?lang=en_US
    const slug = /store\.ubisoft\.com\/[a-z]+\/([^/]+)\/[0-9a-f]+\.html/.exec(hit.link)?.[1];
    if (slug !== undefined) {
      try {
        meta.slug = decodeURIComponent(slug);
      } catch {
        // A malformed escape: the slug is only a link hint, so leave it out.
      }
    }
  }
  return meta;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
