import { FetchFailure, type Offer, type OfferMeta, type ParseResult, type Region } from "../../prices/types";

/** ISO 4217 exponents for every currency an Epic region can return. */
const EXPONENT: Readonly<Record<string, number>> = {
  USD: 2, GBP: 2, EUR: 2, BRL: 2, CAD: 2, AUD: 2, PLN: 2, JPY: 0, KRW: 0,
};

interface EpicTotalPrice {
  discountPrice: number;
  originalPrice: number;
  currencyCode: string;
  currencyInfo?: { decimals?: number } | null;
  fmtPrice?: { originalPrice?: string; discountPrice?: string } | null;
}

interface EpicPromoWindow {
  startDate: string;
  endDate: string;
}

interface EpicElement {
  id: string;
  namespace?: string;
  title?: string;
  offerType?: string;
  effectiveDate?: string | null;
  expiryDate?: string | null;
  productSlug?: string | null;
  catalogNs?: { mappings?: { pageSlug: string; pageType: string }[] | null } | null;
  price?: {
    totalPrice?: EpicTotalPrice | null;
    lineOffers?: { appliedRules?: { endDate?: string | null }[] | null }[] | null;
  } | null;
  promotions?: { promotionalOffers?: { promotionalOffers?: EpicPromoWindow[] }[] } | null;
}

interface EpicSearchResponse {
  errors?: { message?: string }[];
  data?: {
    Catalog?: {
      searchStore?: { paging?: { total?: number }; elements?: EpicElement[] } | null;
      catalogOffer?: EpicElement | null;
    } | null;
  };
}

export interface EpicListingResult extends ParseResult {
  total: number;
  /** Elements on the page, duplicates included: for the page-size check. */
  elements: number;
}

const CHALLENGE_MARKERS = ["_cf_chl_opt", "/cdn-cgi/challenge-platform", "cf_challenge", "Just a moment..."];

/**
 * Returns the JSON text of a store response. A Worker fetch returns raw JSON; `page-read --tier home`
 * returns the JSON inside Firefox's plaintext viewer (`<pre>…</pre>`, HTML-escaped). A Cloudflare
 * challenge counts as a block signal (pipeline §4).
 */
