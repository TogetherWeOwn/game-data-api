import { igdbAttribution } from "../catalog/attribution";
import { getGame, readGameMetadata } from "../catalog/repository";
import { HttpError, json } from "../http";
import { requireEntitlement, type BaseContext, type Route, type RouteContext } from "../routes";
import {
  chartPositions, details, globalStatus, igdbPopularity, latestChart, listRanked, rankOfApps, type AppDetail,
} from "./read";
import { DAILY_CALL_CAP } from "./sampler";
import { isChart, type Chart } from "./steam";

/** Our ranks are sold; the Steam counts they come from are display only. Never imply Valve endorses us. */
const attribution = {
  ranks: {
    label: "Ranks and trend scores: Game Data API, computed from our own samples of Steam player counts",
    notice: "Not affiliated with or endorsed by Valve.",
  },
  steam: { label: "Data: Steam", url: "https://store.steampowered.com/" },
};

const CHART_SOURCES: Readonly<Record<Chart, { label: string; url: string }>> = {
  "steam-most-played": { label: "Steam Most Played", url: "https://store.steampowered.com/charts/mostplayed" },
  "steam-top-sellers": { label: "Steam Weekly Top Sellers (US)", url: "https://store.steampowered.com/charts/topsellers/US" },
};

const MAX_OFFSET = 4_900;

function displayRequested(c: RouteContext): boolean {
  const view = c.url.searchParams.get("view");
  if (view === null || view === "rank") return false;
  if (view !== "display") throw new HttpError(400, "invalid_view", "view must be rank or display");
  requireEntitlement(c, "display");
  return true;
}

function integerParam(c: RouteContext, name: string, fallback: number, min: number, max: number): number {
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
    ...(display ? {
      display: {
        usage: "attribution-display-only",
        attribution: { ...attribution.steam, url: `https://store.steampowered.com/app/${detail.steam_appid}/` },
        players: { ...players, sampled_at },
      },
    } : {}),
  };
}

async function list(c: RouteContext): Promise<Response> {
  const display = displayRequested(c);
  const limit = integerParam(c, "limit", 50, 1, 100);
  const offset = integerParam(c, "offset", 0, 0, MAX_OFFSET);
  const now = Date.now();
  const ranked = await details(c.env.DB, await listRanked(c.env.DB, limit, offset, now), now, display);
  return json({
    data: ranked.map((detail) => appView(detail, display)),
    meta: { limit, offset, as_of: new Date(now).toISOString() },
    attribution: { ranks: attribution.ranks, ...(display ? { display: attribution.steam } : {}) },
  });
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

async function gameRank(c: RouteContext): Promise<Response> {
  const display = displayRequested(c);
  const id = c.params.id.toLowerCase();
  if (!UUID.test(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const game = await getGame(c.env.DB, { id });
  if (!game) throw new HttpError(404, "game_not_found", "Game not found");
  const idsOf = (provider: string) => game.mappings.filter((mapping) => mapping.provider === provider)
    .map((mapping) => Number(mapping.external_id)).filter((value) => Number.isSafeInteger(value) && value > 0);
  const appids = idsOf("steam");
  const now = Date.now();
  const ranked = appids.length > 0 ? await rankOfApps(c.env.DB, appids, now) : null;
  const [detail] = ranked ? await details(c.env.DB, [ranked], now, display) : [];
  const charts = appids.length > 0 ? await chartPositions(c.env.DB, appids, now) : [];
  const igdbIds = display ? idsOf("igdb") : [];
  const popularity = igdbIds.length > 0 ? await igdbPopularity(c.env.DB, igdbIds) : [];
  const igdb = igdbIds.length > 0 ? igdbAttribution(readGameMetadata(game)?.igdb_game_url) : undefined;
  return json({
    data: {
      game_id: game.id,
      ranking: detail ? appView({ ...detail, game_id: game.id }, display) : null,
      charts: charts.map((position) => ({ ...position, source: CHART_SOURCES[position.chart] })),
      ...(igdb ? {
        display_popularity: { usage: "attribution-display-only", attribution: igdb, igdb: popularity },
      } : {}),
    },
    attribution: { ranks: attribution.ranks, igdb, ...(display ? { display: attribution.steam } : {}) },
  });
}

async function chart(c: RouteContext): Promise<Response> {
  const name = c.params.chart;
  if (!isChart(name)) throw new HttpError(404, "chart_not_found", "Unknown chart");
  const result = await latestChart(c.env.DB, name);
  if (!result) throw new HttpError(404, "chart_not_found", "No data for this chart yet");
  return json({
    data: {
      chart: name,
      period: result.period,
      fetched_at: new Date(result.fetched_at).toISOString(),
      entries: result.entries,
    },
    attribution: { source: CHART_SOURCES[name], notice: attribution.ranks.notice },
  });
}

async function status(c: BaseContext): Promise<Response> {
  return json({ daily_call_cap: DAILY_CALL_CAP, ...await globalStatus(c.env.DB) });
}

export const globalRoutes: Route[] = [
  // The operator status route comes first so "status" is never read as a parameter.
  { method: "GET", pattern: "/v1/ranks/status", auth: "admin", handler: status },
  { method: "GET", pattern: "/v1/ranks", auth: "key", handler: list },
  { method: "GET", pattern: "/v1/games/:id/rank", auth: "key", handler: gameRank },
  { method: "GET", pattern: "/v1/charts/:chart", auth: "key", handler: chart },
];
