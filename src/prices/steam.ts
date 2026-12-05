import { displayToMinor, hundredthsToMinor } from "./money";
import type { BatchAdapter, CanaryResult, Offer, ParseResult, PlanEntry, Region } from "./types";

/**
 * Steam storefront `appdetails` with `filters=price_overview` is the store's own public JSON and
 * the only filter that accepts many appids per request. Requests above ~240 ids return HTTP 500
 * (measured 2026-12-02), so batches stay at 100.
 */
export const STEAM_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "jp", currency: "JPY" },
  { code: "br", currency: "BRL" },
  { code: "ca", currency: "CAD" },
];

const STORE_ORIGIN = "https://store.steampowered.com";

interface SteamPriceOverview {
  currency?: unknown;
  initial?: unknown;
  final?: unknown;
  discount_percent?: unknown;
  initial_formatted?: unknown;
  final_formatted?: unknown;
}

function parseEntry(productId: string, entry: unknown, region: Region): Offer | string {
  if (typeof entry !== "object" || entry === null) {
    return "missing";
  }
  const { success, data } = entry as { success?: unknown; data?: unknown };
  if (success === false) {
    return { productId, status: "unavailable" };
  }
  if (success !== true) {
    return "bad_success_flag";
  }
  // A listed app without a price comes back as exactly `data: []` in batched requests. Any other
  // shape is rejected, so a format change can never overwrite known prices with "no price".
  if (Array.isArray(data) && data.length === 0) {
    return { productId, status: "no_price" };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return "unexpected_data_shape";
  }
  const overview = (data as { price_overview?: unknown }).price_overview;
  if (typeof overview !== "object" || overview === null || Array.isArray(overview)) {
    return "unexpected_data_shape";
  }

  const { currency, initial, final, discount_percent: discount } = overview as SteamPriceOverview;
  if (typeof currency !== "string" || currency !== region.currency) {
    return "currency_mismatch";
  }
  if (typeof initial !== "number" || typeof final !== "number" || typeof discount !== "number") {
    return "non_numeric_price";
  }
  const initialMinor = hundredthsToMinor(initial, currency);
  const finalMinor = hundredthsToMinor(final, currency);
  if (initialMinor === null || finalMinor === null) {
    return "inexact_minor_units";
  }
  if (!Number.isInteger(discount) || discount < 0 || discount > 100 || finalMinor > initialMinor) {
    return "inconsistent_discount";
  }
  if (discount === 0 && initialMinor !== finalMinor) {
    return "inconsistent_discount";
  }
  if (discount === 100 && finalMinor !== 0) {
    return "inconsistent_discount";
  }
  // Steam rounds the percentage (measured 2026-12-02: within 0.47 points on 2,545 discounts).
  if (discount > 0 && (initialMinor === 0 || Math.abs(discount - (1 - finalMinor / initialMinor) * 100) > 1)) {
    return "inconsistent_discount";
  }
  // Cross-check the numeric fields against the store's own display strings.
  const { final_formatted: finalFormatted, initial_formatted: initialFormatted } = overview as SteamPriceOverview;
  // Cross-check against Steam's display string. The one observed wordy form, "Free" (theHunter:
  // Call of the Wild, 2026-12-02: the store sells it at $2.99 and the word describes an
  // owners-only package), leaves the numeric fields to the discount check; any other display that
  // does not read as exactly this amount is rejected.
  if (typeof finalFormatted !== "string") {
    return "formatted_final_mismatch";
  }
  if (finalFormatted !== "Free" && displayToMinor(finalFormatted, currency) !== finalMinor) {
    return "formatted_final_mismatch";
  }
  if (typeof initialFormatted === "string" && initialFormatted !== "" && displayToMinor(initialFormatted, currency) !== initialMinor) {
    return "formatted_initial_mismatch";
  }

  return { productId, status: "priced", currency, initialMinor, finalMinor, discountPercent: discount };
}

export const steamAdapter: BatchAdapter = {
  mode: "batch",
  store: "steam",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  maxBatch: 100,
  regions: STEAM_REGIONS,
  productIdPattern: /^[1-9][0-9]{0,9}$/,
  productUrl: (productId, region) => `${STORE_ORIGIN}/app/${productId}/?cc=${region}`,
  productUrlById: true,

  batchUrl(productIds, region) {
    const url = new URL("/api/appdetails", STORE_ORIGIN);
    url.searchParams.set("appids", productIds.join(","));
    url.searchParams.set("filters", "price_overview");
    url.searchParams.set("cc", region.code);
    return url.toString();
  },

  parseBatch: parseSteamBatch,
  canary: steamCanary,
};

function parseSteamBatch(body: string, productIds: readonly string[], region: Region): ParseResult {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Steam appdetails returned a non-object body");
  }
  const result: ParseResult = { offers: [], rejected: [] };
  for (const productId of productIds) {
    const outcome = parseEntry(productId, (parsed as Record<string, unknown>)[productId], region);
    if (typeof outcome === "string") {
      result.rejected.push({ productId, reason: outcome });
    } else {
      result.offers.push(outcome);
    }
  }
  return result;
}

