import { API_ERRORS } from "../api-errors";
import type { D1Reader } from "../env";
import { igdbAttribution, igdbGameUrl } from "../catalog/attribution";
import { getGame, readGameMetadata } from "../catalog/repository";
import { HttpError, json } from "../http";
import { requireEntitlement, type BaseContext, type Route, type RouteContext } from "../routes";
import {
  BLEND_SIZE,
  BLEND_WEIGHTS,
  blendOfGame,
  blendRising,
  blendTop,
  snapshots,
  type Snapshots,
} from "./blend";
import {
  chartPositions,
  details,
  globalStatus,
  igdbPopularity,
  listRanked,
  rankOfApps,
  steamTrends,
  twitchViewers,
  type AppDetail,
} from "./read";
import { DAILY_CALL_CAP } from "./sampler";
import { isChart, type Chart } from "./steam";

/** Our ranks are sold; the Steam counts they come from are display only. Never imply Valve endorses us. */
const attribution = {
  ranks: {
    label:
      "Ranks and trend scores: Game Data API, computed from our own samples of Steam player counts",
    notice: "Not affiliated with or endorsed by Valve.",
  },
  steam: { label: "Data: Steam", url: "https://store.steampowered.com/" },
  global: {
    label:
      "Global score and ranks: Game Data API, blended from our own Steam player sampling and IGDB popularity ranks",
    notice: "Not affiliated with or endorsed by Valve or IGDB.",
    weights: BLEND_WEIGHTS,
  },
  twitch: { label: "Live on Twitch", url: "https://www.twitch.tv/directory" },
};

const CHART_SOURCES: Readonly<Record<Chart, { label: string; url: string }>> = {
  "steam-most-played": {
    label: "Steam Most Played",
    url: "https://store.steampowered.com/charts/mostplayed",
  },
  "steam-top-sellers": {
    label: "Steam Weekly Top Sellers (US)",
    url: "https://store.steampowered.com/charts/topsellers/US",
  },
};

const MAX_OFFSET = 4_900;

function displayRequested(c: RouteContext): boolean {
  const view = c.url.searchParams.get("view");
  if (view === null || view === "rank") return false;
  if (view !== "display") throw new HttpError(400, "invalid_view", "view must be rank or display");
  requireEntitlement(c, "display");
  return true;
}

function integerParam(
  c: RouteContext,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = c.url.searchParams.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || value < min || value > max) {
    throw new HttpError(400, `invalid_${name}`, `${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function appView(detail: AppDetail, display: boolean) {
  const { players, sampled_at, ...sellable } = detail;
  return {
    ...sellable,
    ...(display
      ? {
          display: {
            usage: "attribution-display-only",
            attribution: {
              ...attribution.steam,
              url: `https://store.steampowered.com/app/${detail.steam_appid}/`,
            },
            players: { ...players, sampled_at },
          },
        }
      : {}),
  };
}

async function withIgdbGameUrls<T extends { game_id: string | null }>(db: D1Reader, entries: T[]) {
  const ids = [...new Set(entries.flatMap(({ game_id }) => game_id ?? []))];
  if (ids.length === 0) return entries;
  const { results } = await db
    .prepare(`
    SELECT id, display_metadata ->> '$.igdb_game_url' AS game_url
    FROM games WHERE id IN (SELECT value FROM json_each(?))
  `)
    .bind(JSON.stringify(ids))
    .all<{ id: string; game_url: string | null }>();
  const urls = new Map(results.map(({ id, game_url }) => [id, igdbGameUrl(game_url)]));
  return entries.map((entry) => ({
    ...entry,
    igdb_url: entry.game_id ? urls.get(entry.game_id) : undefined,
  }));
}

