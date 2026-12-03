import type { PlanEntry, Region } from "../../prices/types";

/** EA's own site API behind www.ea.com (`DROP_API_URL`); answers without sign-in. */
export const EA_API = "https://drop-api.ea.com";

/** drop-api rejects `limit` above 20. */
export const EA_PAGE_SIZE = 20;

/**
 * Most games a listing sweep follows. EA lists 204 (2026-12-02); a reported total above this is
 * a changed API, not growth, and fails the sweep as broken.
 */
export const EA_LISTING_MAX = 1000;

/** Subscription catalogues (EA Play 83, EA Play Pro 109 games on 2026-12-02). */
export const EA_SUBSCRIPTION_CAP: Readonly<Record<EaSubscriptionLevel, number>> = {
  "ea-play": 120,
  "ea-play-pro": 140,
};

export type EaSubscriptionLevel = "ea-play" | "ea-play-pro";

/** Subscription ids as stored in `OfferMeta.subscriptions` and the availability table. */
export const EA_SUBSCRIPTION_ID: Readonly<Record<EaSubscriptionLevel, string>> = {
  "ea-play": "EA_PLAY",
  "ea-play-pro": "EA_PLAY_PRO",
};

/**
 * Countries EA prices in, one per currency. drop-api echoes no country, and an ignored
 * `override-country-code` falls back to geo-IP pricing, so the currency is the only proof the
 * override took effect: every region here has a currency no other region uses. Left out: FR, ES,
 * IT, NL (EUR, identical to DE when sampled 2026-12-02), MX and TR (charged in USD), CN (HKD).
 */
export const EA_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "ca", currency: "CAD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "pl", currency: "PLN" },
  { code: "se", currency: "SEK" },
  { code: "dk", currency: "DKK" },
  { code: "no", currency: "NOK" },
  { code: "au", currency: "AUD" },
  { code: "nz", currency: "NZD" },
  { code: "jp", currency: "JPY" },
  { code: "kr", currency: "KRW" },
  { code: "br", currency: "BRL" },
];

function apiUrl(path: string, region: Region, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    locale: "en",
    "override-country-code": region.code.toUpperCase(),
    ...extra,
  });
  return `${EA_API}${path}?${params}`;
}

function pages(cap: number, keyPrefix: string, url: (offset: number) => string): PlanEntry[] {
  const plan: PlanEntry[] = [];
  for (let offset = 0; offset < cap; offset += EA_PAGE_SIZE) {
    plan.push({ key: `${keyPrefix}:${offset}`, url: url(offset) });
  }
  return plan;
}

/** One page of `/game/list`. `sweep` keeps the full and the recheck sweeps' check rows apart. */
export function eaListingPage(region: Region, offset: number, sweep: "list" | "recheck" = "list"): PlanEntry {
  return {
    key: `ea:${sweep}:${region.code}:${offset}`,
    url: apiUrl("/game/list", region, { offset: String(offset), limit: String(EA_PAGE_SIZE) }),
  };
}

/** The page offset of a listing entry. */
export function eaOffsetOf(entry: PlanEntry): number {
  return Number(new URL(entry.url).searchParams.get("offset") ?? "0");
}

/**
 * The bulk sweep for one region: the first page of EA's store game list. Its parse returns the
 * rest of the list as `next`, bounded by the reported total. Each entry carries the game's
 * lowest-priced edition: ~11 requests for ~200 games. drop-api sends an ETag and `max-age=600`.
 */
export function eaListingPlan(region: Region): PlanEntry[] {
  return [eaListingPage(region, 0)];
}

/**
 * The daily recheck (the runner's HOT sweep): the same listing, but every listed game's detail is
 * read too, so edition and add-on prices are confirmed even when the game's own price is unchanged.
 */
export function eaRecheckPlan(region: Region): PlanEntry[] {
  return [eaListingPage(region, 0, "recheck")];
}

/** EA product ids: `<franchise>/<game>`, `<franchise>/<game>:<edition>`, `<franchise>/<game>/<addon>`. */
export const EA_PRODUCT_ID = /^[a-z0-9-]+\/[a-z0-9-]+(?::[a-z0-9-]+|\/[a-z0-9-]+)?$/;

/** The game id (`<franchise>/<game>`) any EA product id belongs to. */
export function eaGameId(productId: string): string {
  return productId.split(":", 1)[0].split("/").slice(0, 2).join("/");
}

const DETAIL_KEY = "ea:game:";

/**
 * Product detail for one game: every edition and add-on with its price. Read when the game is new
 * or its listing entry changed (pipeline §2.1), and daily by the recheck. Accepts any of its ids.
 */
export function eaDetailRequest(productId: string, region: Region): PlanEntry {
  const gameId = eaGameId(productId);
  const slug = gameId.split("/")[1] ?? "";
  return {
    key: `${DETAIL_KEY}${region.code}:${gameId}`,
    url: apiUrl(`/game/${encodeURIComponent(slug)}`, region),
  };
}

/** The game id a detail entry was planned for, or null for any other entry. */
export function isEaDetailEntry(entry: PlanEntry): boolean {
  return entry.key.startsWith(DETAIL_KEY);
}

export function eaGameIdOf(entry: PlanEntry): string | null {
  if (!entry.key.startsWith(DETAIL_KEY)) {
    return null;
  }
  const gameId = entry.key.slice(entry.key.indexOf(":", DETAIL_KEY.length) + 1);
  return EA_PRODUCT_ID.test(gameId) && !gameId.includes(":") && gameId.split("/").length === 2 ? gameId : null;
}

/**
 * The product's page on ea.com: the game page for a game or edition, the add-on's buy page for an
 * add-on. ea.com picks the country from the visitor, so the region does not change the link.
 */
export function eaProductUrl(productId: string): string {
  const gameId = eaGameId(productId);
  const addon = productId.includes(":") ? undefined : productId.split("/")[2];
  return addon === undefined
    ? `https://www.ea.com/games/${gameId}`
    : `https://www.ea.com/games/${gameId}/buy/addon/${addon}`;
}

/** EA Play / EA Play Pro catalogue pages. Membership does not vary by region, so one region is enough. */
export function eaSubscriptionPlan(level: EaSubscriptionLevel, region: Region = EA_REGIONS[0]): PlanEntry[] {
  return pages(EA_SUBSCRIPTION_CAP[level], `ea:sub:${level}`, (offset) =>
    apiUrl("/game/list/subscription", region, {
      subscriptionLevel: level,
      offset: String(offset),
      limit: String(EA_PAGE_SIZE),
    }),
  );
}
