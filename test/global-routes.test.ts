import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../src/catalog/repository";
import { snapshotWrites } from "../src/global/blend";
import { rankOfApps } from "../src/global/read";
import { RANK_FRESH_MS } from "../src/global/sampler";
import { DAY_MS, HOUR_MS, utcDay } from "../src/prices/engine";
import { admin, call, createAccount, migrate } from "./helpers";

let displayKey: string;
let freeKey: string;
let starterKey: string;
let topGame: string;
let unrankedGame: string;
const now = Date.now();
const today = utcDay(now);
const dayAgo = (days: number) => utcDay(now - days * DAY_MS);
const igdbAttribution = {
  source: "IGDB",
  url: "https://www.igdb.com",
  game_url: "https://www.igdb.com/games/fixture-shooter",
};

beforeAll(async () => {
  await migrate();
  displayKey = (await createAccount({ name: "Global display", plan: "internal" })).key;
  freeKey = (await createAccount({ name: "Global free", plan: "free" })).key;
  starterKey = (await createAccount({ name: "Global Starter", plan: "starter" })).key;
  await importStoreGames(env.DB, "steam", [
    { external_id: "730", name: "Fixture Shooter" },
    { external_id: "999", name: "Quiet" },
  ]);
  await importIgdbGames(env.DB, [
    {
      external_id: "1942",
      name: "Fixture Shooter",
      metadata: {
        first_release_date: null,
        genres: [],
        platforms: [],
        igdb_game_url: igdbAttribution.game_url,
      },
      external_ids: [{ provider: "steam", external_id: "730" }],
    },
  ]);
  topGame = (await resolveExternalGameId(env.DB, "steam", "730"))!;
  unrankedGame = (await resolveExternalGameId(env.DB, "steam", "999"))!;
  const app = (appid: number, players: number, peak: number) =>
    env.DB.prepare(`
    INSERT INTO global_app (appid, tier, players, sampled_at, due_at, peak_24h, day, day_peak, recent)
    VALUES (?, 1, ?, ?, 0, ?, ?, ?, ?)
  `).bind(
      appid,
      players,
      now,
      peak,
      today,
      peak,
      JSON.stringify([
        [Math.floor(now / 60_000) - 30, peak],
        [Math.floor(now / 60_000), players],
      ]),
    );
  await env.DB.batch([
    app(730, 900, 1000),
    app(570, 1500, 2000),
    app(440, 10, 10),
    env.DB.prepare(`INSERT INTO global_app_day (appid, day, peak) VALUES
      (730, ?, 500), (730, ?, 500), (730, ?, 500), (730, ?, 4000), (730, ?, 9000)`).bind(
      dayAgo(1),
      dayAgo(3),
      dayAgo(7),
      dayAgo(10),
      dayAgo(31),
    ),
    env.DB.prepare(
      "INSERT INTO global_rank_day (day, appid, rank) VALUES (?, 730, 5), (?, 730, 1)",
    ).bind(dayAgo(1), dayAgo(7)),
    env.DB.prepare(`INSERT INTO global_chart (chart, period, rank, appid, last_week_rank, fetched_at) VALUES
      ('steam-most-played', ?1, 1, 730, 2, ?2), ('steam-most-played', ?1, 2, 570, NULL, ?2),
      ('steam-most-played', ?3, 1, 570, NULL, ?2),
      ('steam-top-sellers', ?3, 1, 730, NULL, ?2)`).bind(today, now, dayAgo(1)),
    env.DB.prepare("INSERT INTO global_igdb_popularity VALUES (1942, 2, 0.25, 7, ?)").bind(now),
  ]);
});

