import type { PlanEntry, Region } from "../../prices/types";

export const EA_API = "https://drop-api.ea.com";

/** drop-api rejects `limit` above 20. */
export const EA_PAGE_SIZE = 20;

export const EA_LISTING_MAX = 1000;

export const EA_SUBSCRIPTION_CAP: Readonly<Record<EaSubscriptionLevel, number>> = {
  "ea-play": 120,
  "ea-play-pro": 140,
};

export type EaSubscriptionLevel = "ea-play" | "ea-play-pro";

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

export function eaListingPage(
  region: Region,
  offset: number,
  sweep: "list" | "recheck" = "list",
): PlanEntry {
  return {
    key: `ea:${sweep}:${region.code}:${offset}`,
    url: apiUrl("/game/list", region, { offset: String(offset), limit: String(EA_PAGE_SIZE) }),
  };
}

export function eaOffsetOf(entry: PlanEntry): number {
  return Number(new URL(entry.url).searchParams.get("offset") ?? "0");
}

export function eaListingPlan(region: Region): PlanEntry[] {
  return [eaListingPage(region, 0)];
}

export function eaRecheckPlan(region: Region): PlanEntry[] {
  return [eaListingPage(region, 0, "recheck")];
}

export const EA_PRODUCT_ID = /^[a-z0-9-]+\/[a-z0-9-]+(?::[a-z0-9-]+|\/[a-z0-9-]+)?$/;

export function eaGameId(productId: string): string {
  return productId.split(":", 1)[0].split("/").slice(0, 2).join("/");
}

const DETAIL_KEY = "ea:game:";

export function eaDetailRequest(productId: string, region: Region): PlanEntry {
  const gameId = eaGameId(productId);
  const slug = gameId.split("/")[1] ?? "";
  return {
    key: `${DETAIL_KEY}${region.code}:${gameId}`,
    url: apiUrl(`/game/${encodeURIComponent(slug)}`, region),
  };
}

export function isEaDetailEntry(entry: PlanEntry): boolean {
  return entry.key.startsWith(DETAIL_KEY);
}

export function eaGameIdOf(entry: PlanEntry): string | null {
  if (!entry.key.startsWith(DETAIL_KEY)) {
    return null;
  }
  const gameId = entry.key.slice(entry.key.indexOf(":", DETAIL_KEY.length) + 1);
  return EA_PRODUCT_ID.test(gameId) && !gameId.includes(":") && gameId.split("/").length === 2
    ? gameId
    : null;
}

/** Only a game's own page reports its editions and add-ons. Games move between list pages, so no list page owns one. */
export function eaOwnedProducts(entry: PlanEntry): ((productId: string) => boolean) | undefined {
  const gameId = eaGameIdOf(entry);
  if (gameId === null) return undefined;
  return (productId) =>
    EA_PRODUCT_ID.test(productId) && productId !== gameId && eaGameId(productId) === gameId;
}

/** ea.com picks the country from the visitor, so the region does not change the link. */
export function eaProductUrl(productId: string): string {
  const gameId = eaGameId(productId);
  const addon = productId.includes(":") ? undefined : productId.split("/")[2];
  return addon === undefined
    ? `https://www.ea.com/games/${gameId}`
    : `https://www.ea.com/games/${gameId}/buy/addon/${addon}`;
}

/** Membership does not vary by region, so one region is enough. */
export function eaSubscriptionPlan(
  level: EaSubscriptionLevel,
  region: Region = EA_REGIONS[0],
): PlanEntry[] {
  return pages(EA_SUBSCRIPTION_CAP[level], `ea:sub:${level}`, (offset) =>
    apiUrl("/game/list/subscription", region, {
      subscriptionLevel: level,
      offset: String(offset),
      limit: String(EA_PAGE_SIZE),
    }),
  );
}
