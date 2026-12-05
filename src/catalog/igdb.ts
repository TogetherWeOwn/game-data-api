import { isIgdbImageId } from "../images/model";
import { igdbGameUrl } from "./attribution";
import { appStoreIdFromUrl, externalKey, normalizeExternalId, normalizeNumericExternalId, type IgdbGame, type Provider } from "./model";
import { CatalogSourceError, displayName, object, sourceJson } from "./stores";

const TWITCH_TOKEN = "https://id.twitch.tv/oauth2/token";
const IGDB_API = "https://api.igdb.com/v4";
const HELIX_API = "https://api.twitch.tv/helix";
const GAME_PAGE_SIZE = 100;
const EXTERNAL_PAGE_SIZE = 500;
// One request per second per deployed environment leaves room on the shared Twitch app for TWO web.
const REQUEST_INTERVAL_MS = 1_010;
/** Popularity and Helix pages are small; anything larger is rejected before parsing. */
const SMALL_RESPONSE_BYTES = 1024 * 1024;
/** A token response is a few hundred bytes. */
const TOKEN_RESPONSE_BYTES = 16 * 1024;
// Nintendo's 7001 title IDs exclude DLC (7005) and bundles (7007).
const ESHOP_TITLE_ID = /^7001\d{10}$/;

// Exact US paths and IGDB identities verified in docs/evidence/eshop-slug-references.md.
const ESHOP_US_SLUGS = new Map([
  ["/us/store/products/disney-dreamlight-valley-switch", { igdbId: "198506", id: "70010000033556" }],
  ["/store/products/disney-dreamlight-valley-switch", { igdbId: "198506", id: "70010000033556" }],
  ["/us/store/products/hollow-knight-switch", { igdbId: "14593", id: "70010000003208" }],
  ["/us/store/products/stardew-valley-switch", { igdbId: "17000", id: "70010000001801" }],
  ["/games/detail/stardew-valley-switch", { igdbId: "17000", id: "70010000001801" }],
  ["/us/store/products/celeste-switch", { igdbId: "26226", id: "70010000006442" }],
  ["/games/detail/celeste-switch", { igdbId: "26226", id: "70010000006442" }],
]);

export interface IgdbCredentials {
  IGDB_CLIENT_ID?: string;
  IGDB_CLIENT_SECRET?: string;
}

export function hasIgdbCredentials(env: IgdbCredentials): boolean {
  return Boolean(env.IGDB_CLIENT_ID?.trim() && env.IGDB_CLIENT_SECRET?.trim());
}

interface Token {
  clientId: string;
  value: string;
  expiresAt: number;
}

// This isolate-local cache holds only the token string and its expiration.
let tokenCache: Token | undefined;

const LEGACY_STORES = new Map<number, Provider>([
  [1, "steam"], [5, "gog"], [11, "xbox"], [26, "epic"], [31, "xbox"], [36, "psn"],
]);

function idNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new CatalogSourceError("invalid_igdb_cursor");
  }
  return value;
}

function eshopIdFromUrl(url: URL): string | undefined {
  if (url.origin === "https://ec.nintendo.com") {
    return /^\/[a-z]{2}\/[a-z]{2}\/titles\/(7\d{13})\/?$/i.exec(url.pathname)?.[1];
  }
  if (url.origin === "https://www.nintendo.com" || url.origin === "https://nintendo.com") {
    return /^\/(?:(?:[a-z]{2}|[a-z]{2}-[a-z]{2})\/)?store\/products\/(7\d{13})\/?$/i.exec(url.pathname)?.[1];
  }
}

function eshopExternalId(igdbId: string, uid: unknown, value: unknown): string | null {
  const id = normalizeNumericExternalId(uid);
  const explicitUid = id && /^7\d{13}$/.test(id) ? id : null;
  const parsed = typeof value === "string" ? URL.parse(value) : null;
  const url = parsed && !parsed.username && !parsed.password ? parsed : null;
  const slug = url?.origin === "https://www.nintendo.com" ? ESHOP_US_SLUGS.get(url.pathname.replace(/\/$/, "")) : undefined;
  if (slug && slug.igdbId !== igdbId) return null;
  const urlId = slug?.id ?? (url ? eshopIdFromUrl(url) : undefined);
  if (explicitUid && urlId && explicitUid !== urlId) return null;
  const candidate = explicitUid ?? urlId;
  return candidate && ESHOP_TITLE_ID.test(candidate) ? candidate : null;
}

