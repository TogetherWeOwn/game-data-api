import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { slotMessages } from "../src/global/sampler";
import worker from "../src/index";
import { call, createAccount, migrate } from "./helpers";

const first = "2026-12-03T09:30:00.000Z";
const second = "2026-12-03T10:07:00.000Z";
const recovery = "2026-12-03T10:30:00.000Z";
const zeroApp = 101;
const noStatsApp = 102;

async function sample(at, counts, key) {
  vi.setSystemTime(at);
  const steam = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const count = counts[new URL(url).searchParams.get("appid")];
    if (count === null) return Response.json({ response: { result: 42 } }, { status: 404 });
    return Response.json({ response: { result: 1, player_count: count } });
  });
  const [current] = slotMessages(Date.now());
  const pending = [current];
  const target = {
    ...env,
    REFRESH_QUEUE: { sendBatch: async (batch) => pending.push(...batch) },
  };
  for (const { body } of pending) {
    const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ queue: "refresh", messages: [message] }, target);
    expect(message.ack).toHaveBeenCalledOnce();
  }
  const requested = steam.mock.calls.map(([url]) => Number(new URL(url).searchParams.get("appid")));
  expect(requested.sort()).toEqual([zeroApp, noStatsApp]);
  steam.mockRestore();

  const response = await call("/v1/ranks", { key });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(data.map((row) => row.steam_appid).sort()).toEqual([zeroApp, noStatsApp]);
  return Object.fromEntries(data.map(({ steam_appid, steam_trend }) => [steam_appid, steam_trend]));
}

let afterSecond;
let afterRecovery;

beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "starter" });
  await env.DB.prepare("INSERT INTO global_app (appid, tier) VALUES (?, 1), (?, 1)")
    .bind(zeroApp, noStatsApp)
    .run();

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const initial = await sample(first, { [zeroApp]: 7, [noStatsApp]: 7 }, key);
    for (const app of [zeroApp, noStatsApp]) {
      expect(initial[app]).toMatchObject({ sampled_at: first, sample_count_24h: 1 });
    }
    afterSecond = await sample(second, { [zeroApp]: 0, [noStatsApp]: null }, key);
    afterRecovery = await sample(recovery, { [zeroApp]: 9, [noStatsApp]: 9 }, key);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("counts a reported zero as a successful Steam observation", () => {
  expect([afterSecond[zeroApp], afterRecovery[zeroApp]]).toMatchObject([
    { sampled_at: second, sample_count_24h: 2 },
    { sampled_at: recovery, sample_count_24h: 3 },
  ]);
});

it("bug 5600d606: a Steam no-stats response leaves the last sample and count unchanged", () => {
  expect([afterSecond[noStatsApp], afterRecovery[noStatsApp]]).toMatchObject([
    { sampled_at: first, sample_count_24h: 1 },
    { sampled_at: recovery, sample_count_24h: 2 },
  ]);
});
