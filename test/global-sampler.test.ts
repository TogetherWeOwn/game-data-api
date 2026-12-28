import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { importIgdbGames, importStoreGames } from "../src/catalog/repository";
import {
  blend,
  blendOfGame,
  blendRising,
  blendTop,
  BLEND_WEIGHTS,
  priorChanges,
  snapshotBlend,
  snapshots,
  snapshotWrites,
  sourceScore,
} from "../src/global/blend";
import {
  retierStatement,
  runHourly as runHourlyMessage,
  type HourlyDeps,
  type HourlyMessage,
} from "../src/global/hourly";
import { trendOf } from "../src/global/read";
import {
  DAILY_CALL_CAP,
  foldSample,
  MAX_SLOT_BUDGET,
  GLOBAL_SAMPLE,
  GLOBAL_SLOT,
  MAX_DISCOVERY_PER_SLOT,
  planSlot,
  sampleChunk,
  SAMPLE_CHUNK,
  slotMessages,
  SLOT_MS,
  TIER_SIZE,
  type SampleMessage,
} from "../src/global/sampler";
import { scheduleGlobal } from "../src/global/schedule";
import { parseChart, readChart, readPlayers, type Fetch } from "../src/global/steam";
import { DAY_MS, HOUR_MS, utcDay } from "../src/prices/engine";
import { handleQueue } from "../src/queue";
import { migrate } from "./helpers";

const t0 = Date.parse("2026-12-03T10:00:00Z");

function runHourly(
  env: Parameters<typeof runHourlyMessage>[0],
  deps: HourlyDeps,
  message?: Partial<HourlyMessage>,
) {
  const start = deps.now();
  const clock = {
    ...deps,
    now: (() => {
      let first = true;
      return () => (first ? ((first = false), start) : deps.now());
    })(),
  };
  return runHourlyMessage(
    env,
    clock,
    message ?? { kind: "global.hourly", hour: Math.floor(start / HOUR_MS) * HOUR_MS },
  );
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const players = (count: number) => json({ response: { player_count: count, result: 1 } });

function steam(
  counts: Record<number, number | "fail" | "block">,
  calls: string[] = [],
  headers: Record<string, string>[] = [],
): Fetch {
  return async (url, sent = {}) => {
    calls.push(url);
    headers.push(sent);
    const parsed = new URL(url);
    if (parsed.pathname.includes("GetMostPlayedGames")) {
      return json({
        response: {
          rollup_date: t0 / 1000,
          ranks: [
            { rank: 1, appid: 730, last_week_rank: 1, peak_in_game: 1 },
            { rank: 2, appid: 570, last_week_rank: 3, peak_in_game: 1 },
          ],
        },
      });
    }
    if (parsed.pathname.includes("GetWeeklyTopSellers")) {
      return json({
        response: { start_date: (t0 - 2 * DAY_MS) / 1000, ranks: [{ rank: 1, appid: 2272360 }] },
      });
    }
    const appid = Number(parsed.searchParams.get("appid"));
    const value = counts[appid];
    if (value === "block") return new Response("slow down", { status: 429 });
    if (value === "fail") return new Response("{", { status: 200 });
    if (value === undefined) return json({ response: { result: 42 } }, 404);
    return players(value);
  };
}

function deps(fetcher: Fetch, now = t0): HourlyDeps {
  return {
    steamFetch: fetcher,
    now: () => now,
    igdbFetch: async () => {
      throw new Error("no IGDB in this test");
    },
  };
}

function captureQueue() {
  const sent: { body: unknown; delaySeconds?: number }[] = [];
  const queue = {
    sendBatch: async (batch: { body: unknown; delaySeconds?: number }[]) =>
      void sent.push(...batch),
    send: async (body: unknown) => void sent.push({ body }),
  } as unknown as Queue;
  return { sent, env: { ...env, REFRESH_QUEUE: queue } };
}

async function day(dayName: string) {
  return env.DB.prepare("SELECT * FROM global_day WHERE day = ?")
    .bind(dayName)
    .first<Record<string, number>>();
}

async function app(appid: number) {
  return env.DB.prepare("SELECT * FROM global_app WHERE appid = ?")
    .bind(appid)
    .first<Record<string, number | string>>();
}

beforeAll(migrate);

beforeEach(async () => {
  await env.DB.batch(
    [
      "global_app",
      "global_app_day",
      "global_rank_day",
      "global_chart",
      "global_igdb_popularity",
      "global_day",
      "job_lease",
      "global_chunk",
      "global_blend",
      "global_blend_meta",
      "global_twitch",
      "global_igdb_popularity_freshness",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
  await env.DB.prepare("UPDATE global_sweep SET cursor = '', cycles = 0").run();
});

describe("pure parts", () => {
  it("folds samples into a 24 h ring, a 24 h peak and a UTC day peak flushed on rollover", () => {
    const sample = (players: number, at: number) => ({ kind: "players" as const, players, at });
    const first = foldSample(undefined, sample(50, t0));
    expect(first).toMatchObject({ peak_24h: 50, day: "2026-12-03", day_peak: 50, flush: null });
    const second = foldSample(first, sample(80, t0 + SLOT_MS));
    expect(second).toMatchObject({ peak_24h: 80, day_peak: 80 });
    const lower = foldSample(second, sample(10, t0 + 2 * SLOT_MS));
    expect(lower).toMatchObject({ peak_24h: 80, day_peak: 80 });
    const next = foldSample(lower, sample(20, t0 + DAY_MS + 2 * SLOT_MS));
    expect(next).toMatchObject({
      peak_24h: 20,
      day: "2026-12-04",
      day_peak: 20,
      flush: { day: "2026-12-03", peak: 80 },
    });
    expect(JSON.parse(next.recent)).toHaveLength(1);
    expect(JSON.parse(foldSample(next, sample(25, t0 + DAY_MS + 2 * SLOT_MS)).recent)).toHaveLength(
      1,
    );
    expect(
      foldSample({ ...next, recent: "not json" }, sample(5, t0 + DAY_MS + 3 * SLOT_MS)).peak_24h,
    ).toBe(5);
    expect(
      foldSample({ ...next, recent: "{}" }, sample(5, t0 + DAY_MS + 3 * SLOT_MS)).peak_24h,
    ).toBe(5);
  });

  it("scores trends only with three days of history", () => {
    expect(trendOf(100, [100, 100])).toBeNull();
    expect(trendOf(100, [100, 100, 100])).toEqual({ score: 0, label: "steady", change_7d_pct: 0 });
    expect(trendOf(201, [100, 100, 100])).toMatchObject({
      label: "rising",
      change_7d_pct: 100,
      score: 60,
    });
    expect(trendOf(0, [99, 99, 99])).toMatchObject({
      label: "falling",
      change_7d_pct: -99,
      score: -100,
    });
  });

  it("classifies Steam player reads", async () => {
    expect(await readPlayers(steam({ 1: 7 }), 1)).toEqual({ kind: "players", players: 7 });
    expect(await readPlayers(steam({}), 2)).toEqual({ kind: "none" });
    for (const { status, result, kind } of [
      { status: 404, result: 42, kind: "none" },
      { status: 200, result: 42, kind: "failed" },
      { status: 404, result: 1, kind: "failed" },
    ]) {
      expect(
        await readPlayers(async () => json({ response: { result, player_count: 7 } }, status), 2),
      ).toEqual({ kind });
    }
    expect(await readPlayers(steam({ 3: "fail" }), 3)).toEqual({ kind: "failed" });
    expect(await readPlayers(steam({ 4: "block" }), 4)).toEqual({ kind: "blocked" });
    expect(
      await readPlayers(async () => {
        throw new Error("down");
      }, 5),
    ).toEqual({ kind: "blocked" });
    expect(
      await readPlayers(async () => json({ response: { result: 1, player_count: -1 } }), 6),
    ).toEqual({ kind: "failed" });
    expect(await readPlayers(async () => json({}, 400), 6)).toEqual({ kind: "failed" });
    const big = new Response("{}", { headers: { "Content-Length": String(1024 * 1024) } });
    expect(await readPlayers(async () => big, 6)).toEqual({ kind: "failed" });
    // The key travels in Steam's header, never in the URL that traces record.
    const calls: string[] = [];
    const headers: Record<string, string>[] = [];
    await readPlayers(steam({ 1: 1 }, calls, headers), 1, "secret-key");
    expect(calls[0]).not.toContain("secret-key");
    expect(headers[0]).toEqual({ "x-webapi-key": "secret-key" });
    await readPlayers(steam({ 1: 1 }, calls, headers), 1);
    expect(headers[1]).toEqual({});
  });

  it("keeps only ranks and app IDs from charts", async () => {
    expect(parseChart("steam-most-played", { response: { ranks: [] } })).toBeNull();
    expect(
      parseChart("steam-most-played", {
        response: { rollup_date: t0 / 1000, ranks: [{ rank: 1 }] },
      }),
    ).toBeNull();
    const page = parseChart("steam-most-played", {
      response: {
        rollup_date: t0 / 1000,
        ranks: [{ rank: 1, appid: 10, peak_in_game: 5 }, { rank: 1, appid: 11 }, null],
      },
    });
    expect(page).toEqual({
      period: "2026-12-03",
      entries: [{ rank: 1, appid: 10, last_week_rank: null }],
    });
    await expect(
      readChart(async () => new Response("", { status: 503 }), "steam-top-sellers"),
    ).rejects.toThrow("http_503");
    await expect(
      readChart(async () => {
        throw new Error("x");
      }, "steam-top-sellers"),
    ).rejects.toThrow("unreachable");
    await expect(readChart(async () => json({}), "steam-top-sellers")).rejects.toThrow(
      "invalid_chart",
    );
    const calls: string[] = [];
    const headers: Record<string, string>[] = [];
    await readChart(steam({}, calls, headers), "steam-top-sellers", "k");
    expect(JSON.parse(new URL(calls[0]).searchParams.get("input_json")!)).toMatchObject({
      page_count: 100,
    });
    expect(headers[0]).toEqual({ "x-webapi-key": "k" });
  });
});

describe("slot planning", () => {
  it("queues the hour's two slots and the hourly upkeep from one cron", async () => {
    const { sent, env: queueEnv } = captureQueue();
    await scheduleGlobal(queueEnv, t0 + 7 * 60_000);
    expect(sent).toEqual([
      { body: { kind: GLOBAL_SLOT, slot: t0 } },
      { body: { kind: GLOBAL_SLOT, slot: t0 + SLOT_MS }, delaySeconds: 23 * 60 },
      { body: { kind: "global.hourly", hour: t0 } },
    ]);
    expect(slotMessages(t0 + SLOT_MS)[1].delaySeconds).toBe(SLOT_MS / 1000);
  });

  it("plans due apps by tier inside the day's even share, then sweeps the catalog", async () => {
    await importStoreGames(
      env.DB,
      "steam",
      [10, 20, 30, 40].map((id) => ({ external_id: String(id), name: `Sweep ${id}` })),
    );
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO global_app (appid, tier, due_at, peak_24h) VALUES (20, 3, ?, 5)",
      ).bind(t0 - HOUR_MS),
      env.DB.prepare(
        "INSERT INTO global_app (appid, tier, due_at, peak_24h) VALUES (900, 1, ?, 9)",
      ).bind(t0),
      env.DB.prepare(
        "INSERT INTO global_app (appid, tier, due_at, peak_24h) VALUES (901, 2, ?, 9)",
      ).bind(t0 + SLOT_MS),
    ]);
    const { sent, env: queueEnv } = captureQueue();
    const outcome = await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 }, t0 + 60_000);
    expect(outcome).toEqual({
      budget: Math.floor(DAILY_CALL_CAP / 28),
      due: 2,
      discover: 3,
      messages: 2,
    });
    expect(sent.map((message) => message.body)).toEqual([
      { kind: GLOBAL_SAMPLE, slot: t0, chunk: 0, appids: [900, 20], discover: false },
      { kind: GLOBAL_SAMPLE, slot: t0, chunk: 1, appids: [10, 30, 40], discover: true },
    ]);
    expect(await env.DB.prepare("SELECT cursor, cycles FROM global_sweep").first()).toEqual({
      cursor: "",
      cycles: 1,
    });
    expect(await day("2026-12-03")).toMatchObject({ planned: 5, rows_written: 3 });

    expect(await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 }, t0 + 120_000)).toEqual({
      skipped: "duplicate",
    });
    expect(
      await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 - SLOT_MS }, t0 + 60_000),
    ).toEqual({ skipped: "stale" });
    await expect(planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 + 1 }, t0)).rejects.toThrow(
      "invalid_slot",
    );
  });

  it("frees the slot when the queue send fails, so the retry plans it again", async () => {
    await env.DB.prepare("INSERT INTO global_app (appid, tier, due_at) VALUES (1, 1, 0)").run();
    const failing = {
      ...env,
      REFRESH_QUEUE: {
        sendBatch: async () => {
          throw new Error("queue down");
        },
      } as unknown as Queue,
    };
    await expect(planSlot(failing, { kind: GLOBAL_SLOT, slot: t0 }, t0)).rejects.toThrow(
      "queue down",
    );
    expect(await day("2026-12-03")).toBeNull();
    const { sent, env: queueEnv } = captureQueue();
    const retried = await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 }, t0 + 60_000);
    expect(retried).toMatchObject({ due: 1 });
    expect(sent).toHaveLength(retried.messages!);
  });

  it("caps discovery per slot, keeps the cursor, and spends nothing once the day's cap is used", async () => {
    await env.DB.prepare("INSERT INTO global_day (day, planned) VALUES ('2026-12-03', ?)")
      .bind(DAILY_CALL_CAP - 10)
      .run();
    const { sent, env: queueEnv } = captureQueue();
    const outcome = await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 }, t0);
    expect(outcome).toMatchObject({ budget: 0, due: 0, discover: 0, messages: 0 });
    expect(sent).toHaveLength(0);

    await env.DB.prepare("DELETE FROM global_day").run();
    const ids = Array.from({ length: MAX_DISCOVERY_PER_SLOT + 5 }, (_, index) =>
      String(100_000 + index),
    );
    await importStoreGames(
      env.DB,
      "steam",
      ids.map((id) => ({ external_id: id, name: `Bulk ${id}` })),
    );
    const late = Date.parse("2026-12-03T23:30:00Z");
    const big = await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: late }, late);
    expect(big).toMatchObject({ budget: MAX_SLOT_BUDGET, discover: MAX_DISCOVERY_PER_SLOT });
    expect(
      sent.every((message) => (message.body as SampleMessage).appids.length <= SAMPLE_CHUNK),
    ).toBe(true);
    expect(
      await env.DB.prepare("SELECT cursor FROM global_sweep").first<string>("cursor"),
    ).not.toBe("");
  });
});

