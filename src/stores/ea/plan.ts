import type { PlanEntry, Region } from "../../prices/types";

/** EA's own site API behind www.ea.com (`DROP_API_URL`); answers without sign-in. */
export const EA_API = "https://drop-api.ea.com";

/** drop-api rejects `limit` above 20. */
export const EA_PAGE_SIZE = 20;

/**
 * Pages planned per listing sweep. EA lists 204 games (2026-12-02); 240 leaves room for
 * growth, and a `totalItems` above it is reported as a truncated sweep.
 */
export const EA_LISTING_CAP = 240;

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
 * Countries EA prices in, with the currency drop-api answers in for each (checked live via
 * `override-country-code`). MX and TR are charged in USD; CN gets HKD and is left out.
 */
export const EA_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "ca", currency: "CAD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "fr", currency: "EUR" },
  { code: "es", currency: "EUR" },
  { code: "it", currency: "EUR" },
  { code: "nl", currency: "EUR" },
  { code: "pl", currency: "PLN" },
  { code: "se", currency: "SEK" },
  { code: "dk", currency: "DKK" },
  { code: "no", currency: "NOK" },
  { code: "au", currency: "AUD" },
  { code: "nz", currency: "NZD" },
  { code: "jp", currency: "JPY" },
  { code: "kr", currency: "KRW" },
  { code: "br", currency: "BRL" },
  { code: "mx", currency: "USD" },
  { code: "tr", currency: "USD" },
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

/**
 * The bulk sweep for one region: every page of EA's store game list. Each entry carries the
 * game's lowest-priced edition, so one sweep is 12 requests for ~200 games. drop-api sends
 * an ETag and `max-age=600`, so the engine can use conditional GETs.
 */
export function eaListingPlan(region: Region): PlanEntry[] {
  return pages(EA_LISTING_CAP, `ea:list:${region.code}`, (offset) =>
    apiUrl("/game/list", region, { offset: String(offset), limit: String(EA_PAGE_SIZE) }),
  );
}

/** EA product ids: `<franchise>/<game>`, `<franchise>/<game>:<edition>`, `<franchise>/<game>/<addon>`. */
export const EA_PRODUCT_ID = /^[a-z0-9-]+\/[a-z0-9-]+(?::[a-z0-9-]+|\/[a-z0-9-]+)?$/;

/** The game id (`<franchise>/<game>`) any EA product id belongs to. */
export function eaGameId(productId: string): string {
  return productId.split(":", 1)[0].split("/").slice(0, 2).join("/");
}

const DETAIL_KEY = "ea:game:";

/**
 * Product detail for one game: every edition and add-on with its price. Read only when the
 * game is new or its listing entry changed (pipeline §2.1). Accepts any of the game's ids.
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
