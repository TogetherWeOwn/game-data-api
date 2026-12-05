export const PROVIDERS = ["igdb", "steam", "gog", "epic", "xbox", "psn", "eshop", "humble", "fanatical", "gmg", "2game", "allyouplay", "dreamgame", "gamesplanet", "indiegala", "joybuggy", "planetplay", "nuuvem", "macgamestore", "newegg", "wingamestore", "gamersgate", "gamebillet", "fortuna", "discover", "muve", "gamesporium", "zoom", "fireflower", "playsum", "rockstar", "zapagames", "ubisoft", "ea", "battlenet"] as const;
export const MAX_MAPPING_BATCH_IDS = 100;
// Fits 100 maximum-length store IDs even when astral characters are escaped as surrogate pairs.
export const MAX_MAPPING_BATCH_BYTES = 320 * 1024;
const GAME_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

/** A lower-case catalog game ID (UUID). */
export const isGameId = (id: string): boolean => GAME_ID.test(id);

/** Providers linked from the store's own listing (src/catalog/storelinks.ts), never from IGDB. */
export const STORE_LINKED_PROVIDERS = ["humble", "fanatical", "allyouplay", "joybuggy", "planetplay", "nuuvem", "macgamestore", "newegg"] as const;
export type StoreLinkedProvider = (typeof STORE_LINKED_PROVIDERS)[number];

export function isStoreLinkedProvider(value: string): value is StoreLinkedProvider {
  return STORE_LINKED_PROVIDERS.some((provider) => provider === value);
}

/**
 * Resellers linked by the Steam app id or title they list (src/catalog/resellerlinks.ts), never
 * from IGDB.
 */
export const RESELLER_LINKED_PROVIDERS = ["gmg", "2game", "dreamgame", "gamesplanet", "indiegala", "wingamestore", "gamersgate", "gamebillet", "fortuna", "discover", "muve", "gamesporium", "zoom", "fireflower", "playsum", "rockstar", "zapagames", "ubisoft", "ea", "battlenet"] as const;
export type ResellerLinkedProvider = (typeof RESELLER_LINKED_PROVIDERS)[number];

export function isResellerLinkedProvider(value: string): value is ResellerLinkedProvider {
  return RESELLER_LINKED_PROVIDERS.some((provider) => provider === value);
}

/** Every provider whose links come from a store's own data, which IGDB imports leave alone. */
export const LISTING_LINKED_PROVIDERS = [...STORE_LINKED_PROVIDERS, ...RESELLER_LINKED_PROVIDERS] as const;
export type Provider = (typeof PROVIDERS)[number];
export type StoreSource = "steam" | "gog";
export type CatalogSource = StoreSource | "igdb";

export interface ExternalId {
  provider: Provider;
  external_id: string;
}

export interface StoreGame {
  external_id: string;
  name: string;
}

export interface IgdbGame {
  external_id: string;
  name: string;
  metadata: {
    first_release_date: number | null;
    genres: string[];
    platforms: string[];
    cover_image_id?: string | null;
    screenshot_image_ids?: string[];
    igdb_game_url?: string;
  };
  external_ids: ExternalId[];
  app_store_ids?: string[];
}

export function isProvider(value: string): value is Provider {
  return PROVIDERS.some((provider) => provider === value);
}

export function normalizeNumericExternalId(value: unknown): string | null {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  return /^[1-9][0-9]{0,20}$/.test(trimmed) ? trimmed : null;
}

export function normalizeExternalId(provider: Provider, value: unknown): string | null {
  if (provider === "igdb" || provider === "steam" || provider === "gog") return normalizeNumericExternalId(value);
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  // Shopify handles keep the title's symbols ("darkest-dungeon®-the-crimson-court") and run to
  // 255 characters: the same rule as GAMESPORIUM_PRODUCT_ID, so every priced product can link.
  if (provider === "gamesporium") return /^[^\s/?#%]{1,255}$/u.test(trimmed) ? trimmed : null;
  return /^[\w][\w.:/-]{0,199}$/.test(trimmed) ? trimmed : null;
}

/** App Store pages identify the exact app, including separate Arcade and Mac editions. */
export function appStoreIdFromUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || !["apps.apple.com", "itunes.apple.com"].includes(url.hostname)) return null;
  return /^\/(?:[a-z]{2}\/)?app\/(?:[^/]+\/)?id([1-9][0-9]{0,20})\/?$/.exec(url.pathname)?.[1] ?? null;
}

export function externalKey(id: ExternalId): string {
  return `${id.provider}:${id.external_id}`;
}

export function searchName(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

/** Longest slug titleSlug makes; longer titles are cut. */
export const TITLE_SLUG_MAX = 72;

export function titleSlug(name: string, max: number = TITLE_SLUG_MAX): string {
  return name
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, max)
    .replace(/-$/, "");
}
