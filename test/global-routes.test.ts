import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { importIgdbGames, importStoreGames, resolveExternalGameId } from "../src/catalog/repository";
import { DAY_MS, utcDay } from "../src/prices/engine";
import { admin, call, createAccount, migrate } from "./helpers";

let displayKey: string;
let freeKey: string;
let topGame: string;
let unrankedGame: string;
const now = Date.now();
const today = utcDay(now);
const dayAgo = (days: number) => utcDay(now - days * DAY_MS);
const igdbAttribution = {
  source: "IGDB", url: "https://www.igdb.com", game_url: "https://www.igdb.com/games/fixture-shooter",
};

beforeAll(async () => {
  await migrate();
  displayKey = (await createAccount({ name: "Global display", plan: "internal" })).key;
  freeKey = (await createAccount({ name: "Global free", plan: "free" })).key;
  await importStoreGames(env.DB, "steam", [{ external_id: "730", name: "Fixture Shooter" }, { external_id: "999", name: "Quiet" }]);
  await importIgdbGames(env.DB, [{
    external_id: "1942", name: "Fixture Shooter",
    metadata: { first_release_date: null, genres: [], platforms: [], igdb_game_url: igdbAttribution.game_url },
    external_ids: [{ provider: "steam", external_id: "730" }],
  }]);
  topGame = (await resolveExternalGameId(env.DB, "steam", "730"))!;
  unrankedGame = (await resolveExternalGameId(env.DB, "steam", "999"))!;
  const app = (appid: number, players: number, peak: number) => env.DB.prepare(`
    INSERT INTO global_app (appid, tier, players, sampled_at, due_at, peak_24h, day, day_peak) VALUES (?, 1, ?, ?, 0, ?, ?, ?)
  `).bind(appid, players, now, peak, today, peak);
  await env.DB.batch([
    app(730, 900, 1000),
    app(570, 1500, 2000),
    app(440, 10, 10),
    env.DB.prepare(`INSERT INTO global_app_day (appid, day, peak) VALUES
      (730, ?, 500), (730, ?, 500), (730, ?, 500), (730, ?, 4000), (730, ?, 9000)`)
      .bind(dayAgo(1), dayAgo(2), dayAgo(3), dayAgo(10), dayAgo(31)),
    env.DB.prepare("INSERT INTO global_rank_day (day, appid, rank) VALUES (?, 730, 5), (?, 730, 1)").bind(dayAgo(1), dayAgo(7)),
    env.DB.prepare(`INSERT INTO global_chart (chart, period, rank, appid, last_week_rank, fetched_at) VALUES
      ('steam-most-played', ?1, 1, 730, 2, ?2), ('steam-most-played', ?1, 2, 570, NULL, ?2),
      ('steam-most-played', ?3, 1, 570, NULL, ?2)`).bind(today, now, dayAgo(1)),
    env.DB.prepare("INSERT INTO global_igdb_popularity VALUES (1942, 2, 0.25, 7, ?)").bind(now),
  ]);
});

it("lists our ranks and trends without IGDB fields or raw counts", async () => {
  expect((await call("/v1/ranks")).status).toBe(401);
  const response = await call("/v1/ranks?limit=2", { key: freeKey });
  expect(response.status).toBe(200);
  const body = await response.json() as { data: Record<string, unknown>[]; meta: unknown; attribution: Record<string, unknown> };
  expect(body.data).toHaveLength(2);
  expect(body.data[0]).toMatchObject({ rank: 1, steam_appid: 570, game_id: null, trend: null, rank_change_1d: null });
  expect(body.data[1]).toEqual({
    rank: 2, steam_appid: 730, game_id: topGame, rank_change_1d: 3, rank_change_7d: -1,
    trend: { score: 60, label: "rising", change_7d_pct: 99.8 },
  });
  expect(JSON.stringify(body)).not.toMatch(/players|igdb|popularity/i);
  expect(body.meta).toMatchObject({ limit: 2, offset: 0 });
  expect(body.attribution).toHaveProperty("ranks.notice", "Not affiliated with or endorsed by Valve.");
  expect(body.attribution).not.toHaveProperty("display");

  const page = await (await call("/v1/ranks?limit=5&offset=2", { key: freeKey })).json() as { data: { rank: number }[] };
  expect(page.data.map((row) => row.rank)).toEqual([3]);
});