describe("sampling", () => {
  it("accepts a full payload and older smaller deliveries, and rejects an oversized payload before calling Steam", async () => {
    const calls: string[] = [];
    const appids = Array.from({ length: 121 }, (_, index) => index + 1);
    const dependencies = deps(steam({}, calls));
    const body: SampleMessage = { kind: GLOBAL_SAMPLE, slot: t0, chunk: 0, appids, discover: true };
    await expect(sampleChunk(env, body, dependencies)).rejects.toThrow("invalid_sample_message");
    expect(calls).toHaveLength(0);

    for (const [chunk, size] of [120, 80].entries()) {
      await expect(
        sampleChunk(env, { ...body, chunk, appids: appids.slice(0, size) }, dependencies),
      ).resolves.toMatchObject({ calls: size, noStats: size });
    }
    expect(await day("2026-12-03")).toMatchObject({ steam_calls: 200 });
  });

  it("updates tracked apps, adds discovered apps with players and counts calls and writes", async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO global_app (appid, tier, players, sampled_at, due_at, recent, peak_24h, day, day_peak)
        VALUES (1, 1, 40, ?, ?, ?, 40, '2026-12-02', 40)`).bind(
        t0 - HOUR_MS,
        t0,
        JSON.stringify([[(t0 - HOUR_MS) / 60_000, 40]]),
      ),
      env.DB.prepare(
        "INSERT INTO global_app (appid, tier, due_at) VALUES (2, 3, 0), (3, 2, 0), (4, 3, 0)",
      ),
    ]);
    const fetcher = steam({ 1: 30, 3: "fail", 4: 12, 5: 9, 6: 0 });
    const tracked = await sampleChunk(
      env,
      { kind: GLOBAL_SAMPLE, slot: t0, chunk: 0, appids: [1, 2, 3, 4], discover: false },
      deps(fetcher),
    );
    expect(tracked).toEqual({
      calls: 4,
      sampled: 2,
      noStats: 1,
      failures: 1,
      discovered: 0,
      blocked: false,
    });
    expect(await app(1)).toMatchObject({
      players: 30,
      peak_24h: 40,
      day: "2026-12-03",
      day_peak: 30,
      due_at: t0 + SLOT_MS,
    });
    expect(
      await env.DB.prepare(
        "SELECT peak FROM global_app_day WHERE appid = 1 AND day = '2026-12-02'",
      ).first("peak"),
    ).toBe(40);
    expect(await app(2)).toMatchObject({
      players: 0,
      sampled_at: 0,
      recent: "[]",
      day: "",
      failures: 0,
      due_at: t0 + DAY_MS,
    });
    expect(await app(3)).toMatchObject({ failures: 1, sampled_at: 0, due_at: t0 + HOUR_MS });
    expect(await app(4)).toMatchObject({ players: 12, peak_24h: 12 });

    const discovered = await sampleChunk(
      env,
      { kind: GLOBAL_SAMPLE, slot: t0, chunk: 1, appids: [5, 6, 7], discover: true },
      deps(fetcher),
    );
    expect(discovered).toMatchObject({ calls: 3, sampled: 1, discovered: 1, noStats: 1 });
    expect(await app(5)).toMatchObject({ tier: 3, players: 9, peak_24h: 9, due_at: t0 + DAY_MS });
    expect(await app(6)).toBeNull();
    expect(await day("2026-12-03")).toMatchObject({
      steam_calls: 7,
      sampled: 3,
      failures: 1,
      discovered: 1,
      no_stats: 2,
    });
    expect((await day("2026-12-03"))!.rows_written).toBeGreaterThanOrEqual(7);

    await expect(
      sampleChunk(
        env,
        { kind: GLOBAL_SAMPLE, slot: t0, chunk: 2, appids: [0], discover: true },
        deps(fetcher),
      ),
    ).rejects.toThrow("invalid_sample_message");

    const calls: string[] = [];
    expect(
      await sampleChunk(
        env,
        { kind: GLOBAL_SAMPLE, slot: t0, chunk: 0, appids: [1, 2, 3, 4], discover: false },
        deps(steam({}, calls)),
      ),
    ).toMatchObject({ skipped: "duplicate", calls: 0 });
    expect(calls).toHaveLength(0);
    expect((await day("2026-12-03"))!.steam_calls).toBe(7);
  });

  it("reserves calls against the day's cap before calling Steam, on the day the calls happen", async () => {
    await env.DB.prepare("INSERT INTO global_day (day, steam_calls) VALUES ('2026-12-04', ?)")
      .bind(DAILY_CALL_CAP - 2)
      .run();
    const calls: string[] = [];
    const slot = Date.parse("2026-12-03T23:30:00Z");
    const late = deps(steam({ 1: 1, 2: 1, 3: 1 }, calls), Date.parse("2026-12-04T00:05:00Z"));
    expect(
      await sampleChunk(
        env,
        { kind: GLOBAL_SAMPLE, slot, chunk: 7, appids: [1, 2, 3], discover: true },
        late,
      ),
    ).toMatchObject({ skipped: "budget", calls: 0 });
    expect(calls).toHaveLength(0);
    expect(
      await sampleChunk(
        env,
        { kind: GLOBAL_SAMPLE, slot, chunk: 8, appids: [1, 2], discover: true },
        late,
      ),
    ).toMatchObject({ calls: 2, discovered: 2 });
    expect(await day("2026-12-04")).toMatchObject({ steam_calls: DAILY_CALL_CAP });
    expect(await day("2026-12-03")).toBeNull();
  });

  it("never folds over a sample another chunk committed after this chunk read the row", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at) VALUES (1, 1, 5, 0)",
    ).run();
    let batches = 0;
    const racingDb = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        if (batches++ === 1) {
          await env.DB.prepare(
            "UPDATE global_app SET sampled_at = ?, players = 1000, peak_24h = 1000, day_peak = 1000 WHERE appid = 1",
          )
            .bind(t0 - 60_000)
            .run();
        }
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    await sampleChunk(
      { ...env, DB: racingDb },
      { kind: GLOBAL_SAMPLE, slot: t0, chunk: 3, appids: [1], discover: false },
      deps(steam({ 1: 20 })),
    );
    expect(await app(1)).toMatchObject({ players: 1000, peak_24h: 1000, day_peak: 1000 });
  });

  it("stops calling Steam at the end of the day its calls were reserved on", async () => {
    let clock = Date.parse("2026-12-03T23:59:59.990Z");
    const calls: string[] = [];
    const ticking: Fetch = async (url) => {
      clock += 5;
      return steam({ 1: 1, 2: 1, 3: 1, 4: 1 }, calls)(url);
    };
    const slot = Date.parse("2026-12-03T23:30:00Z");
    const outcome = await sampleChunk(
      env,
      { kind: GLOBAL_SAMPLE, slot, chunk: 0, appids: [1, 2, 3, 4], discover: true },
      { ...deps(ticking), now: () => clock },
    );
    expect(outcome.calls).toBeLessThan(4);
    expect(calls).toHaveLength(outcome.calls);
    expect(await day("2026-12-03")).toMatchObject({ steam_calls: 4 });
  });

  it("drops expired messages and lets a chunk whose claim failed run on retry", async () => {
    const calls: string[] = [];
    expect(
      await sampleChunk(
        env,
        { kind: GLOBAL_SAMPLE, slot: t0, chunk: 0, appids: [1], discover: true },
        deps(steam({ 1: 1 }, calls), t0 + 3 * HOUR_MS),
      ),
    ).toMatchObject({ skipped: "expired" });
    let failures = 1;
    const flaky = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        if (failures-- > 0) throw new Error("D1 unavailable");
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    const body: SampleMessage = {
      kind: GLOBAL_SAMPLE,
      slot: t0,
      chunk: 1,
      appids: [1],
      discover: true,
    };
    await expect(
      sampleChunk({ ...env, DB: flaky }, body, deps(steam({ 1: 1 }, calls))),
    ).rejects.toThrow("D1 unavailable");
    expect(await day("2026-12-03")).toBeNull();
    expect(
      await sampleChunk({ ...env, DB: flaky }, body, deps(steam({ 1: 1 }, calls))),
    ).toMatchObject({ calls: 1, discovered: 1 });
    expect(calls).toHaveLength(1);
  });

  it("keeps another chunk's newer sample and the tier's current interval", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at) VALUES (1, 3, 5, 0), (2, 3, 5, 0)",
    ).run();
    const racingDb = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await env.DB.batch([
          env.DB.prepare("UPDATE global_app SET sampled_at = ?, players = 99 WHERE appid = 1").bind(
            t0 + HOUR_MS,
          ),
          env.DB.prepare("UPDATE global_app SET tier = 1 WHERE appid = 2"),
        ]);
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    await sampleChunk(
      { ...env, DB: racingDb },
      { kind: GLOBAL_SAMPLE, slot: t0, chunk: 0, appids: [1, 2], discover: false },
      deps(steam({ 1: 10, 2: 20 })),
    );
    expect(await app(1)).toMatchObject({ sampled_at: t0 + HOUR_MS, players: 99 });
    expect(await app(2)).toMatchObject({ players: 20, due_at: t0 + SLOT_MS });
  });

  it.each([
    ["no stats", {}],
    ["players", { 1: 7 }],
  ])("ignores an older failed read saved after a later answer with %s", async (_, answer) => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at) VALUES (1, 3, 5, 0)",
    ).run();
    const read = (at: number, counts: Parameters<typeof steam>[0], chunk: number, DB = env.DB) =>
      sampleChunk(
        { ...env, DB },
        { kind: GLOBAL_SAMPLE, slot: t0, chunk, appids: [1], discover: false },
        deps(steam(counts), at),
      );
    let batches = 0;
    const lateDb = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        if (batches++ === 1) await read(t0 + 60_000, answer, 1);
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    await read(t0, { 1: "fail" }, 0, lateDb);
    expect(await app(1)).toMatchObject({ failures: 0, due_at: t0 + DAY_MS });
  });

  it.each<[string, Parameters<typeof steam>[0], Record<string, number>]>([
    ["no stats", {}, { failures: 0, due_at: t0 + DAY_MS }],
    ["players", { 1: 7 }, { failures: 0, due_at: t0 + DAY_MS, players: 7 }],
    ["a failed read", { 1: "fail" }, { failures: 4, due_at: t0 + 4 * HOUR_MS }],
  ])("stores %s when its clock runs a second behind the planner's", async (_, answer, stored) => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, failures, due_at) VALUES (1, 3, 3, ?)",
    )
      .bind(t0)
      .run();
    const { sent, env: queueEnv } = captureQueue();
    await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 }, t0);
    await sampleChunk(env, sent[0].body as SampleMessage, deps(steam(answer), t0 - 1_000));
    expect(await app(1)).toMatchObject(stored);
    expect(
      await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: t0 + SLOT_MS }, t0 + SLOT_MS),
    ).toMatchObject({ due: 0 });
  });

  describe("a read planned for midnight whose clock still shows the day before", () => {
    const midnight = Date.parse("2026-12-04T00:00:00Z");
    const early = (counts: Parameters<typeof steam>[0], calls: string[] = []) =>
      deps(steam(counts, calls), midnight - 1_000);
    const useUp = (day: string) =>
      env.DB.prepare("INSERT INTO global_day (day, steam_calls) VALUES (?, ?)")
        .bind(day, DAILY_CALL_CAP)
        .run();

    it("belongs to the new day with its peak, its calls and its sample", async () => {
      await useUp("2026-12-03");
      await env.DB.prepare(
        "INSERT INTO global_app (appid, tier, due_at, day, day_peak) VALUES (1, 3, ?, '2026-12-03', 88)",
      )
        .bind(midnight)
        .run();
      const { sent, env: queueEnv } = captureQueue();
      await planSlot(queueEnv, { kind: GLOBAL_SLOT, slot: midnight }, midnight);
      await sampleChunk(env, sent[0].body as SampleMessage, early({ 1: 12 }));
      expect(await app(1)).toMatchObject({ players: 12, day: "2026-12-04", day_peak: 12 });
      expect(await day("2026-12-04")).toMatchObject({ steam_calls: 1, sampled: 1 });
      expect(await day("2026-12-03")).toMatchObject({ steam_calls: DAILY_CALL_CAP, sampled: 0 });
    });

    it("isn't made once the new day's calls are used up", async () => {
      await useUp("2026-12-04");
      const calls: string[] = [];
      expect(
        await sampleChunk(
          env,
          { kind: GLOBAL_SAMPLE, slot: midnight, chunk: 0, appids: [1], discover: false },
          early({ 1: 12 }, calls),
        ),
      ).toMatchObject({ skipped: "budget" });
      expect(calls).toHaveLength(0);
    });
  });

  it("starts counting failures again after an answer with no stats", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, failures, due_at) VALUES (1, 3, 4, 0)",
    ).run();
    const read = (slot: number, counts: Parameters<typeof steam>[0]) =>
      sampleChunk(
        env,
        { kind: GLOBAL_SAMPLE, slot, chunk: 0, appids: [1], discover: false },
        deps(steam(counts), slot),
      );
    await read(t0, {});
    expect(await app(1)).toMatchObject({ failures: 0, due_at: t0 + DAY_MS });
    await read(t0 + DAY_MS, { 1: "fail" });
    expect(await app(1)).toMatchObject({ failures: 1, due_at: t0 + DAY_MS + HOUR_MS });
  });

  it("stops calling Steam on a block and leaves the rest due", async () => {
    const appids = Array.from({ length: 30 }, (_, index) => index + 1);
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, due_at) SELECT value, 3, 0 FROM json_each(?)",
    )
      .bind(JSON.stringify(appids))
      .run();
    const counts: Record<number, number | "block"> = Object.fromEntries(
      appids.map((id) => [id, 5]),
    );
    counts[1] = "block";
    const calls: string[] = [];
    const outcome = await sampleChunk(
      env,
      { kind: GLOBAL_SAMPLE, slot: t0, chunk: 0, appids, discover: false },
      deps(steam(counts, calls)),
    );
    expect(outcome.blocked).toBe(true);
    expect(calls.length).toBeLessThan(appids.length);
    expect(await app(1)).toMatchObject({ due_at: 0 });
  });
});

describe("hourly upkeep", () => {
  it("reads charts once a day, tracks charted apps, re-tiers, snapshots ranks and prunes", async () => {
    const rows = Array.from({ length: TIER_SIZE + 2 }, (_, index) => [
      5_000 + index,
      100_000 - index,
    ]);
    await env.DB.prepare(`INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h)
      SELECT value->>0, 3, ?1, ?2, value->>1 FROM json_each(?3)`)
      .bind(t0 - HOUR_MS, t0 + DAY_MS, JSON.stringify(rows))
      .run();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (4, 1, ?, 0, 9999999)",
      ).bind(t0 - 2 * DAY_MS),
      env.DB.prepare(
        "INSERT INTO global_chart VALUES ('steam-most-played', '2026-12-03', 3, 42, NULL, 0)",
      ),
      env.DB.prepare(
        "INSERT INTO global_app_day (appid, day, peak) VALUES (5000, '2026-10-01', 1), (5000, '2026-12-01', 1)",
      ),
      env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES ('global.slot:1', 1)"),
    ]);
    const calls: string[] = [];
    const counters = await runHourly(env, deps(steam({}, calls)));
    expect(counters).toMatchObject({ chart_calls: 2 });
    expect(calls).toHaveLength(2);
    expect(
      await env.DB.prepare(
        "SELECT chart, period, rank, appid, last_week_rank FROM global_chart ORDER BY chart, rank",
      )
        .all()
        .then((result) => result.results),
    ).toEqual([
      { chart: "steam-most-played", period: "2026-12-03", rank: 1, appid: 730, last_week_rank: 1 },
      { chart: "steam-most-played", period: "2026-12-03", rank: 2, appid: 570, last_week_rank: 3 },
      {
        chart: "steam-top-sellers",
        period: "2026-12-01",
        rank: 1,
        appid: 2272360,
        last_week_rank: null,
      },
    ]);
    expect(await app(730)).toMatchObject({ due_at: t0 });
    expect(await app(2272360)).toMatchObject({ tier: 3, due_at: t0 });
    expect(await app(5000)).toMatchObject({ tier: 1, due_at: t0 });
    expect(await app(5000 + TIER_SIZE)).toMatchObject({ tier: 2, due_at: t0 });
    expect(await app(4)).toMatchObject({ tier: 3 });
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM global_rank_day WHERE appid = 4").first("n"),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM global_rank_day WHERE day = '2026-12-03'",
      ).first("n"),
    ).toBe(TIER_SIZE + 2);
    expect(
      await env.DB.prepare("SELECT rank FROM global_rank_day WHERE appid = 5001").first("rank"),
    ).toBe(2);
    expect(
      await env.DB.prepare("SELECT day FROM global_app_day")
        .all()
        .then((result) => result.results),
    ).toEqual([{ day: "2026-12-01" }]);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM job_lease WHERE name = 'global.slot:1'",
      ).first("n"),
    ).toBe(0);

    calls.length = 0;
    await runHourly(env, deps(steam({}, calls), t0 + HOUR_MS));
    expect(calls).toHaveLength(0);
    expect((await day("2026-12-03"))!.chart_calls).toBe(2);
  });

  it("retries a failed chart after 6 hours at the earliest and at most twice a day", async () => {
    const calls: string[] = [];
    const failing: Fetch = async (url) => {
      calls.push(url);
      return new Response("", { status: 500 });
    };
    await expect(runHourly(env, deps(failing))).rejects.toThrow(
      "steam-most-played: steam-most-played: http_500",
    );
    await runHourly(env, deps(failing, t0 + HOUR_MS));
    expect(calls).toHaveLength(2);
    await expect(runHourly(env, deps(failing, t0 + 6 * HOUR_MS))).rejects.toThrow("http_500");
    expect(calls).toHaveLength(4);
    await runHourly(env, deps(failing, t0 + 12 * HOUR_MS));
    expect(calls).toHaveLength(4);
    expect((await day("2026-12-03"))!.steam_calls).toBe(4);
  });

  it("never calls a chart on a different day than its attempt and reservation", async () => {
    let clock = Date.parse("2026-12-03T23:59:59.997Z");
    const calls: string[] = [];
    const ticking = { ...deps(steam({}, calls)), now: () => (clock += 1) - 1 };
    await expect(runHourly(env, ticking)).rejects.toThrow("steam-most-played: day_rollover");
    expect(calls.some((url) => url.includes("GetMostPlayedGames"))).toBe(false);
    expect(
      await env.DB.prepare(
        "SELECT name FROM job_lease WHERE name LIKE 'global.chart-attempt:%' ORDER BY name",
      )
        .all()
        .then((result) => result.results.map((row) => row.name)),
    ).toEqual(["global.chart-attempt:steam-most-played:2026-12-03:1"]);
  });

  it("skips charts once the day's Steam calls reach their cap", async () => {
    await env.DB.prepare(
      "INSERT INTO global_day (day, steam_calls) VALUES ('2026-12-03', 95000)",
    ).run();
    const calls: string[] = [];
    await expect(runHourly(env, deps(steam({}, calls)))).rejects.toThrow("steam_call_cap");
    expect(calls).toHaveLength(0);
  });

  it("stores IGDB's own popularity types when credentials are set", async () => {
    await importIgdbGames(env.DB, [
      {
        external_id: "77",
        name: "Popular Fixture",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [],
      },
    ]);
    await env.DB.prepare("INSERT INTO global_igdb_popularity VALUES (99, 1, 1.0, 1, 0)").run();
    const queries: string[] = [];
    const igdbFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.origin === "https://id.twitch.tv")
        return json({ access_token: "token", expires_in: 3600, token_type: "bearer" });
      if (url.origin === "https://api.twitch.tv" && url.pathname.startsWith("/helix/"))
        return json({ data: [] });
      const body = String(init?.body);
      queries.push(body);
      const type = Number(/popularity_type = (\d+)/.exec(body)![1]);
      return json([
        { game_id: 77, value: 0.5 / type, popularity_type: type },
        { game_id: 77, value: 0.1, popularity_type: type },
      ]);
    }) as typeof fetch;
    const igdbEnv = { ...env, IGDB_CLIENT_ID: "client", IGDB_CLIENT_SECRET: "secret" };
    await env.DB.prepare(
      "UPDATE catalog_refresh_lock SET owner = 'catalog', expires_at = ? WHERE id = 1",
    )
      .bind(t0 + 60_000)
      .run();
    expect(
      (await runHourly(igdbEnv, { ...deps(steam({})), igdbFetch })).igdb_calls,
    ).toBeUndefined();
    await env.DB.prepare(
      "UPDATE catalog_refresh_lock SET owner = NULL, expires_at = 0 WHERE id = 1",
    ).run();
    const counters = await runHourly(igdbEnv, { ...deps(steam({}), t0 + HOUR_MS), igdbFetch });
    expect(counters.igdb_calls).toBe(4);
    expect(queries[0]).toContain("where popularity_type = 1; sort value desc; limit 500;");
    expect(
      await env.DB.prepare("SELECT owner FROM catalog_refresh_lock").first("owner"),
    ).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT igdb_id, popularity_type, value, rank FROM global_igdb_popularity ORDER BY popularity_type",
      )
        .all()
        .then((result) => result.results),
    ).toEqual(
      [1, 2, 3, 4].map((type) => ({
        igdb_id: 77,
        popularity_type: type,
        value: 0.5 / type,
        rank: 1,
      })),
    );
    await env.DB.prepare("DELETE FROM job_lease WHERE name = 'global.igdb'").run();
    await runHourly(igdbEnv, { ...deps(steam({}), t0 + 2 * HOUR_MS), igdbFetch });
    expect(
      await env.DB.prepare("SELECT DISTINCT updated_at FROM global_igdb_popularity")
        .all()
        .then((result) => result.results),
    ).toEqual([{ updated_at: t0 + HOUR_MS }]);
    expect(
      await env.DB.prepare("SELECT DISTINCT fetched_at FROM global_igdb_popularity_freshness")
        .all()
        .then((result) => result.results),
    ).toEqual([{ fetched_at: t0 + 2 * HOUR_MS }]);

    const bad = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { origin } = new URL(String(input));
      if (origin === "https://id.twitch.tv")
        return json({ access_token: "token", expires_in: 3600, token_type: "bearer" });
      if (origin === "https://api.twitch.tv") return json({ data: [] });
      return String(init?.body).includes("popularity_type = 1;")
        ? json([{ game_id: 77, value: 0.5, popularity_type: 1 }])
        : json([{ game_id: 77, value: "high", popularity_type: 2 }]);
    }) as typeof fetch;
    await env.DB.prepare("DELETE FROM job_lease").run();
    await expect(
      runHourly(igdbEnv, { ...deps(steam({}), t0 + 3 * HOUR_MS), igdbFetch: bad }),
    ).rejects.toThrow("invalid_igdb_popularity");
    const { results: freshness } = await env.DB.prepare(
      "SELECT * FROM global_igdb_popularity_freshness ORDER BY popularity_type",
    ).all();
    expect(freshness).toEqual(
      [1, 2, 3, 4].map((type) => ({
        popularity_type: type,
        fetched_at: t0 + (type === 1 ? 3 : 2) * HOUR_MS,
      })),
    );
  }, 30_000);
});

describe("queue dispatch", () => {
  it("routes the global message kinds", async () => {
    const acked: string[] = [];
    const message = (id: string, body: unknown) => ({
      id,
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => acked.push(id),
      retry: () => undefined,
    });
    const { env: queueEnv } = captureQueue();
    await handleQueue(
      {
        queue: "test",
        messages: [
          message("slot", { kind: GLOBAL_SLOT, slot: t0 }),
          message("sample", {
            kind: GLOBAL_SAMPLE,
            slot: t0,
            chunk: 99,
            appids: [1],
            discover: true,
          }),
          message("hourly", { kind: "global.hourly", hour: t0 }),
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<unknown>,
      queueEnv,
      {
        fetcher: async () => new Response(),
        now: () => t0,
        steamFetch: steam({ 1: 3 }),
      },
    );
    expect(acked).toEqual(["slot", "sample", "hourly"]);
    expect(await app(1)).toMatchObject({ players: 3 });
  });

  it("retries the hourly message while another delivery holds an unfinished snapshot", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (7, 1, ?, 0, 50)",
    )
      .bind(t0)
      .run();
    await env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?, ?)")
      .bind(`global.blend:${t0}`, t0 + 5 * 60_000)
      .run();
    const deliver = async (now: number) => {
      const outcome: string[] = [];
      await handleQueue(
        {
          queue: "test",
          messages: [
            {
              id: "hourly",
              body: { kind: "global.hourly", hour: t0 },
              attempts: 1,
              timestamp: new Date(),
              ack: () => outcome.push("ack"),
              retry: () => outcome.push("retry"),
            },
          ],
          ackAll: () => undefined,
          retryAll: () => undefined,
        } as unknown as MessageBatch<unknown>,
        captureQueue().env,
        { fetcher: async () => new Response(), now: () => now, steamFetch: steam({}) },
      );
      return outcome;
    };
    expect(await deliver(t0 + 60_000)).toEqual(["retry"]);
    expect(await deliver(t0 + 6 * 60_000)).toEqual(["ack"]);
    expect(
      await env.DB.prepare("SELECT subject FROM global_blend WHERE at = ?")
        .bind(t0)
        .all()
        .then((result) => result.results),
    ).toEqual([{ subject: "steam:7" }]);
  });
});

async function writeSnapshot(at: number, entries: Parameters<typeof priorChanges>[2]) {
  await env.DB.batch(await snapshotWrites(env.DB, at, entries));
}

function watchedDb(
  onBatch: (statements: D1PreparedStatement[], sqls: string[]) => D1PreparedStatement[],
): D1Database {
  const rawOf = new WeakMap<object, { raw: D1PreparedStatement; sql: string }>();
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(inner, name) {
        if (name === "bind") return (...values: unknown[]) => wrap(inner.bind(...values), sql);
        const value = Reflect.get(inner, name, inner);
        return typeof value === "function" ? value.bind(inner) : value;
      },
    });
    rawOf.set(proxy, { raw: statement, sql });
    return proxy;
  };
  return new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (key === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const raw = statements.map((statement) => rawOf.get(statement)?.raw ?? statement);
          return target.batch(
            onBatch(
              raw,
              statements.map((statement) => rawOf.get(statement)?.sql ?? ""),
            ),
          );
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("Global blend and Twitch", () => {
  it("scores each source by log rank and blends with fixed weights", () => {
    expect(sourceScore(1, 500)).toBe(100);
    expect(sourceScore(501, 500)).toBe(0);
    expect(sourceScore(0, 500)).toBe(0);
    expect(sourceScore(5, 2000) - sourceScore(10, 2000)).toBeCloseTo(
      sourceScore(500, 2000) - sourceScore(1000, 2000),
    );
    expect(Object.values(BLEND_WEIGHTS).reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);

    const entries = blend(
      [
        { appid: 10, rank: 1, game_id: "g-a" },
        { appid: 11, rank: 3, game_id: "g-a" },
        { appid: 20, rank: 2, game_id: null },
      ],
      [
        { popularity_type: 3, rank: 1, game_id: "g-b" },
        { popularity_type: 2, rank: 1, game_id: "g-a" },
        { popularity_type: 9, rank: 1, game_id: "g-c" },
      ],
    );
    expect(
      entries.map(({ rank, subject, game_id, steam_appid }) => ({
        rank,
        subject,
        game_id,
        steam_appid,
      })),
    ).toEqual([
      { rank: 1, subject: "game:g-a", game_id: "g-a", steam_appid: 10 },
      { rank: 2, subject: "steam:20", game_id: null, steam_appid: 20 },
      { rank: 3, subject: "game:g-b", game_id: "g-b", steam_appid: null },
    ]);
    expect(entries[0].score).toBeCloseTo(0.55 * 100 + 0.15 * 100, 3);
    expect(entries[2].score).toBe(15);
  });

  const token = json({ access_token: "token", expires_in: 3600, token_type: "bearer" });
  const igdbEnv = () => ({ ...env, IGDB_CLIENT_ID: "client", IGDB_CLIENT_SECRET: "secret" });

  it("calls the injected fetch unbound, as Workers' own fetch requires", async () => {
    const urls: string[] = [];
    // Workers' global fetch throws "Illegal invocation" when called with any other `this`.
    const strictFetch = async function (this: unknown, input: RequestInfo | URL) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      const url = new URL(String(input));
      if (url.origin === "https://id.twitch.tv") return token.clone();
      if (url.origin !== "https://api.twitch.tv") return json([]);
      urls.push(url.href);
      if (url.pathname === "/helix/games/top") return json({ data: [{ id: "1", igdb_id: "77" }] });
      return json({ data: [{ id: "5", game_id: "1", viewer_count: 3 }], pagination: {} });
    } as typeof fetch;
    await runHourly(igdbEnv(), { ...deps(steam({})), igdbFetch: strictFetch });
    expect(urls.length).toBeGreaterThan(0);
    expect(
      await env.DB.prepare("SELECT twitch_game_id, viewers FROM global_twitch")
        .all()
        .then((result) => result.results),
    ).toEqual([{ twitch_game_id: "1", viewers: 3 }]);
  }, 20_000);

  it("reads Twitch live viewers hourly for display only", async () => {
    const urls: string[] = [];
    const twitch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.host === "id.twitch.tv") return token.clone();
      if (url.host !== "api.twitch.tv") return json([]);
      urls.push(url.pathname + url.search);
      if (url.pathname === "/helix/games/top") {
        return json({
          data: [
            { id: "1", name: "A", igdb_id: "77" },
            { id: "2", name: "Just Chatting", igdb_id: "" },
          ],
        });
      }
      return url.searchParams.has("after")
        ? json({
            data: [
              { id: "103", game_id: "2", viewer_count: 50 },
              { id: "101", game_id: "1", viewer_count: 300 },
            ],
            pagination: {},
          })
        : json({
            data: [
              { id: "101", game_id: "1", viewer_count: 300 },
              { id: "102", game_id: "1", viewer_count: 20 },
              { id: "104", game_id: "9", viewer_count: 5 },
            ],
            pagination: { cursor: "next" },
          });
    }) as typeof fetch;
    await env.DB.prepare("INSERT INTO global_twitch VALUES ('old', NULL, 3, 1, 1, 0)").run();
    const counters = await runHourly(igdbEnv(), { ...deps(steam({})), igdbFetch: twitch });
    expect(counters.twitch_calls).toBe(3);
    expect(urls).toEqual([
      "/helix/games/top?first=100",
      "/helix/streams?first=100&type=live",
      "/helix/streams?first=100&type=live&after=next",
    ]);
    expect(
      await env.DB.prepare(
        "SELECT twitch_game_id, igdb_id, rank, viewers, channels FROM global_twitch ORDER BY rank",
      )
        .all()
        .then((result) => result.results),
    ).toEqual([
      { twitch_game_id: "1", igdb_id: 77, rank: 1, viewers: 320, channels: 2 },
      { twitch_game_id: "2", igdb_id: null, rank: 2, viewers: 50, channels: 1 },
    ]);
    urls.length = 0;
    await runHourly(igdbEnv(), { ...deps(steam({}), t0 + 30 * 60_000), igdbFetch: twitch });
    expect(urls).toHaveLength(0);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM global_blend WHERE subject LIKE '%twitch%'",
      ).first("n"),
    ).toBe(0);

    const broken = (async (input: RequestInfo | URL) =>
      new URL(String(input)).origin === "https://id.twitch.tv"
        ? token.clone()
        : json({ data: [{ id: "x" }] })) as typeof fetch;
    await env.DB.prepare(
      "DELETE FROM job_lease WHERE name LIKE 'global.twitch%' OR name LIKE 'global.hourly-done:%'",
    ).run();
    await expect(
      runHourly(igdbEnv(), { ...deps(steam({}), t0 + HOUR_MS), igdbFetch: broken }),
    ).rejects.toThrow("twitch: invalid_twitch_page");
    expect((await day("2026-12-03"))!.twitch_calls).toBe(4);
  }, 20_000);

  it("rejects oversized or looping Helix pages", async () => {
    const pages = (streams: unknown) =>
      (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.origin === "https://id.twitch.tv") return token.clone();
        if (url.pathname === "/helix/games/top") return json({ data: [{ id: "1", igdb_id: "" }] });
        return json(streams);
      }) as typeof fetch;
    const tooMany = {
      data: Array.from({ length: 101 }, (_, i) => ({
        id: String(i + 1),
        game_id: "1",
        viewer_count: 1,
      })),
    };
    await expect(
      runHourly(igdbEnv(), { ...deps(steam({})), igdbFetch: pages(tooMany) }),
    ).rejects.toThrow("twitch: invalid_twitch_page");
    await env.DB.prepare(
      "DELETE FROM job_lease WHERE name LIKE 'global.twitch%' OR name LIKE 'global.hourly-done:%'",
    ).run();
    const looping = {
      data: [{ id: "5", game_id: "1", viewer_count: 1 }],
      pagination: { cursor: "same" },
    };
    await expect(
      runHourly(igdbEnv(), { ...deps(steam({})), igdbFetch: pages(looping) }),
    ).rejects.toThrow("twitch: invalid_twitch_page");
    let first = true;
    const emptyLoop = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.origin === "https://id.twitch.tv") return token.clone();
      if (url.pathname === "/helix/games/top") return json({ data: [{ id: "1", igdb_id: "" }] });
      const body = first
        ? { data: [{ id: "5", game_id: "1", viewer_count: 1 }], pagination: { cursor: "c1" } }
        : { data: [], pagination: { cursor: "c1" } };
      first = false;
      return json(body);
    }) as typeof fetch;
    const shifting = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.host === "id.twitch.tv") return token.clone();
      if (url.pathname === "/helix/games/top") return json({ data: [{ id: "1", igdb_id: "" }] });
      const after = url.searchParams.get("after");
      if (after === null)
        return json({
          data: [{ id: "5", game_id: "1", viewer_count: 7 }],
          pagination: { cursor: "c1" },
        });
      if (after === "c1") return json({ data: [], pagination: { cursor: "c2" } });
      return json({ data: [{ id: "6", game_id: "1", viewer_count: 3 }], pagination: {} });
    }) as typeof fetch;
    await env.DB.prepare(
      "DELETE FROM job_lease WHERE name LIKE 'global.twitch%' OR name LIKE 'global.hourly-done:%'",
    ).run();
    await runHourly(igdbEnv(), { ...deps(steam({})), igdbFetch: shifting });
    expect(
      await env.DB.prepare(
        "SELECT viewers, channels FROM global_twitch WHERE twitch_game_id = '1'",
      ).first(),
    ).toEqual({ viewers: 10, channels: 2 });
    for (const fetcher of [
      emptyLoop,
      pages({ data: [], pagination: "end" }),
      pages({ data: [{ id: "9", game_id: 5, viewer_count: 1 }] }),
    ]) {
      await env.DB.prepare(
        "DELETE FROM job_lease WHERE name LIKE 'global.twitch%' OR name LIKE 'global.hourly-done:%'",
      ).run();
      await expect(
        runHourly(igdbEnv(), { ...deps(steam({})), igdbFetch: fetcher }),
      ).rejects.toThrow("twitch: invalid_twitch_page");
    }
  }, 40_000);

  it("keeps the hourly change work and chart reads small (real catalog mappings)", async () => {
    await importStoreGames(
      env.DB,
      "steam",
      Array.from({ length: 1000 }, (_, i) => ({
        external_id: String(90_001 + i),
        name: `Budget ${i}`,
      })),
    );
    const games = await env.DB.prepare(
      "SELECT external_id, game_id FROM game_external_ids WHERE provider = 'steam' AND external_id >= '90001' AND external_id <= '91000'",
    )
      .all<{ external_id: string; game_id: string }>()
      .then((result) => result.results);
    expect(games).toHaveLength(1000);
    await importStoreGames(
      env.DB,
      "steam",
      Array.from({ length: 4000 }, (_, i) => ({
        external_id: String(50_001 + i),
        name: `Other ${i}`,
      })),
    );
    const hour = Math.floor(t0 / HOUR_MS) * HOUR_MS;
    for (const [at, step] of [
      [hour - DAY_MS, 13],
      [hour - 7 * DAY_MS, 17],
    ] as const) {
      await env.DB.prepare(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
        INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score)
        SELECT ?1, i, 'steam:' || (90001 + (i * CAST(?2 AS INTEGER)) % 1000), NULL, 90001 + (i * CAST(?2 AS INTEGER)) % 1000, 100.0 - i / 10.0 FROM n
      `)
        .bind(at, step)
        .run();
    }
    let read = 0;
    const budget = async (work: () => Promise<unknown>) => {
      read = 0;
      await work();
      return read;
    };
    const batchCounted = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch(statements);
            for (const result of results) read += result.meta.rows_read ?? 0;
            return results;
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const entries = games.map((game, i) => ({
      rank: i + 1,
      subject: `game:${game.game_id}`,
      game_id: game.game_id,
      steam_appid: Number(game.external_id),
      score: 99 - i / 20,
    }));
    let changes: Awaited<ReturnType<typeof priorChanges>>["changes"] = [];
    expect(
      await budget(async () => {
        ({ changes } = await priorChanges(batchCounted, hour, entries));
      }),
    ).toBeLessThan(7_000);
    expect(changes.every((change) => change.rank_24h !== null && change.rank_7d !== null)).toBe(
      true,
    );
    await writeSnapshot(hour, entries);

    const counted = new Proxy(env.DB, {
      get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key, target);
        return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
            new Proxy(statement, {
              get(inner, name) {
                if (name === "bind") return (...values: unknown[]) => wrap(inner.bind(...values));
                if (name === "all" || name === "first") {
                  return async (...args: unknown[]) => {
                    const result = await inner.all();
                    read += result.meta.rows_read ?? 0;
                    return name === "all"
                      ? result
                      : (result.results[0] ?? null) &&
                          (args[0] ? result.results[0][args[0] as string] : result.results[0]);
                  };
                }
                const value = Reflect.get(inner, name, inner);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          return wrap(target.prepare(sql));
        };
      },
    });
    const snaps = (await snapshots(env.DB, t0))!;
    expect(snaps).toEqual({ at: hour, at_24h: hour - DAY_MS, at_7d: hour - 7 * DAY_MS });
    expect(await budget(() => blendTop(counted, snaps, 50, 0))).toBeLessThan(80);
    expect(await budget(() => blendTop(counted, snaps, 1, 999))).toBeLessThan(10);
    for (const window of ["24h", "7d"] as const) {
      expect(await budget(() => blendRising(counted, snaps, window, 1))).toBeLessThan(5);
      expect(await budget(() => blendRising(counted, snaps, window, 50))).toBeLessThan(60);
      expect(await blendRising(env.DB, snaps, window, 50)).toHaveLength(50);
    }
    expect(await budget(() => blendOfGame(counted, t0, games[0].game_id))).toBeLessThan(5);
  }, 30_000);

  it("writes one row per game and hour, and still finds a game without searching the snapshot", async () => {
    const hour = Math.floor(t0 / HOUR_MS) * HOUR_MS;
    const ids = Array.from({ length: 1001 }, () => crypto.randomUUID());
    const snapshot = (games: string[]) =>
      games.map((id, i) => ({
        rank: i + 1,
        subject: `game:${id}`,
        game_id: id,
        steam_appid: i + 1,
        score: 99 - i / 20,
      }));
    await env.DB.batch(await snapshotWrites(env.DB, hour - HOUR_MS, snapshot(ids.slice(0, 1000))));
    const results = await env.DB.batch(
      await snapshotWrites(env.DB, hour, snapshot(ids.slice(1).reverse())),
    );
    // 1,000 games and the snapshot's own row. An index on the subject would add 1,000 entries.
    expect(results.reduce((sum, { meta }) => sum + meta.rows_written, 0)).toBe(1_001);

    const ranks = async () => {
      const found = [];
      for (const id of [ids[1000], ids[500], ids[1]])
        found.push((await blendOfGame(env.DB, t0, id))?.rank);
      return found;
    };
    expect(await ranks()).toEqual([1, 501, 1000]);
    expect(await blendOfGame(env.DB, t0, ids[0])).toBeNull();
    expect(await blendOfGame(env.DB, t0 + DAY_MS, ids[1])).toBeNull();

    // A Worker from before the map leaves it null.
    await env.DB.prepare("UPDATE global_blend_meta SET ranks = NULL").run();
    expect(await ranks()).toEqual([1, 501, 1000]);
    expect(await blendOfGame(env.DB, t0, ids[0])).toBeNull();
  });

  it("continues a game's history under the store game the catalog merged into it", async () => {
    await importStoreGames(env.DB, "steam", [{ external_id: "41", name: "Merged Later" }]);
    await importIgdbGames(env.DB, [
      {
        external_id: "4100",
        name: "Merged Later",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [{ provider: "steam", external_id: "41" }],
      },
    ]);
    const link = (await env.DB.prepare(
      "SELECT game_id, store_game_id FROM game_external_ids WHERE provider = 'steam' AND external_id = '41'",
    ).first<{ game_id: string; store_game_id: string }>())!;
    expect(link.store_game_id).not.toBe(link.game_id);
    const hour = Math.floor(t0 / HOUR_MS) * HOUR_MS;
    await env.DB.prepare(`INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score)
      VALUES (?1, 1, ?2, ?3, 41, 55), (?1, 2, 'steam:1', NULL, 1, 5)`)
      .bind(hour - DAY_MS, `game:${link.store_game_id}`, link.store_game_id)
      .run();
    await writeSnapshot(hour, [
      {
        rank: 1,
        subject: `game:${link.game_id}`,
        game_id: link.game_id,
        steam_appid: 41,
        score: 50,
      },
    ]);
    expect(await blendOfGame(env.DB, t0, link.game_id)).toMatchObject({
      rank_change_24h: 0,
      score_change_24h: -5,
    });
  });

  it("compares a game with several Steam apps against its best earlier entry", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "51", name: "Two Apps" },
      { external_id: "52", name: "Two Apps Beta" },
    ]);
    await importIgdbGames(env.DB, [
      {
        external_id: "5100",
        name: "Two Apps",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [
          { provider: "steam", external_id: "51" },
          { provider: "steam", external_id: "52" },
        ],
      },
    ]);
    const gameId = (await env.DB.prepare(
      "SELECT game_id FROM game_external_ids WHERE provider = 'igdb' AND external_id = '5100'",
    ).first<string>("game_id"))!;
    const hour = Math.floor(t0 / HOUR_MS) * HOUR_MS;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score)
        VALUES (?1, 1, 'steam:51', NULL, 51, 55), (?1, 2, 'steam:52', NULL, 52, 20), (?1, 3, 'steam:1', NULL, 1, 5)`).bind(
        hour - DAY_MS,
      ),
    ]);
    await writeSnapshot(hour, [
      { rank: 1, subject: `game:${gameId}`, game_id: gameId, steam_appid: 52, score: 40 },
    ]);
    expect(await blendOfGame(env.DB, t0, gameId)).toMatchObject({
      rank_change_24h: 0,
      score_change_24h: -15,
    });
  });

  it("compares with the best earlier rank across a game's own ID and its newly linked Steam app", async () => {
    await importStoreGames(env.DB, "steam", [{ external_id: "61", name: "Linked Later" }]);
    await importIgdbGames(env.DB, [
      {
        external_id: "6100",
        name: "Linked Later",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [{ provider: "steam", external_id: "61" }],
      },
    ]);
    const gameId = (await env.DB.prepare(
      "SELECT game_id FROM game_external_ids WHERE provider = 'igdb' AND external_id = '6100'",
    ).first<string>("game_id"))!;
    const hour = Math.floor(t0 / HOUR_MS) * HOUR_MS;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score)
        VALUES (?1, 1, 'steam:61', NULL, 61, 85), (?1, 2, ?2, ?3, NULL, 20), (?1, 3, 'steam:1', NULL, 1, 5)`).bind(
        hour - DAY_MS,
        `game:${gameId}`,
        gameId,
      ),
    ]);
    await writeSnapshot(hour, [
      { rank: 1, subject: `game:${gameId}`, game_id: gameId, steam_appid: 61, score: 70 },
    ]);
    const snaps = (await snapshots(env.DB, t0))!;
    expect(await blendOfGame(env.DB, t0, gameId)).toMatchObject({
      rank_change_24h: 0,
      score_change_24h: -15,
    });
    expect(await blendRising(env.DB, snaps, "24h", 10)).toEqual([]);
  });

  it("drops a delivery after its hour and runs a same-hour replay's finished steps only once", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (8, 3, ?, 0, 40)",
    )
      .bind(t0)
      .run();
    expect(await runHourly(env, deps(steam({}), t0 + 2 * 60_000), { hour: t0 - HOUR_MS })).toEqual({
      expired: 1,
    });
    for (const message of [{ hour: t0 + 60_000 }, { hour: String(t0) as unknown as number }, {}]) {
      expect(await runHourly(env, deps(steam({}), t0 + 2 * 60_000), message)).toEqual({
        expired: 1,
      });
    }
    expect(await env.DB.prepare("SELECT count(*) AS n FROM job_lease").first("n")).toBe(0);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM global_blend").first("n")).toBe(0);
    expect(await app(8)).toMatchObject({ tier: 3 });

    const urls: string[] = [];
    const twitch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.origin === "https://id.twitch.tv") return token.clone();
      if (url.origin === "https://api.twitch.tv") {
        urls.push(url.href);
        return json({ data: [] });
      }
      return json([]);
    }) as typeof fetch;
    await env.DB.prepare(
      "UPDATE catalog_refresh_lock SET owner = 'catalog', expires_at = ? WHERE id = 1",
    )
      .bind(t0 + DAY_MS)
      .run();
    await runHourly(
      igdbEnv(),
      { ...deps(steam({}), t0 + 5 * 60_000), igdbFetch: twitch },
      { hour: t0 },
    );
    expect(await app(8)).toMatchObject({ tier: 1 });
    expect(urls).toHaveLength(2);
    await env.DB.prepare("UPDATE global_app SET tier = 3 WHERE appid = 8").run();
    await runHourly(
      igdbEnv(),
      { ...deps(steam({}), t0 + 56 * 60_000), igdbFetch: twitch },
      { hour: t0 },
    );
    expect(await app(8)).toMatchObject({ tier: 3 });
    expect(urls).toHaveLength(2);
    await runHourly(
      igdbEnv(),
      { ...deps(steam({}), t0 + HOUR_MS + 7 * 60_000), igdbFetch: twitch },
      { hour: t0 + HOUR_MS },
    );
    expect(await app(8)).toMatchObject({ tier: 1 });
    expect(urls).toHaveLength(4);
    await env.DB.prepare(
      "UPDATE catalog_refresh_lock SET owner = NULL, expires_at = 0 WHERE id = 1",
    ).run();
  }, 20_000);

  it("never scans for tiers twice in an hour, nor over a newer hour's tiers", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (9, 3, ?, 0, 40)",
    )
      .bind(t0)
      .run();
    const retierLast = () =>
      env.DB.prepare("SELECT leased_until FROM job_lease WHERE name = 'global.retier-last'").first(
        "leased_until",
      );
    await env.DB.prepare(
      "INSERT INTO job_lease (name, leased_until) VALUES ('global.retier-last', ?)",
    )
      .bind(t0)
      .run();
    await runHourly(env, deps(steam({}), t0 + 10 * 60_000));
    expect(await app(9)).toMatchObject({ tier: 3 });
    await runHourly(env, deps(steam({}), t0 + HOUR_MS + 7 * 60_000));
    expect(await app(9)).toMatchObject({ tier: 1 });
    expect(await retierLast()).toBe(t0 + HOUR_MS);

    await env.DB.prepare("UPDATE global_app SET tier = 3 WHERE appid = 9").run();
    await env.DB.prepare("DELETE FROM job_lease WHERE name LIKE 'global.hourly-done:%'").run();
    await runHourly(env, deps(steam({}), t0 + 50 * 60_000));
    expect(await app(9)).toMatchObject({ tier: 3 });
    expect(await retierLast()).toBe(t0 + HOUR_MS);

    await env.DB.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) SELECT 100000 + i, 3, ?1, 0, i FROM n
    `)
      .bind(t0)
      .run();
    const gated = await retierStatement(env.DB, t0 + HOUR_MS + 8 * 60_000, t0 + HOUR_MS).run();
    expect(gated.meta.changes).toBe(0);
    expect(gated.meta.rows_read).toBeLessThan(20);
  });

  it("leaves the rest of the hour's upkeep to the next message once the hour ends", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (9, 3, ?, 0, 40)",
    )
      .bind(t0)
      .run();
    let late = false;
    const steamFetch = steam({});
    const crossing: typeof steamFetch = (...args) => {
      late = true;
      return steamFetch(...args);
    };
    await runHourlyMessage(
      env,
      { ...deps(crossing), now: () => (late ? t0 + HOUR_MS + 1_000 : t0 + 59 * 60_000) },
      { kind: "global.hourly", hour: t0 },
    );
    expect(await app(9)).toMatchObject({ tier: 3 });
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM job_lease WHERE name IN ('global.retier-last', ?, ?)",
      )
        .bind(`global.ranks-done:${utcDay(t0)}`, `global.prune-done:${utcDay(t0)}`)
        .first("n"),
    ).toBe(0);
  });

  it("keeps the day's rank snapshot open when its write fails, even past an older Worker's lease", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (9, 1, ?, 0, 40)",
    )
      .bind(t0)
      .run();
    await env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?, ?)")
      .bind(`global.ranks:${utcDay(t0)}`, t0 - 20 * 60_000 + 2 * DAY_MS)
      .run();
    let fail = true;
    // A statement after the rank insert fails inside D1, so the whole batch rolls back.
    const db = watchedDb((statements, sqls) => {
      if (!fail || !sqls.some((sql) => sql.includes("INTO global_rank_day"))) return statements;
      fail = false;
      return [...statements, env.DB.prepare("SELECT * FROM no_such_table")];
    });
    await expect(runHourly({ ...env, DB: db }, deps(steam({}), t0 + 10 * 60_000))).rejects.toThrow(
      "ranks:",
    );
    const claim = `global.ranks-done:${utcDay(t0)}`;
    expect(await env.DB.prepare("SELECT count(*) AS n FROM global_rank_day").first("n")).toBe(0);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM job_lease WHERE name = ?")
        .bind(claim)
        .first("n"),
    ).toBe(0);
    await runHourly({ ...env, DB: db }, deps(steam({}), t0 + 20 * 60_000));
    expect(
      await env.DB.prepare("SELECT rank FROM global_rank_day WHERE day = ? AND appid = 9")
        .bind(utcDay(t0))
        .first("rank"),
    ).toBe(1);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM job_lease WHERE name = ?")
        .bind(claim)
        .first("n"),
    ).toBe(1);
  });

  it("leaves the day to an older Worker that took its lease within 15 minutes", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (10, 1, ?, 0, 900)",
      ).bind(t0),
      env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?, ?)").bind(
        `global.ranks:${utcDay(t0)}`,
        t0 + 5 * 60_000 + 2 * DAY_MS,
      ),
    ]);
    await runHourly(env, deps(steam({}), t0 + 10 * 60_000));
    expect(await env.DB.prepare("SELECT count(*) AS n FROM global_rank_day").first("n")).toBe(0);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM job_lease WHERE name = ?")
        .bind(`global.ranks-done:${utcDay(t0)}`)
        .first("n"),
    ).toBe(0);
    await runHourly(env, deps(steam({}), t0 + HOUR_MS + 10 * 60_000));
    expect(
      await env.DB.prepare("SELECT appid, rank FROM global_rank_day WHERE day = ?")
        .bind(utcDay(t0))
        .all()
        .then((result) => result.results),
    ).toEqual([{ appid: 10, rank: 1 }]);
  });

  it("never adds to a day's rank snapshot an older Worker already wrote", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (9, 1, ?1, 0, 40), (10, 1, ?1, 0, 900)",
      ).bind(t0),
      env.DB.prepare("INSERT INTO global_rank_day (day, appid, rank) VALUES (?, 9, 1)").bind(
        utcDay(t0),
      ),
      env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?, ?)").bind(
        `global.ranks:${utcDay(t0)}`,
        t0 + 2 * DAY_MS,
      ),
    ]);
    await runHourly(env, deps(steam({}), t0 + 10 * 60_000));
    expect(
      await env.DB.prepare("SELECT appid, rank FROM global_rank_day WHERE day = ?")
        .bind(utcDay(t0))
        .all()
        .then((result) => result.results),
    ).toEqual([{ appid: 9, rank: 1 }]);
  });

  it("skips a pruned day without touching retained history", async () => {
    await env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?, ?)")
      .bind(`global.prune-done:${utcDay(t0)}`, t0 + 2 * DAY_MS)
      .run();
    const executed: string[] = [];
    const db = watchedDb((statements, sqls) => {
      executed.push(...sqls);
      return statements;
    });
    await runHourly({ ...env, DB: db }, deps(steam({}), t0 + 10 * 60_000));
    expect(executed.some((sql) => sql.includes("DELETE FROM global_app_day"))).toBe(false);
  });

  it("never lets an older Twitch read replace a newer one, even an empty one", async () => {
    await env.DB.prepare(
      "INSERT INTO job_lease (name, leased_until) VALUES ('global.twitch-last-read', ?)",
    )
      .bind(t0 + 20 * 60_000)
      .run();
    const twitch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.host === "id.twitch.tv") return token.clone();
      if (url.host !== "api.twitch.tv") return json([]);
      if (url.pathname === "/helix/games/top")
        return json({
          data: [
            { id: "1", igdb_id: "77" },
            { id: "2", igdb_id: "" },
          ],
        });
      return json({ data: [{ id: "5", game_id: "1", viewer_count: 3 }], pagination: {} });
    }) as typeof fetch;
    await runHourly(igdbEnv(), { ...deps(steam({}), t0 + 5 * 60_000), igdbFetch: twitch });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM global_twitch").first("n")).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT leased_until FROM job_lease WHERE name = 'global.twitch-last-read'",
      ).first("leased_until"),
    ).toBe(t0 + 20 * 60_000);
  }, 20_000);

  it("skips the hour's Twitch read and snapshot once the hour has ended, without failing", async () => {
    await env.DB.prepare(
      "INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES (41, 1, ?, 0, 500)",
    )
      .bind(t0)
      .run();
    const helix: string[] = [];
    let late = false;
    const twitch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.origin === "https://id.twitch.tv") {
        late = true;
        return token.clone();
      }
      if (url.origin !== "https://api.twitch.tv") return json([]);
      helix.push(url.href);
      return json({ data: [] });
    }) as typeof fetch;
    const steamFetch = steam({});
    const crossing: typeof steamFetch = (...args) => {
      late = true;
      return steamFetch(...args);
    };
    const clock = {
      ...deps(crossing),
      now: () => (late ? t0 + HOUR_MS + 1_000 : t0 + 59 * 60_000),
      igdbFetch: twitch,
    };
    await runHourlyMessage(igdbEnv(), clock, { kind: "global.hourly", hour: t0 });
    expect(helix).toEqual([]);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM global_blend").first("n")).toBe(0);

    const ticks = [t0 + 59 * 60_000, t0 + HOUR_MS + 1_000];
    await snapshotBlend(env.DB, () => ticks.shift() ?? t0 + HOUR_MS + 1_000, t0, {});
    expect(await env.DB.prepare("SELECT count(*) AS n FROM global_blend").first("n")).toBe(0);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM job_lease WHERE name = ?")
        .bind(`global.blend:${t0}`)
        .first("n"),
    ).toBe(0);
    await snapshotBlend(env.DB, () => t0 + 59 * 60_000, t0, {});
    expect(
      await env.DB.prepare("SELECT steam_appid FROM global_blend WHERE at = ?")
        .bind(t0)
        .first("steam_appid"),
    ).toBe(41);
  }, 20_000);

  it("writes one blended snapshot an hour from Steam and IGDB ranks and prunes after 8 days", async () => {
    await importStoreGames(env.DB, "steam", [{ external_id: "31", name: "Blend Steam" }]);
    await importIgdbGames(env.DB, [
      {
        external_id: "3100",
        name: "Blend Steam",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [{ provider: "steam", external_id: "31" }],
      },
      {
        external_id: "3200",
        name: "Console Only",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [],
      },
    ]);
    const ids = await env.DB.prepare(
      "SELECT provider, external_id, game_id FROM game_external_ids WHERE external_id IN ('31', '3100', '3200')",
    )
      .all<{ provider: string; external_id: string; game_id: string }>()
      .then((result) => result.results);
    const gameOf = (external: string) => ids.find((row) => row.external_id === external)!.game_id;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO global_app (appid, tier, sampled_at, due_at, peak_24h) VALUES
        (31, 1, ?1, 0, 500), (32, 1, ?1, 0, 900), (33, 1, ?2, 0, 99999)`).bind(t0, t0 - 2 * DAY_MS),
      env.DB.prepare(`INSERT INTO global_igdb_popularity VALUES (3100, 3, 1, 1, ?1), (3200, 2, 1, 2, ?1), (3300, 1, 1, 1, ?1),
        (3200, 1, 1, 1, ?2)`).bind(t0, t0 - 4 * DAY_MS),
      env.DB.prepare(
        "INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score) VALUES (?, 1, 'steam:1', NULL, 1, 50)",
      ).bind(t0 - 9 * DAY_MS),
      env.DB.prepare(`INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score) VALUES
        (?1, 1, 'steam:32', NULL, 32, 90), (?1, 2, 'steam:31', NULL, 31, 5)`).bind(t0 - DAY_MS),
    ]);
    await runHourly(env, deps(steam({})));
    const snapshot = () =>
      env.DB.prepare(
        "SELECT at, rank, subject, game_id, steam_appid, score FROM global_blend WHERE at = ? ORDER BY rank",
      )
        .bind(t0)
        .all()
        .then((result) => result.results);
    const rows = await snapshot();
    expect(rows.map((row) => row.subject)).toEqual([
      `game:${gameOf("31")}`,
      "steam:32",
      `game:${gameOf("3200")}`,
    ]);
    expect(rows[0]).toMatchObject({ game_id: gameOf("3100"), steam_appid: 31 });
    expect(rows[0].score).toBeCloseTo(0.55 * sourceScore(2, 2000) + 0.15 * 100, 3);
    expect(rows[2].score).toBeCloseTo(0.15 * sourceScore(2, 500), 3);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM global_blend WHERE at < ?")
        .bind(t0 - 8 * DAY_MS)
        .first("n"),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT rank_24h, score_24h, rank_7d, score_7d FROM global_blend WHERE at = ? ORDER BY rank",
      )
        .bind(t0)
        .all()
        .then((result) => result.results),
    ).toEqual([
      { rank_24h: 2, score_24h: 5, rank_7d: null, score_7d: null },
      { rank_24h: 1, score_24h: 90, rank_7d: null, score_7d: null },
      { rank_24h: null, score_24h: 5, rank_7d: null, score_7d: null },
    ]);
    expect(await snapshots(env.DB, t0)).toEqual({ at: t0, at_24h: t0 - DAY_MS, at_7d: null });

    await env.DB.prepare("UPDATE global_app SET sampled_at = ? WHERE appid = 31")
      .bind(t0 - 2 * DAY_MS)
      .run();
    await runHourly(env, deps(steam({}), t0 + 30 * 60_000));
    expect(await snapshot()).toEqual(rows);
    await env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?, ?)")
      .bind(`global.blend:${t0 + HOUR_MS}`, t0 + HOUR_MS + 5 * 60_000)
      .run();
    await expect(runHourly(env, deps(steam({}), t0 + HOUR_MS + 60_000))).rejects.toThrow(
      "blend: blend_in_progress",
    );
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM global_blend WHERE at = ?")
        .bind(t0 + HOUR_MS)
        .first("n"),
    ).toBe(0);
    await runHourly(env, deps(steam({}), t0 + HOUR_MS + 6 * 60_000));
    expect(
      await env.DB.prepare("SELECT subject FROM global_blend WHERE at = ? ORDER BY rank")
        .bind(t0 + HOUR_MS)
        .all()
        .then((result) => result.results.map((row) => row.subject)),
    ).toEqual(["steam:32", `game:${gameOf("31")}`, `game:${gameOf("3200")}`]);
  });
});