/** HOT products the canary prices: the head of Steam's own top sellers list. */
export const STEAM_CANARY_HOT = 20;
/**
 * A known paid game every canary must price in USD (Cyberpunk 2077), so a response that prices
 * only hardware or a few stray apps cannot pass. If Steam ever delists it, the canary fails loudly
 * and the anchor is replaced.
 */
export const STEAM_CANARY_ANCHOR = "1091500";
/** A top sellers page (100 rows, bundles skipped) returning fewer appids than this is broken. */
const STEAM_CANARY_MIN_LISTED = 50;
/** Below this share of priced or validly unpriced HOT products the price endpoint counts as broken. */
const STEAM_CANARY_MIN_PARSE_RATE = 0.8;

/**
 * Live route canary (pipeline §3a) on the same direct storefront route the refreshes use: the top
 * sellers listing page, then its first HOT appids and the anchor game priced through one batched
 * appdetails read in the US. `success: false` on a top seller counts as a failure.
 */
async function steamCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const failures: string[] = [];
  const listing = parseSteamSearchPage(await read({ key: "steam:canary:topsellers", url: steamSearchUrl("topsellers", 0) }));
  if (listing.appids.length < STEAM_CANARY_MIN_LISTED) {
    failures.push(`top sellers listing returned ${listing.appids.length} appids`);
  }
  const hot = [...new Set(listing.appids)].slice(0, STEAM_CANARY_HOT);
  const ids = hot.includes(STEAM_CANARY_ANCHOR) ? hot : [...hot, STEAM_CANARY_ANCHOR];
  const us = STEAM_REGIONS[0];
  const prices = parseSteamBatch(await read({ key: "steam:canary:hot", url: steamAdapter.batchUrl(ids, us) }), ids, us);

  const byId = new Map(prices.offers.map((offer) => [offer.productId, offer]));
  const healthy = hot.filter((appid) => {
    const status = byId.get(appid)?.status;
    return status === "priced" || status === "no_price";
  });
  if (hot.length > 0 && healthy.length / hot.length < STEAM_CANARY_MIN_PARSE_RATE) {
    const reasons = hot
      .filter((appid) => !healthy.includes(appid))
      .slice(0, 5)
      .map((appid) => `${appid}:${byId.get(appid)?.status ?? prices.rejected.find((entry) => entry.productId === appid)?.reason}`);
    failures.push(`HOT appdetails parse rate ${healthy.length}/${hot.length} (${reasons.join(", ")})`);
  }
  // Free and unlisted-price titles are valid, but a HOT list where none is priced means prices vanished.
  if (hot.length > 0 && !hot.some((appid) => appid !== STEAM_CANARY_ANCHOR && byId.get(appid)?.status === "priced")) {
    failures.push("HOT appdetails priced no top seller besides the anchor");
  }
  const anchor = byId.get(STEAM_CANARY_ANCHOR);
  if (anchor?.status !== "priced") {
    const reason = anchor?.status ?? prices.rejected.find((entry) => entry.productId === STEAM_CANARY_ANCHOR)?.reason;
    failures.push(`anchor ${STEAM_CANARY_ANCHOR} not priced (${reason})`);
  }
  return { failures, storeCalls: 2, productsChecked: ids.length };
}

export const STEAM_APPID = /^[1-9][0-9]{0,9}$/;

/** Steam store search JSON, 100 results per page (the store's own listing, ranked by Steam). */
export function steamSearchUrl(listing: "topsellers" | "reviews", start: number): string {
  const url = new URL("/search/results/", STORE_ORIGIN);
  url.searchParams.set("query", "");
  url.searchParams.set("start", String(start));
  url.searchParams.set("count", "100");
  url.searchParams.set("infinite", "1");
  url.searchParams.set("cc", "us");
  url.searchParams.set("l", "english");
  if (listing === "topsellers") {
    url.searchParams.set("filter", "topsellers");
  } else {
    url.searchParams.set("category1", "998");
    url.searchParams.set("sort_by", "Reviews_DESC");
  }
  return url.toString();
}

/** Appids in listing order. Bundle rows carry several comma-joined ids and are skipped. */
export function parseSteamSearchPage(body: string): { appids: string[]; totalCount: number } {
  const parsed = JSON.parse(body) as { success?: unknown; results_html?: unknown; total_count?: unknown };
  if (parsed.success !== 1 && parsed.success !== true) {
    throw new Error("Steam search returned success=false");
  }
  if (typeof parsed.results_html !== "string" || typeof parsed.total_count !== "number") {
    throw new Error("Steam search returned an unexpected shape");
  }
  const appids: string[] = [];
  for (const match of parsed.results_html.matchAll(/data-ds-appid="([0-9,]+)"/g)) {
    if (STEAM_APPID.test(match[1])) {
      appids.push(match[1]);
    }
  }
  return { appids, totalCount: parsed.total_count };
}