it("shows raw Steam counts only to the display entitlement", async () => {
  expect((await call("/v1/ranks?view=display", { key: freeKey })).status).toBe(403);
  const body = await (await call("/v1/ranks?view=display&limit=2", { key: displayKey })).json() as {
    data: { display: Record<string, unknown> }[];
  };
  expect(body.data[1].display).toEqual({
    usage: "attribution-display-only",
    attribution: { label: "Data: Steam", url: "https://store.steampowered.com/app/730/" },
    players: { now: 900, peak_24h: 1000, peak_7d: 1000, peak_30d: 4000, sampled_at: new Date(now).toISOString() },
  });
});

it("validates list parameters", async () => {
  for (const query of ["limit=0", "limit=101", "limit=abc", "offset=4901", "view=raw"]) {
    expect((await call(`/v1/ranks?${query}`, { key: freeKey })).status).toBe(400);
  }
});

it("returns a game's rank and reserves attributed IGDB popularity for display", async () => {
  const response = await call(`/v1/games/${topGame}/rank`, { key: freeKey });
  expect(response.status).toBe(200);
  const body = await response.json() as { data: Record<string, unknown>; attribution: Record<string, unknown> };
  expect(body.data).toEqual({
    game_id: topGame,
    ranking: {
      rank: 2, steam_appid: 730, game_id: topGame, rank_change_1d: 3, rank_change_7d: -1,
      trend: { score: 60, label: "rising", change_7d_pct: 99.8 },
    },
    charts: [{
      chart: "steam-most-played", period: today, rank: 1, last_week_rank: 2,
      source: { label: "Steam Most Played", url: "https://store.steampowered.com/charts/mostplayed" },
    }],
  });
  expect(JSON.stringify(body)).not.toMatch(/igdb|popularity/i);
  expect((await call(`/v1/games/${topGame}/rank?view=display`, { key: freeKey })).status).toBe(403);

  const display = await (await call(`/v1/games/${topGame}/rank?view=display`, { key: displayKey })).json() as {
    data: { display_popularity: unknown; ranking: { display: unknown } }; attribution: Record<string, unknown>;
  };
  expect(display.data.display_popularity).toEqual({
    usage: "attribution-display-only",
    attribution: igdbAttribution,
    igdb: [{ type: "want_to_play", rank: 7, value: 0.25 }],
  });
  expect(display.attribution.igdb).toEqual(igdbAttribution);
  expect(display.data.ranking.display).toHaveProperty("players.now", 900);

  const unranked = await (await call(`/v1/games/${unrankedGame}/rank`, { key: freeKey })).json();
  expect(unranked).toHaveProperty("data", { game_id: unrankedGame, ranking: null, charts: [] });
  expect(unranked).not.toHaveProperty("attribution.igdb");
  expect((await call("/v1/games/not-a-uuid/rank", { key: freeKey })).status).toBe(400);
  expect((await call("/v1/games/00000000-0000-4000-8000-000000000000/rank", { key: freeKey })).status).toBe(404);
});

it("serves the latest official chart as credited facts", async () => {
  const body = await (await call("/v1/charts/steam-most-played", { key: freeKey })).json() as { data: Record<string, unknown>; attribution: unknown };
  expect(body.data).toMatchObject({
    chart: "steam-most-played",
    period: today,
    entries: [
      { rank: 1, steam_appid: 730, game_id: topGame, last_week_rank: 2 },
      { rank: 2, steam_appid: 570, game_id: null, last_week_rank: null },
    ],
  });
  expect(body.attribution).toMatchObject({ source: { label: "Steam Most Played" } });
  expect((await call("/v1/charts/steam-top-sellers", { key: freeKey })).status).toBe(404);
  expect((await call("/v1/charts/twitch", { key: freeKey })).status).toBe(404);
});

it("reports calls and writes per day to the operator and documents the routes", async () => {
  await env.DB.prepare("INSERT INTO global_day (day, steam_calls, rows_written) VALUES (?, 12, 30)").bind(today).run();
  expect((await call("/v1/ranks/status", { key: displayKey })).status).toBe(401);
  const status = await (await admin("/v1/ranks/status")).json() as { daily_call_cap: number; days: unknown[]; tiers: unknown[] };
  expect(status.daily_call_cap).toBe(90_000);
  expect(status.days[0]).toMatchObject({ day: today, steam_calls: 12, rows_written: 30 });
  expect(status.tiers).toEqual([{ tier: 1, apps: 3, with_players: 3, oldest_sample: now }]);

  const doc = await (await call("/v1/openapi.json")).json() as { paths: Record<string, unknown> };
  for (const path of ["/v1/ranks", "/v1/games/{id}/rank", "/v1/charts/{chart}"]) {
    expect(doc.paths[path]).toHaveProperty("get.security", [{ apiKey: [] }]);
  }
  expect(doc.paths["/v1/ranks/status"]).toHaveProperty("get.security", [{ adminToken: [] }]);
});