it("lists our ranks and trends with attribution links and without raw counts", async () => {
  expect((await call("/v1/ranks")).status).toBe(401);
  const response = await call("/v1/ranks?limit=2", { key: freeKey });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data: Record<string, unknown>[];
    meta: unknown;
    attribution: Record<string, unknown>;
  };
  expect(body.data).toHaveLength(2);
  expect(body.data[0]).toMatchObject({
    rank: 1,
    steam_appid: 570,
    game_id: null,
    trend: null,
    rank_change_1d: null,
  });
  expect(body.data[0]).not.toHaveProperty("igdb_url");
  expect(body.data[1]).toEqual({
    rank: 2,
    steam_appid: 730,
    game_id: topGame,
    rank_change_1d: 3,
    rank_change_7d: -1,
    igdb_url: igdbAttribution.game_url,
    trend: { score: 60, label: "rising", change_7d_pct: 99.8 },
  });
  expect(JSON.stringify(body)).not.toMatch(/players|display|popularity/i);
  expect(body.meta).toMatchObject({ limit: 2, offset: 0 });
  expect(body.attribution).toHaveProperty(
    "ranks.notice",
    "Not affiliated with or endorsed by Valve.",
  );
  expect(body.attribution).not.toHaveProperty("display");

  const page = (await (await call("/v1/ranks?limit=5&offset=2", { key: freeKey })).json()) as {
    data: { rank: number }[];
  };
  expect(page.data.map((row) => row.rank)).toEqual([3]);
});

it("shows raw Steam counts only to the display entitlement", async () => {
  expect((await call("/v1/ranks?view=display", { key: starterKey })).status).toBe(403);
  expect((await call("/v1/ranks?view=display", { key: freeKey })).status).toBe(403);
  const body = (await (
    await call("/v1/ranks?view=display&limit=2", { key: displayKey })
  ).json()) as {
    data: { display: Record<string, unknown> }[];
  };
  expect(body.data[1].display).toEqual({
    usage: "attribution-display-only",
    attribution: { label: "Data: Steam", url: "https://store.steampowered.com/app/730/" },
    players: {
      now: 900,
      peak_24h: 1000,
      peak_7d: 1000,
      peak_30d: 4000,
      sampled_at: new Date(now).toISOString(),
    },
  });
});

const expectedSteamTrend = (direction: "rising" | null, days: number) => ({
  direction,
  sample_count_24h: 2,
  observed_days_7d: days,
  sampled_at: new Date(now).toISOString(),
});

it("returns sampling coverage and freshness on Starter with or without a trend", async () => {
  const list = (await (await call("/v1/ranks?limit=2", { key: starterKey })).json()) as {
    data: unknown[];
  };
  expect(list.data).toMatchObject([
    { steam_appid: 570, trend: null, steam_trend: expectedSteamTrend(null, 0) },
    {
      steam_appid: 730,
      rank_change_1d: 3,
      rank_change_7d: -1,
      steam_trend: expectedSteamTrend("rising", 3),
    },
  ]);
  const game = await (await call(`/v1/games/${topGame}/rank`, { key: starterKey })).json();
  expect(game).toHaveProperty("data.ranking.steam_trend", expectedSteamTrend("rising", 3));
  expect(JSON.stringify({ list, game })).not.toMatch(/"(?:players|peak_24h|display|recent)"/);
});

it("validates list parameters", async () => {
  for (const query of ["limit=0", "limit=101", "limit=abc", "offset=4901", "view=raw"]) {
    expect((await call(`/v1/ranks?${query}`, { key: freeKey })).status).toBe(400);
  }
});

