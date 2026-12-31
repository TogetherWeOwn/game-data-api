import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { importStoreGames } from "../src/catalog/repository";
import worker from "../src/index";
import { call, createAccount, migrate } from "./helpers";

const zeroApp = 900001;
const noStatsApp = 900002;
const firstTime = "2026-12-03T10:07:00.000Z";
const secondTime = "2026-12-03T10:30:00.000Z";
const recoveryTime = "2026-12-03T11:07:00.000Z";
let key;
let second;
let recovery;

async function get(path) {
  const response = await call(path, { key });
  expect(response.status, path).toBe(200);
  return (await response.json()).data;
}

async function runSlot(time, counts) {
  vi.setSystemTime(time);
  const requested = [];
  const steam = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const appid = Number(new URL(url).searchParams.get("appid"));
    requested.push(appid);
    if (counts[appid] === null) return Response.json({ response: { result: 42 } }, { status: 404 });
    return Response.json({ response: { result: 1, player_count: counts[appid] } });
  });

  const pending = [];
  const bindings = {
    ...env,
    REFRESH_QUEUE: { sendBatch: async (batch) => pending.push(...batch) },
  };
  const halfHour = 30 * 60_000;
  const slot = Math.floor(Date.now() / halfHour) * halfHour;
  pending.push({ body: { kind: "global.slot", slot } });
  while (pending.length) {
    const { body } = pending.shift();
    const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ queue: "game-data-api-local-refresh", messages: [message] }, bindings);
    expect(message.ack).toHaveBeenCalledOnce();
  }
  steam.mockRestore();
  expect(requested.sort()).toEqual([zeroApp, noStatsApp]);

  const ranks = {};
  for (const entry of await get("/v1/ranks?view=display")) {
    const game = await get(`/v1/games/${entry.game_id}/rank?view=display`);
    const { steam_appid, steam_trend, display } = entry;
    expect(game.ranking).toMatchObject({ steam_appid, steam_trend, display });
    expect(display.players.sampled_at).toBe(steam_trend.sampled_at);
    ranks[steam_appid] = {
      now: display.players.now,
      sampled_at: steam_trend.sampled_at,
      sample_count_24h: steam_trend.sample_count_24h,
    };
  }
  expect(Object.keys(ranks)).toEqual([String(zeroApp), String(noStatsApp)]);
  return ranks;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(firstTime);
  await migrate();
  ({ key } = await createAccount({ plan: "internal" }));
  await importStoreGames(env.DB, "steam", [
    { external_id: String(zeroApp), name: "Reported Zero" },
    { external_id: String(noStatsApp), name: "Missing Stats" },
  ]);
  await env.DB.prepare("INSERT INTO global_app (appid, tier) VALUES (?, 1), (?, 1)")
    .bind(zeroApp, noStatsApp)
    .run();

  const first = await runSlot(firstTime, { [zeroApp]: 7, [noStatsApp]: 7 });
  for (const appid of [zeroApp, noStatsApp]) {
    expect(first[appid]).toEqual({ now: 7, sampled_at: firstTime, sample_count_24h: 1 });
  }
  second = await runSlot(secondTime, { [zeroApp]: 0, [noStatsApp]: null });
  recovery = await runSlot(recoveryTime, { [zeroApp]: 8, [noStatsApp]: 8 });
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("counts a reported zero as a successful Steam observation", () => {
  expect(second[zeroApp]).toEqual({ now: 0, sampled_at: secondTime, sample_count_24h: 2 });
  expect(recovery[zeroApp]).toEqual({ now: 8, sampled_at: recoveryTime, sample_count_24h: 3 });
});

it("bug 6bf54156: ranks keep the last player count and skip the observation when Steam has no stats", () => {
  expect([second[noStatsApp], recovery[noStatsApp]]).toEqual([
    { now: 7, sampled_at: firstTime, sample_count_24h: 1 },
    { now: 8, sampled_at: recoveryTime, sample_count_24h: 2 },
  ]);
});