function sourceProvider(row: Record<string, unknown>): Provider | "appstore" | undefined {
  const name = displayName(object(row.external_game_source).name)?.toLowerCase();
  if (name) {
    if (name === "steam") return "steam";
    if (name === "gog" || name === "gog.com") return "gog";
    if (/^(microsoft( store)?|xbox( store| marketplace)?)$/.test(name)) return "xbox";
    if (/^epic games?( store)?$/.test(name)) return "epic";
    if (/^playstation store(?:\b|$)/.test(name)) return "psn";
    if (/^(nintendo )?eshop(?:\b|$)/.test(name)) return "eshop";
    if (/^(?:apple )?(?:app store|itunes)(?: \((?:ios|mac)\))?$/.test(name)) return "appstore";
  }
  if (appStoreIdFromUrl(row.url)) return "appstore";
  const legacy = typeof row.category === "number" ? LEGACY_STORES.get(row.category) : undefined;
  if (legacy) return legacy;

  if (typeof row.url !== "string") return;
  try {
    const url = new URL(row.url);
    if (url.protocol !== "https:") return;
    if (url.hostname === "store.nintendo.com" || url.hostname === "ec.nintendo.com" || url.hostname === "eshop.nintendo.net" ||
        (/^(www\.)?nintendo\.(com|co\.uk|co\.jp)$/.test(url.hostname) && /\/(store\/products|games\/detail)\//.test(url.pathname))) {
      return "eshop";
    }
  } catch {
    // An unrecognized source or malformed URL does not establish a mapping.
  }
}

function names(values: unknown): string[] {
  return Array.isArray(values)
    ? [...new Set(values.map((value) => displayName(object(value).name)).filter((name) => name !== null))].sort()
    : [];
}

export function readIgdbGame(raw: unknown): IgdbGame {
  const row = object(raw);
  const external_id = String(idNumber(row.id));
  const name = displayName(row.name);
  if (!name) throw new CatalogSourceError("invalid_igdb_game");
  const gameUrl = igdbGameUrl(row.url);
  const cover = object(row.cover).image_id;
  const screenshots = Array.isArray(row.screenshots) ? row.screenshots : [];
  const websiteUrls = (Array.isArray(row.websites) ? row.websites : []).map((website) => object(website).url);
  const appStoreIds = websiteUrls.map(appStoreIdFromUrl).filter((id) => id !== null);
  const eshopIds = [...new Set(websiteUrls.map((url) => eshopExternalId(external_id, null, url)).filter((id) => id !== null))];
  return {
    external_id,
    name,
    metadata: {
      first_release_date: typeof row.first_release_date === "number" && Number.isSafeInteger(row.first_release_date)
        ? row.first_release_date : null,
      genres: names(row.genres),
      platforms: names(row.platforms),
      cover_image_id: isIgdbImageId(cover) ? cover : null,
      screenshot_image_ids: [...new Set(screenshots.map((shot) => object(shot).image_id).filter(isIgdbImageId))],
      ...(gameUrl ? { igdb_game_url: gameUrl } : {}),
    },
    external_ids: eshopIds.map((external_id) => ({ provider: "eshop", external_id })),
    ...(appStoreIds.length ? { app_store_ids: [...new Set(appStoreIds)].sort() } : {}),
  };
}

export class IgdbClient {
  private nextRequestAt = 0;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  static fromEnv(env: IgdbCredentials, fetcher: typeof fetch = fetch): IgdbClient | null {
    const clientId = env.IGDB_CLIENT_ID?.trim();
    const clientSecret = env.IGDB_CLIENT_SECRET?.trim();
    return clientId && clientSecret ? new IgdbClient(clientId, clientSecret, fetcher) : null;
  }

  private async token(): Promise<Token> {
    if (tokenCache?.clientId === this.clientId && tokenCache.expiresAt > Date.now()) {
      return tokenCache;
    }
    const body = object(await sourceJson(this.fetcher, TWITCH_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.clientId, client_secret: this.clientSecret, grant_type: "client_credentials",
      }),
    }, TOKEN_RESPONSE_BYTES));
    if (typeof body.access_token !== "string" || !/^[\w.+/=-]{1,2048}$/.test(body.access_token) ||
        typeof body.expires_in !== "number" || !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0 ||
        typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
      throw new CatalogSourceError("invalid_igdb_token");
    }
    tokenCache = { clientId: this.clientId, value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return tokenCache;
  }

  // The D1 refresh lease keeps IGDB pages serial across queue invocations.
  async waitForNextRequest(): Promise<void> {
    const delay = this.nextRequestAt - Date.now();
    if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }

  private async request(url: string, body?: string, maxBytes?: number, retryAuth = true): Promise<unknown> {
    const token = await this.token().catch((error: unknown) => {
      if (error instanceof CatalogSourceError && /^upstream_http_40[13]$/.test(error.code)) {
        throw new CatalogSourceError("igdb_token_rejected");
      }
      throw error;
    });
    await this.waitForNextRequest();
    this.nextRequestAt = Date.now() + REQUEST_INTERVAL_MS;
    try {
      return await sourceJson(this.fetcher, url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "Client-ID": this.clientId,
          Authorization: `Bearer ${token.value}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "text/plain" }),
        },
        body,
      }, maxBytes);
    } catch (error) {
      if (!retryAuth || !(error instanceof CatalogSourceError) || error.code !== "upstream_http_401") throw error;
      if (tokenCache === token) tokenCache = undefined;
      return this.request(url, body, maxBytes, false);
    }
  }

  private async query(
    endpoint: "games" | "external_games" | "popularity_primitives", query: string, maxBytes?: number,
  ): Promise<unknown[]> {
    const result = await this.request(`${IGDB_API}/${endpoint}`, query, maxBytes);
    if (!Array.isArray(result)) throw new CatalogSourceError("invalid_igdb_page");
    return result;
  }

  /** A Twitch Helix GET with the same app token. Helix has its own rate limit, separate from IGDB's. */
  async helix(path: "games/top" | "streams", params: Record<string, string>): Promise<unknown> {
    return this.request(`${HELIX_API}/${path}?${new URLSearchParams(params)}`, undefined, SMALL_RESPONSE_BYTES);
  }

  /** The top `limit` IGDB popularity primitives of one type, highest value first. */
  async popularity(type: number, limit: number): Promise<{ igdb_id: number; value: number }[]> {
    const rows = await this.query("popularity_primitives",
      `fields game_id,value,popularity_type; where popularity_type = ${type}; sort value desc; limit ${limit};`,
      SMALL_RESPONSE_BYTES);
    if (rows.length > limit) throw new CatalogSourceError("invalid_igdb_popularity");
    const entries = new Map<number, number>();
    for (const raw of rows) {
      const row = object(raw);
      const value = row.value;
      if (row.popularity_type !== type || typeof value !== "number" || !Number.isFinite(value)) {
        throw new CatalogSourceError("invalid_igdb_popularity");
      }
      const id = idNumber(row.game_id);
      if (!entries.has(id)) entries.set(id, value);
    }
    return [...entries].map(([igdb_id, value]) => ({ igdb_id, value }));
  }

  async dumps(endpoint?: "games" | "genres" | "platforms"): Promise<unknown> {
    return this.request(`${IGDB_API}/${endpoint === undefined ? "dumps" : `dumps/${endpoint}`}`);
  }

  async page(cursor: number): Promise<{ games: IgdbGame[]; nextCursor: number | null }> {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new CatalogSourceError("invalid_igdb_cursor");
    const rows = await this.query("games",
      `fields id,name,first_release_date,genres.name,platforms.name,cover.image_id,screenshots.image_id,url,websites.url; where id > ${cursor}; sort id asc; limit ${GAME_PAGE_SIZE};`);
    const games = rows.map(readIgdbGame);
    assertPageOrder(games.map((game) => Number(game.external_id)), cursor, GAME_PAGE_SIZE);
    if (games.length === 0) return { games, nextCursor: null };

    const byId = new Map(games.map((game) => [game.external_id, new Map(game.external_ids.map((id) => [externalKey(id), id]))]));
    const appStoreByGame = new Map(games.map((game) => [game.external_id, new Set(game.app_store_ids ?? [])]));
    const targets = games.map((game) => game.external_id).join(",");
    let externalCursor = 0;
    for (let page = 0; page < 8; page++) {
      const externalRows = await this.query("external_games",
        "fields id,game,uid,category,external_game_source.name,url; " +
        `where game = (${targets}) & id > ${externalCursor}; sort id asc; limit ${EXTERNAL_PAGE_SIZE};`);
      const ids = externalRows.map((raw) => idNumber(object(raw).id));
      assertPageOrder(ids, externalCursor, EXTERNAL_PAGE_SIZE);
      for (const raw of externalRows) {
        const row = object(raw);
        const gameId = String(idNumber(row.game));
        const mappings = byId.get(gameId);
        if (!mappings) throw new CatalogSourceError("invalid_igdb_external_game");
        const provider = sourceProvider(row);
        if (provider === "appstore") {
          const appId = appStoreIdFromUrl(row.url) ?? normalizeNumericExternalId(row.uid);
          if (appId) appStoreByGame.get(gameId)?.add(appId);
        } else if (provider) {
          const external_id = provider === "eshop" ? eshopExternalId(gameId, row.uid, row.url) : normalizeExternalId(provider, row.uid);
          if (!external_id) continue;
          const mapping = { provider, external_id };
          mappings.set(externalKey(mapping), mapping);
        }
      }
      if (externalRows.length < EXTERNAL_PAGE_SIZE) {
        for (const game of games) {
          const mappings = byId.get(game.external_id)?.values() ?? [];
          game.external_ids = [...mappings].sort((a, b) => externalKey(a).localeCompare(externalKey(b), "en"));
          const appStoreIds = appStoreByGame.get(game.external_id);
          if (appStoreIds?.size) game.app_store_ids = [...appStoreIds].sort();
        }
        return { games, nextCursor: games.length === GAME_PAGE_SIZE ? Number(games.at(-1)?.external_id) : null };
      }
      externalCursor = ids[ids.length - 1];
    }
    throw new CatalogSourceError("igdb_external_page_limit");
  }
}

function assertPageOrder(ids: number[], cursor: number, limit: number): void {
  if (ids.length > limit) throw new CatalogSourceError("invalid_igdb_page");
  for (const id of ids) {
    if (id <= cursor) throw new CatalogSourceError("invalid_igdb_cursor");
    cursor = id;
  }
}