it("returns a game's rank and reserves attributed IGDB popularity for display", async () => {
  const response = await call(`/v1/games/${topGame}/rank`, { key: freeKey });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data: Record<string, unknown>;
    attribution: Record<string, unknown>;
  };
  expect(body.data).toEqual({
    game_id: topGame,
    igdb_url: igdbAttribution.game_url,
    global: null,
    ranking: {
      rank: 2,
      steam_appid: 730,
      game_id: topGame,
      rank_change_1d: 3,
      rank_change_7d: -1,
      trend: { score: 60, label: "rising", change_7d_pct: 99.8 },
    },
    charts: [
      {
        chart: "steam-most-played",
        period: today,
        rank: 1,
        last_week_rank: 2,
        source: {
          label: "Steam Most Played",
          url: "https://store.steampowered.com/charts/mostplayed",
        },
      },
      {
        chart: "steam-top-sellers",
        period: dayAgo(1),
        rank: 1,
        last_week_rank: null,
        source: {
          label: "Steam Weekly Top Sellers (US)",
          url: "https://store.steampowered.com/charts/topsellers/US",
        },
      },
    ],
  });
  expect(JSON.stringify(body.data)).not.toMatch(/players|popularity|twitch/i);
  expect(body.attribution).toHaveProperty("global.weights.steam_players", 0.55);
  expect((await call(`/v1/games/${topGame}/rank?view=display`, { key: freeKey })).status).toBe(403);

  const display = (await (
    await call(`/v1/games/${topGame}/rank?view=display`, { key: displayKey })
  ).json()) as {
    data: { display_popularity: unknown; ranking: { display: unknown } };
    attribution: Record<string, unknown>;
  };
  expect(display.data.display_popularity).toEqual({
    usage: "attribution-display-only",
    attribution: igdbAttribution,
    igdb: [{ type: "want_to_play", rank: 7, value: 0.25 }],
  });
  expect(display.attribution.igdb).toEqual(igdbAttribution);
  expect(display.data.ranking.display).toHaveProperty("players.now", 900);

  const unranked = await (await call(`/v1/games/${unrankedGame}/rank`, { key: freeKey })).json();
  expect(unranked).toHaveProperty("data", {
    game_id: unrankedGame,
    global: null,
    ranking: null,
    charts: [],
  });
  expect(unranked).not.toHaveProperty("attribution.igdb");
  expect((await call("/v1/games/not-a-uuid/rank", { key: freeKey })).status).toBe(400);
  expect(
    (await call("/v1/games/00000000-0000-4000-8000-000000000000/rank", { key: freeKey })).status,
  ).toBe(404);
});

it("returns only migration guidance for official chart lists, including a one-entry chart", async () => {
  for (const chart of ["steam-most-played", "steam-top-sellers"]) {
    const path = `/v1/charts/${chart}`;
    expect((await call(path)).status).toBe(401);
    for (const key of [freeKey, displayKey]) {
      for (const query of ["", "?limit=1&offset=0&view=display"]) {
        const response = await call(path + query, { key });
        expect(response.status).toBe(410);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(await response.json()).toEqual({
          error: {
            code: "chart_list_retired",
            message: expect.stringContaining("Use GET /v1/games/{id}/rank and read data.charts"),
            referenceId: response.headers.get("X-Request-Id"),
            help: expect.stringContaining("/docs#error-chart_list_retired"),
          },
        });
      }
    }
  }
  expect((await call("/v1/charts/twitch", { key: freeKey })).status).toBe(404);
});

it("reports calls and writes per day to the operator and documents the routes", async () => {
  await env.DB.prepare("INSERT INTO global_day (day, steam_calls, rows_written) VALUES (?, 12, 30)")
    .bind(today)
    .run();
  expect((await call("/v1/ranks/status", { key: displayKey })).status).toBe(401);
  const status = (await (await admin("/v1/ranks/status")).json()) as {
    daily_call_cap: number;
    days: unknown[];
    tiers: unknown[];
  };
  expect(status.daily_call_cap).toBe(90_000);
  expect(status.days[0]).toMatchObject({ day: today, steam_calls: 12, rows_written: 30 });
  expect(status.tiers).toEqual([{ tier: 1, apps: 3, with_players: 3, oldest_sample: now }]);

  const doc = (await (await call("/v1/openapi.json")).json()) as { paths: Record<string, unknown> };
  for (const path of [
    "/v1/ranks",
    "/v1/games/{id}/rank",
    "/v1/charts/{chart}",
    "/v1/charts/global-top",
    "/v1/charts/global-trending",
  ]) {
    expect(doc.paths[path]).toHaveProperty("get.security", [{ apiKey: [] }]);
  }
  const retired = doc.paths["/v1/charts/{chart}"];
  expect(retired).toHaveProperty("get.deprecated", true);
  expect(retired).toHaveProperty("get.description", expect.stringContaining("/v1/games/{id}/rank"));
  expect(retired).not.toHaveProperty("get.responses.200");
  expect(retired).toHaveProperty(
    [
      "get",
      "responses",
      "410",
      "content",
      "application/json",
      "examples",
      "chart_list_retired",
      "value",
      "error",
      "code",
    ],
    "chart_list_retired",
  );
  expect(doc.paths["/v1/ranks/status"]).toHaveProperty("get.security", [{ adminToken: [] }]);
  for (const path of ["/v1/charts/global-top", "/v1/charts/global-trending"]) {
    expect(doc.paths[path]).toHaveProperty(
      ["get", "responses", "404", "description"],
      expect.stringContaining("chart_not_found"),
    );
  }
  expect(doc.paths["/v1/charts/global-trending"]).toHaveProperty(
    "get.summary",
    expect.stringContaining("`compared_to: null` and no entries"),
  );
});

