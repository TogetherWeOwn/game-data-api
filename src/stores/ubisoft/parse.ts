import { majorToMinor, parsePriceJson } from "../../prices/money";
import {
  FetchFailure,
  type Offer,
  type OfferMeta,
  type ParseResult,
  type PlanEntry,
  type Region,
  type ResponseClass,
} from "../../prices/types";
import { UBISOFT_PRODUCT_ID } from "./sites";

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
  total?: number;
  next?: PlanEntry[];
}

const SUBSCRIPTION_ID: Readonly<Record<string, string>> = {
  "Ubisoft+ Premium": "UBISOFT_PLUS_PREMIUM",
  "Ubisoft+ Classics": "UBISOFT_PLUS_CLASSICS",
};

const INVALID_KEY = "Invalid Application-ID or API key";

/** Challenge and captcha pages come with 403/429/503 on both Ubisoft hosts. */
export function classifyUbisoftResponse(response: { status: number; body: string }): ResponseClass {
  if (response.body.includes(INVALID_KEY)) {
    return "broken";
  }
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.status === 429 ||
    response.status >= 500
  ) {
    return "blocked";
  }
  if (response.status !== 200) {
    return "broken";
  }
  const body = response.body.trimStart();
  return body.startsWith("{") || body.includes('"ALGOLIA_API_KEY"') ? "ok" : "broken";
}

const DISCOUNT_TOLERANCE = 1;

/**
 * - Price 0 is free to play or not yet priced (`no_price`).
 * - Products with no `product_type` are Ubisoft+ subscription SKUs, not games, and are skipped.
 * - Ubisoft publishes no sale end date, so `saleEndsAt` is null.
 */
export function parseUbisoftListing(body: string, region: Region): UbisoftListingResult {
  let data: { hits?: unknown; nbHits?: unknown; message?: unknown };
  try {
    data = parsePriceJson(body) as typeof data;
  } catch {
    throw new FetchFailure("broken_ubisoft:not_index_json", false);
  }
  if (!isRecord(data) || !Array.isArray(data.hits) || typeof data.nbHits !== "number") {
    const message =
      isRecord(data) && typeof data.message === "string" ? data.message : "index_shape";
    throw new FetchFailure(`broken_ubisoft:${message}`, false);
  }

  const hits = data.hits as UbisoftHit[];
  if (hits.length < data.nbHits) {
    throw new FetchFailure(`broken_ubisoft:slice_over_cap:${hits.length}/${data.nbHits}`, false);
  }
  const currency = region.currency;
  const carriers = hits.filter(
    (hit) =>
      isRecord(hit.price) &&
      typeof hit.price[currency] === "number" &&
      majorToMinor(hit.price[currency], currency) !== null,
  );
  if (hits.length > 0 && carriers.length === 0) {
    throw new FetchFailure(`broken_ubisoft:currency_mismatch:${region.code}/${currency}`, false);
  }

  const result: UbisoftListingResult = { offers: [], rejected: [], total: data.nbHits };
  for (const hit of hits) {
    if (typeof hit.id !== "string" || !UBISOFT_PRODUCT_ID.test(hit.id)) {
      result.rejected.push({
        productId: typeof hit.id === "string" ? hit.id : "?",
        reason: "bad_id",
      });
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
  if (
    !isRecord(hit.price) ||
    !(hit.default_price === undefined || hit.default_price === null || isRecord(hit.default_price))
  ) {
    return { productId, reason: "bad_price_map" };
  }
  if (Object.keys(hit.price).length === 0) {
    return { productId, reason: "empty_price_map" };
  }
  if (hit.availability === 0) {
    return { productId, status: "unavailable", meta };
  }
  const finalRaw = hit.price[currency];
  if (finalRaw === undefined) {
    // Every product carries every site currency, so a missing one is a cut-off entry.
    return { productId, reason: "missing_region_currency" };
  }
  const finalMinor = typeof finalRaw === "number" ? majorToMinor(finalRaw, currency) : null;
  if (finalMinor === null) {
    return { productId, reason: `bad_price:${String(finalRaw)}` };
  }
  const baseRaw = isRecord(hit.default_price) ? hit.default_price[currency] : undefined;
  if (finalMinor === 0) {
    if (baseRaw === undefined || baseRaw === null || baseRaw === 0) {
      return { productId, status: "no_price", meta };
    }
    const baseMinor = typeof baseRaw === "number" ? majorToMinor(baseRaw, currency) : null;
    if (baseMinor === null) {
      return { productId, reason: `bad_base_price:${String(baseRaw)}` };
    }
    if (hit.promotion_percentage === 100) {
      return {
        productId,
        status: "priced",
        currency,
        initialMinor: baseMinor,
        finalMinor: 0,
        discountPercent: 100,
        saleEndsAt: null,
        meta,
      };
    }
    return { productId, reason: "unconfirmed_free_price" };
  }
  const initialMinor =
    baseRaw === undefined || baseRaw === null
      ? finalMinor
      : typeof baseRaw === "number"
        ? majorToMinor(baseRaw, currency)
        : null;
  if (initialMinor === null) {
    return { productId, reason: `bad_base_price:${String(baseRaw)}` };
  }
  if (initialMinor < finalMinor) {
    return { productId, reason: "base_below_final" };
  }
  const computed =
    finalMinor === initialMinor
      ? 0
      : Math.min(99, Math.max(1, Math.round((100 * (initialMinor - finalMinor)) / initialMinor)));
  // Ubisoft sends "" for a product that has no promotion.
  const stated = hit.promotion_percentage ?? "";
  if (
    stated !== "" &&
    !(
      typeof stated === "number" &&
      stated >= computed - DISCOUNT_TOLERANCE &&
      stated <= computed + DISCOUNT_TOLERANCE
    )
  ) {
    return { productId, reason: `discount_mismatch:${String(stated)}/${computed}` };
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
    ? hit.partofSubscriptionOffer.filter(
        (plan): plan is string => typeof plan === "string" && plan !== "",
      )
    : [];
  if (plans.length > 0) {
    meta.subscriptions = plans.map(
      (plan) => SUBSCRIPTION_ID[plan] ?? plan.toUpperCase().replace(/\W+/g, "_"),
    );
  }
  if (typeof hit.link === "string") {
    const slug = /store\.ubisoft\.com\/[a-z]+\/([^/]+)\/[0-9a-f]+\.html/.exec(hit.link)?.[1];
    if (slug !== undefined) {
      try {
        meta.slug = decodeURIComponent(slug);
      } catch {}
    }
  }
  return meta;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
