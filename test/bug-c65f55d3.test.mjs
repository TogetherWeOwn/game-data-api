import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { GLOBAL_SAMPLE, sampleChunk } from "../src/global/sampler";
import { DAY_MS } from "../src/prices/engine";
import { call, createAccount, migrate } from "./helpers";

const now = Date.parse("2026-12-08T12:00:00Z");
// With a prior peak of 2499 and the trend's +1 adjustment, 250 players is 10%.
const peaks = { 1: 2749, 2: 2249, 3: 2748, 4: 2250 };
const appids = Object.keys(peaks).map(Number);
const trends = {};

beforeAll(async () => {
  await migrate();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const { key } = await createAccount({ plan: "starter" });

  for (const daysAgo of [3, 2, 1, 0]) {
    const slot = now - daysAgo * DAY_MS;
    await sampleChunk(
      env,
      { kind: GLOBAL_SAMPLE, slot, chunk: 0, appids, discover: daysAgo === 3 },
      {
        now: () => slot,
        steamFetch: async (url) => {
          const appid = new URL(url).searchParams.get("appid");
          const players = daysAgo === 0 ? peaks[appid] : 2499;
          return Response.json({ response: { result: 1, player_count: players } });
        },
      },
    );
  }

  const response = await call("/v1/ranks", { key });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(data.map((row) => row.steam_appid).sort()).toEqual(appids);
  for (const { steam_appid, trend, steam_trend } of data) {
    expect(steam_trend.observed_days_7d).toBe(3);
    trends[steam_appid] = { label: trend.label, direction: steam_trend.direction };
  }
});

afterAll(() => vi.useRealTimers());

it("reports rising and falling at exactly 10% above and below the prior average", () => {
  expect(trends).toMatchObject({
    1: { label: "rising", direction: "rising" },
    2: { label: "falling", direction: "falling" },
  });
});

it("bug c65f55d3: a 9.96% rise or drop should still be steady in the ranks API", () => {
  expect(trends).toMatchObject({
    3: { label: "steady", direction: "steady" },
    4: { label: "steady", direction: "steady" },
  });
});