export function unwrapEpicBody(body: string): string {
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{")) return trimmed;
  if (CHALLENGE_MARKERS.some((marker) => body.includes(marker))) {
    throw new FetchFailure("epic: cloudflare challenge", true);
  }
  const pre = /<pre[^>]*>([\s\S]*)<\/pre>/.exec(body);
  if (!pre) throw new FetchFailure("epic: body is neither JSON nor a plaintext viewer page", false);
  return pre[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseJson(body: string): EpicSearchResponse {
  const text = unwrapEpicBody(body);
  try {
    return JSON.parse(text) as EpicSearchResponse;
  } catch {
    throw new FetchFailure("epic: body is not JSON", false);
  }
}

/** Converts Epic's integer amount at `decimals` into ISO minor units; null if that would need rounding. */
export function epicAmountToMinor(amount: number, decimals: number, currency: string): number | null {
  const exponent = Object.hasOwn(EXPONENT, currency) ? EXPONENT[currency] : null;
  if (exponent === null || !Number.isSafeInteger(amount) || amount < 0 || !Number.isInteger(decimals) || decimals < 0 || decimals > 6) {
    return null;
  }
  if (decimals <= exponent) {
    const scaled = amount * 10 ** (exponent - decimals);
    return Number.isSafeInteger(scaled) ? scaled : null;
  }
  const divisor = 10 ** (decimals - exponent);
  return amount % divisor === 0 ? amount / divisor : null;
}

const KIND: Readonly<Record<string, OfferMeta["kind"]>> = {
  BASE_GAME: "game",
  EDITION: "edition",
  ADD_ON: "dlc",
  DLC: "dlc",
  BUNDLE: "bundle",
};

function metaOf(e: EpicElement): OfferMeta {
  const meta: OfferMeta = {};
  if (e.title) meta.title = e.title;
  const slug = e.catalogNs?.mappings?.find((m) => m.pageType === "productHome")?.pageSlug ?? e.productSlug?.replace(/\/home$/, "");
  if (slug && EPIC_SLUG.test(slug)) meta.slug = slug;
  const kind = e.offerType ? KIND[e.offerType] : undefined;
  if (kind) meta.kind = kind;
  return meta;
}

/** Epic product page slugs ("tropico-7-eed6e3"): no dots, slashes or encoding. */
export const EPIC_SLUG = /^[a-z0-9][a-z0-9-]{0,119}$/;

/** Epic sandbox namespaces: short slugs or 32-hex ids. Bounded, since they go into canary URLs. */
const EPIC_NAMESPACE = /^[A-Za-z0-9-]{1,64}$/;

/** Epic offer ids: 32 lower-case hex characters. */
export const EPIC_ID = /^[0-9a-f]{32}$/;
/** searchStore returns at most 40 per request; more is not a store page. */
const EPIC_MAX_PAGE_ELEMENTS = 40;
/** No game costs a million major units; a larger amount is a parse error, not a price. */
const MAX_MINOR = 100_000_000;

const digitsOf = (text: string) => text.replace(/\D/g, "").replace(/^0+(?=\d)/, "") || "0";

function earliest(dates: (string | null | undefined)[]): number | undefined {
  const times = dates.map((d) => (d ? Date.parse(d) : NaN)).filter((t) => !Number.isNaN(t));
  return times.length ? Math.min(...times) : undefined;
}

function parseElement(e: EpicElement, region: Region, now: number, saleEnd: (e: EpicElement) => number | undefined): Offer | { reject: string } {
  const meta = metaOf(e);
  const expires = e.expiryDate ? Date.parse(e.expiryDate) : NaN;
  if (!Number.isNaN(expires) && expires <= now) return { productId: e.id, status: "unavailable", meta };
  const total = e.price?.totalPrice;
  const effective = e.effectiveDate ? Date.parse(e.effectiveDate) : NaN;
  // Not yet on sale: Epic lists placeholders dated 2099 with a price that cannot be bought.
  if (!total || (!Number.isNaN(effective) && effective > now)) return { productId: e.id, status: "no_price", meta };
  if (total.currencyCode !== region.currency) {
    return { reject: "currency_mismatch" };
  }
  const decimals = total.currencyInfo?.decimals ?? EXPONENT[total.currencyCode];
  const finalMinor = epicAmountToMinor(total.discountPrice, decimals, total.currencyCode);
  const initialMinor = epicAmountToMinor(total.originalPrice, decimals, total.currencyCode);
  if (finalMinor === null || initialMinor === null || initialMinor > MAX_MINOR) {
    return { reject: "bad_amount" };
  }
  if (finalMinor > initialMinor) return { reject: "final_above_base" };
  const shown = total.fmtPrice?.discountPrice;
  // The display string is in the currency's own units, so compare it with the ISO minor value.
  if (shown !== undefined && digitsOf(shown) !== String(finalMinor)) {
    return { reject: "display_mismatch" };
  }
  const discountPercent = initialMinor === 0 ? 0 : Math.round(((initialMinor - finalMinor) * 100) / initialMinor);
  return {
    productId: e.id,
    status: "priced",
    currency: total.currencyCode,
    initialMinor,
    finalMinor,
    discountPercent,
    saleEndsAt: finalMinor < initialMinor ? saleEnd(e) : null,
    meta,
  };
}

function collect(elements: EpicElement[], region: Region, now: number, saleEnd: (e: EpicElement) => number | undefined): ParseResult {
  const result: ParseResult = { offers: [], rejected: [] };
  const seen = new Set<string>();
  for (const element of elements) {
    if (typeof element?.id !== "string" || !EPIC_ID.test(element.id)) {
      // Counted, so a page of malformed entries fails the parse-rate check instead of passing empty.
      result.rejected.push({ productId: "?", reason: "malformed_id" });
      continue;
    }
    if (seen.has(element.id)) continue;
    seen.add(element.id);
    const parsed = parseElement(element, region, now, saleEnd);
    if ("reject" in parsed) result.rejected.push({ productId: element.id, reason: parsed.reject });
    else result.offers.push(parsed);
  }
  return result;
}

/** A bounded code for a GraphQL failure: store error text never reaches logs, D1 or replies. */
function graphqlFailure(what: string, response: EpicSearchResponse): FetchFailure {
  const timedOut = response.errors?.some((e) => /timeout/i.test(e.message ?? "")) ?? false;
  return new FetchFailure(`${what}: ${timedOut ? "graphql_timeout" : response.errors?.length ? "graphql_error" : "no_data"}`, false);
}

function searchStoreOf(response: EpicSearchResponse, what: string, maxElements = EPIC_MAX_PAGE_ELEMENTS) {
  const store = response.data?.Catalog?.searchStore;
  if (!store || !Array.isArray(store.elements)) throw graphqlFailure(what, response);
  if (store.elements.length > maxElements) throw new FetchFailure(`${what}: page_too_large`, false);
  const total = store.paging?.total;
  if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) throw new FetchFailure(`${what}: bad_total`, false);
  return store as { paging?: { total?: number }; elements: EpicElement[] };
}

/** One page of the store GraphQL `searchStore` listing for one region. */
export function parseEpicSearchPage(body: string, region: Region, now: number): EpicListingResult {
  const store = searchStoreOf(parseJson(body), "epic search");
  if (store.paging?.total === undefined) {
    // Without the total, a short first page would silently end the sweep.
    throw new FetchFailure("epic search: no_total", false);
  }
  const result = collect(store.elements, region, now, ruleEnd);
  return { ...result, total: store.paging.total, elements: store.elements.length };
}

/**
 * The free-games promotions feed. Its lineOffers carry no rules, so the sale end comes from the
 * promotion window that is running now.
 */
export function parseEpicFreeGames(body: string, region: Region, now: number): ParseResult {
  const store = searchStoreOf(parseJson(body), "epic free games", 200);
  return collect(store.elements, region, now, (e) => {
    const running = (e.promotions?.promotionalOffers ?? [])
      .flatMap((group) => group.promotionalOffers ?? [])
      .filter((w) => Date.parse(w.startDate) <= now && now < Date.parse(w.endDate));
    return earliest(running.map((w) => w.endDate));
  });
}

const ruleEnd = (e: EpicElement) =>
  earliest((e.price?.lineOffers ?? []).flatMap((line) => (line.appliedRules ?? []).map((rule) => rule.endDate)));

/** `catalogOffer` for one offer (the canary's cross-check read). */
export function parseEpicOffer(body: string, region: Region, now: number): ParseResult {
  const response = parseJson(body);
  const offer = response.data?.Catalog?.catalogOffer;
  if (!offer) throw graphqlFailure("epic offer", response);
  return collect([offer], region, now, ruleEnd);
}

/** Offer id → namespace for every element of a search page (needed to ask for one offer). */
export function epicNamespaces(body: string, maxElements?: number): Map<string, string> {
  const store = searchStoreOf(parseJson(body), "epic search", maxElements);
  return new Map(
    store.elements
      .filter((e) => typeof e.id === "string" && EPIC_ID.test(e.id) && typeof e.namespace === "string" && EPIC_NAMESPACE.test(e.namespace))
      .map((e) => [e.id, e.namespace as string]),
  );
}