it("serves our blended Global score, its changes and the rising chart; Twitch only in display", async () => {
  expect((await call("/v1/charts/global-top", { key: freeKey })).status).toBe(404);
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const row = (
    at: number,
    rank: number,
    subject: string,
    gameId: string | null,
    appid: number | null,
    score: number,
  ) =>
    env.DB.prepare(
      "INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(at, rank, subject, gameId, appid, score);
  await env.DB.batch([
    row(hour - DAY_MS, 1, `game:${topGame}`, topGame, 730, 70),
    row(hour - DAY_MS, 2, "steam:570", null, 570, 65),
    row(hour - DAY_MS, 3, "steam:999", null, 999, 30),
    row(hour - 7 * DAY_MS - HOUR_MS, 1, "steam:570", null, 570, 90),
    row(hour - 7 * DAY_MS - HOUR_MS, 2, `game:${topGame}`, topGame, 730, 20),
    row(hour - 7 * DAY_MS - HOUR_MS, 3, "steam:1", null, 1, 5),
    env.DB.prepare("INSERT INTO global_twitch VALUES ('9', 1942, 4, 1234, 7, ?)").bind(now),
  ]);
  const current = [
    { rank: 1, subject: "steam:570", game_id: null, steam_appid: 570, score: 80 },
    { rank: 2, subject: `game:${topGame}`, game_id: topGame, steam_appid: 730, score: 60.123 },
    {
      rank: 3,
      subject: `game:${unrankedGame}`,
      game_id: unrankedGame,
      steam_appid: 999,
      score: 10,
    },
  ];
  await env.DB.batch(await snapshotWrites(env.DB, hour, current));

  const body = (await (await call(`/v1/games/${topGame}/rank`, { key: freeKey })).json()) as {
    data: Record<string, unknown>;
  };
  expect(body.data.global).toEqual({
    rank: 2,
    game_id: topGame,
    steam_appid: 730,
    score: 60.12,
    rank_change_24h: -1,
    rank_change_7d: 0,
    score_change_24h: -9.88,
    score_change_7d: 40.12,
    as_of: new Date(hour).toISOString(),
  });
  expect(JSON.stringify(body.data)).not.toMatch(/twitch|viewers/i);
  const display = (await (
    await call(`/v1/games/${topGame}/rank?view=display`, { key: displayKey })
  ).json()) as {
    data: { display_popularity: Record<string, unknown> };
  };
  expect(display.data.display_popularity.twitch).toEqual({
    rank: 4,
    live_viewers: 1234,
    live_channels: 7,
    updated_at: new Date(now).toISOString(),
    attribution: { label: "Live on Twitch", url: "https://www.twitch.tv/directory" },
  });

  const top = (await (
    await call("/v1/charts/global-top?limit=2&offset=1", { key: freeKey })
  ).json()) as {
    data: { chart: string; entries: { rank: number; game_id: string | null }[] };
    meta: unknown;
  };
  expect(top.data.chart).toBe("global-top");
  expect(top.data.entries.map((entry) => [entry.rank, entry.game_id])).toEqual([
    [2, topGame],
    [3, unrankedGame],
  ]);
  expect(top.meta).toEqual({ limit: 2, offset: 1 });
  expect(top.data.entries[0]).toHaveProperty("igdb_url", igdbAttribution.game_url);
  expect(top.data.entries[1]).toMatchObject({ rank_change_24h: 0, score_change_24h: -20 });

  const rising = (await (await call("/v1/charts/global-trending", { key: freeKey })).json()) as {
    data: { window: string; compared_to: string; entries: Record<string, unknown>[] };
  };
  expect(rising.data).toMatchObject({
    window: "24h",
    compared_to: new Date(hour - DAY_MS).toISOString(),
  });
  expect(rising.data.entries).toEqual([
    {
      rank: 1,
      game_id: null,
      steam_appid: 570,
      score: 80,
      rank_change_24h: 1,
      rank_change_7d: 0,
      score_change_24h: 15,
      score_change_7d: -10,
    },
  ]);
  const week = (await (
    await call("/v1/charts/global-trending?window=7d", { key: freeKey })
  ).json()) as {
    data: { entries: Record<string, unknown>[] };
  };
  expect(
    week.data.entries.map((entry) => [entry.game_id, entry.rank_change_7d, entry.score_change_7d]),
  ).toEqual([
    [topGame, 0, 40.12],
    [unrankedGame, null, 5],
  ]);
  expect(week.data.entries[0]).toHaveProperty("igdb_url", igdbAttribution.game_url);
  expect(week.data.entries[1]).not.toHaveProperty("igdb_url");
  const paidWeek = await (
    await call("/v1/charts/global-trending?window=7d", { key: starterKey })
  ).json();
  expect(paidWeek).toHaveProperty("data.entries.0.steam_trend", expectedSteamTrend("rising", 3));
  expect(paidWeek).toHaveProperty("data.entries.1.steam_trend", null);
  const paidTop = await (
    await call("/v1/charts/global-top?limit=1&offset=1", { key: starterKey })
  ).json();
  expect(paidTop).toHaveProperty("data.entries.0.steam_trend", expectedSteamTrend("rising", 3));
  const paidGame = await (await call(`/v1/games/${topGame}/rank`, { key: starterKey })).json();
  expect(paidGame).toHaveProperty("data.global.steam_trend", expectedSteamTrend("rising", 3));
  for (const query of ["window=1h", "limit=0", "limit=101"]) {
    expect((await call(`/v1/charts/global-trending?${query}`, { key: freeKey })).status).toBe(400);
  }
  expect((await call("/v1/charts/global-top?offset=1000", { key: freeKey })).status).toBe(400);

  await row(hour - 7 * DAY_MS, 1, "steam:570", null, 570, 1).run();
  const restored = (await (
    await call("/v1/charts/global-trending?window=7d", { key: freeKey })
  ).json()) as {
    data: { compared_to: string };
  };
  expect(restored.data.compared_to).toBe(new Date(hour - 7 * DAY_MS - HOUR_MS).toISOString());

  await env.DB.prepare("DELETE FROM global_blend_meta WHERE at = ?").bind(hour).run();
  for (const window of ["24h", "7d"]) {
    const legacy = (await (
      await call(`/v1/charts/global-trending?window=${window}`, { key: freeKey })
    ).json()) as {
      data: { compared_to: string | null; entries: unknown[] };
    };
    expect(legacy.data).toMatchObject({ compared_to: null, entries: [] });
  }
});

it("keeps the better app, tie order, and Steam sample cutoff in the per-game rank", async () => {
  const cutoff = now - RANK_FRESH_MS;
  await env.DB.prepare(`INSERT INTO global_app (appid, peak_24h, sampled_at) VALUES
    (100, 5000, ?1), (200, 4000, ?2), (300, 4000, ?2), (350, 4000, ?2), (400, 3900, ?2)
  `)
    .bind(cutoff - 1, cutoff)
    .run();
  const ranked = await rankOfApps(env.DB, [400, 300, 350, 100, 900], now);
  expect(ranked).toMatchObject({ rank: 2, row: { appid: 300 } });
  expect(await rankOfApps(env.DB, [100, 900], now)).toBeNull();
});

it("counts a tied lower-ID competitor only when its sample reaches the freshness cutoff", async () => {
  const cutoff = now - RANK_FRESH_MS;
  await env.DB.prepare(`INSERT INTO global_app (appid, peak_24h, sampled_at) VALUES
    (1000, 8000, ?1), (1100, 8000, ?1), (1200, 8000, ?1)
  `)
    .bind(cutoff)
    .run();
  for (const [sampleOffset, expectedRank] of [
    [-1, 2],
    [0, 3],
  ]) {
    await env.DB.prepare("UPDATE global_app SET sampled_at = ? WHERE appid = 1000")
      .bind(cutoff + sampleOffset)
      .run();
    expect(await rankOfApps(env.DB, [1200], now)).toMatchObject({
      rank: expectedRank,
      row: { appid: 1200 },
    });
  }
});