async function list(c: RouteContext): Promise<Response> {
  const display = displayRequested(c);
  const limit = integerParam(c, "limit", 50, 1, 100);
  const offset = integerParam(c, "offset", 0, 0, MAX_OFFSET);
  const now = Date.now();
  const coverage = c.principal.entitlements.has("global_trends");
  const ranked = await details(
    c.db,
    await listRanked(c.db, limit, offset, now, coverage),
    now,
    display,
  );
  return json({
    data: await withIgdbGameUrls(
      c.db,
      ranked.map((detail) => appView(detail, display)),
    ),
    meta: { limit, offset, as_of: new Date(now).toISOString() },
    attribution: { ranks: attribution.ranks, ...(display ? { display: attribution.steam } : {}) },
  });
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

async function gameRank(c: RouteContext): Promise<Response> {
  const display = displayRequested(c);
  const id = c.params.id.toLowerCase();
  if (!UUID.test(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const game = await getGame(c.db, { id });
  if (!game) throw new HttpError(404, "game_not_found", "Game not found");
  const idsOf = (provider: string) =>
    game.mappings
      .filter((mapping) => mapping.provider === provider)
      .map((mapping) => Number(mapping.external_id))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
  const appids = idsOf("steam");
  const igdbIds = display ? idsOf("igdb") : [];
  const now = Date.now();
  const db = c.db;
  const coverage = c.principal.entitlements.has("global_trends");
  const [rankedDetails, charts, blended, popularity, twitch] = await Promise.all([
    appids.length > 0
      ? rankOfApps(db, appids, now, coverage).then((ranked) =>
          ranked ? details(db, [ranked], now, display) : [],
        )
      : [],
    appids.length > 0 ? chartPositions(db, appids, now) : [],
    blendOfGame(db, now, game.id).then(async (entry) => {
      if (!entry) return null;
      const [enriched] = await withSteamTrends(c, [entry], now);
      return enriched;
    }),
    igdbIds.length > 0 ? igdbPopularity(db, igdbIds) : [],
    igdbIds.length > 0 ? twitchViewers(db, igdbIds, now) : null,
  ]);
  const [detail] = rankedDetails;
  const igdb_url = igdbGameUrl(readGameMetadata(game)?.igdb_game_url);
  const igdb = igdbIds.length > 0 ? igdbAttribution(igdb_url) : undefined;
  return json({
    data: {
      game_id: game.id,
      igdb_url,
      global: blended,
      ranking: detail ? appView({ ...detail, game_id: game.id }, display) : null,
      charts: charts.map((position) => ({ ...position, source: CHART_SOURCES[position.chart] })),
      ...(igdb
        ? {
            display_popularity: {
              usage: "attribution-display-only",
              attribution: igdb,
              igdb: popularity,
              ...(twitch ? { twitch: { ...twitch, attribution: attribution.twitch } } : {}),
            },
          }
        : {}),
    },
    attribution: {
      ranks: attribution.ranks,
      global: attribution.global,
      igdb,
      ...(display ? { display: attribution.steam } : {}),
    },
  });
}

function windowParam(c: RouteContext): "24h" | "7d" {
  const raw = c.url.searchParams.get("window") ?? "24h";
  if (raw !== "24h" && raw !== "7d")
    throw new HttpError(400, "invalid_window", "window must be 24h or 7d");
  return raw;
}

async function withSteamTrends<T extends { steam_appid: number | null }>(
  c: RouteContext,
  entries: T[],
  now: number,
) {
  if (!c.principal.entitlements.has("global_trends")) return entries;
  const trends = await steamTrends(
    c.db,
    entries.map((entry) => entry.steam_appid),
    now,
  );
  return entries.map((entry) => ({
    ...entry,
    steam_trend: entry.steam_appid === null ? null : (trends.get(entry.steam_appid) ?? null),
  }));
}

export async function globalChart(
  c: RouteContext,
  name: "global-top" | "global-trending",
): Promise<Response> {
  const now = Date.now();
  const trending = name === "global-trending";
  const window = trending ? windowParam(c) : undefined;
  const limit = integerParam(c, "limit", 50, 1, 100);
  const offset = trending ? 0 : integerParam(c, "offset", 0, 0, BLEND_SIZE - 1);
  const snaps: Snapshots | null = await snapshots(c.db, now);
  if (!snaps) throw new HttpError(404, "chart_not_found", "No data for this chart yet");
  const entries = window
    ? await blendRising(c.db, snaps, window, limit)
    : await blendTop(c.db, snaps, limit, offset);
  const comparedTo = window === "24h" ? snaps.at_24h : window === "7d" ? snaps.at_7d : null;
  return json({
    data: {
      chart: name,
      ...(window
        ? { window, compared_to: comparedTo === null ? null : new Date(comparedTo).toISOString() }
        : {}),
      as_of: new Date(snaps.at).toISOString(),
      entries: await withIgdbGameUrls(c.db, await withSteamTrends(c, entries, now)),
    },
    ...(window ? {} : { meta: { limit, offset } }),
    attribution: { global: attribution.global },
  });
}

async function retiredChart(c: RouteContext): Promise<Response> {
  if (!isChart(c.params.chart)) throw new HttpError(404, "chart_not_found", "Unknown chart");
  const [status, message] = API_ERRORS.chart_list_retired;
  throw new HttpError(status, "chart_list_retired", message);
}

async function status(c: BaseContext): Promise<Response> {
  return json({ daily_call_cap: DAILY_CALL_CAP, ...(await globalStatus(c.env.DB)) });
}

export const globalRoutes: Route[] = [
  { method: "GET", pattern: "/v1/ranks/status", auth: "admin", handler: status },
  { method: "GET", pattern: "/v1/ranks", auth: "key", replicaRead: true, handler: list },
  {
    method: "GET",
    pattern: "/v1/games/:id/rank",
    auth: "key",
    replicaRead: true,
    handler: gameRank,
  },
  {
    method: "GET",
    pattern: "/v1/charts/global-top",
    auth: "key",
    replicaRead: true,
    handler: (c) => globalChart(c, "global-top"),
  },
  {
    method: "GET",
    pattern: "/v1/charts/global-trending",
    auth: "key",
    replicaRead: true,
    handler: (c) => globalChart(c, "global-trending"),
  },
  { method: "GET", pattern: "/v1/charts/:chart", auth: "key", handler: retiredChart },
];
