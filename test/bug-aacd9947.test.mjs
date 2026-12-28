import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { migrate } from "./helpers";

const popularityTypes = [];

async function upstream(input, init) {
  const url = new URL(input);
  if (url.hostname === "api.steampowered.com") {
    const date = Date.now() / 1000;
    return Response.json({
      response: { rollup_date: date, start_date: date, ranks: [{ rank: 1, appid: 42 }] },
    });
  }
  if (url.hostname === "id.twitch.tv") {
    return Response.json({ access_token: "fixture", expires_in: 3600, token_type: "bearer" });
  }
  // Simulate network time so the client's one-second pacing never needs a real timer.
  vi.setSystemTime(Date.now() + 1500);
  if (url.hostname === "api.twitch.tv") return Response.json({ data: [] });
  if (url.pathname === "/v4/popularity_primitives") {
    const type = Number(/popularity_type = (\d+)/.exec(init.body)[1]);
    popularityTypes.push(type);
    return Response.json([{ game_id: 77, popularity_type: type, value: 1234 }]);
  }
  throw new Error(`Unexpected request to ${url.pathname}`);
}

async function runAt(hour) {
  const scheduledTime = Date.UTC(2026, 11, 3, hour, 7);
  vi.setSystemTime(scheduledTime);
  const sent = [];
  const bindings = {
    ...env,
    IGDB_CLIENT_ID: "client",
    IGDB_CLIENT_SECRET: "secret",
    REFRESH_QUEUE: {
      send: async (body) => sent.push(body),
      sendBatch: async (batch) => sent.push(...batch.map(({ body }) => body)),
    },
  };
  await worker.scheduled({ cron: "7 * * * *", scheduledTime, noRetry() {} }, bindings);
  const body = sent.find((job) => job.kind === "global.hourly");
  expect(body).toBeDefined();
  const message = { id: String(hour), body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await worker.queue({ queue: "test-refresh", messages: [message] }, bindings);
  expect(message.ack).toHaveBeenCalledOnce();
  return popularityTypes.length;
}

let readsBy19;
let readsBy20;

beforeAll(async () => {
  await migrate();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(globalThis, "fetch").mockImplementation(upstream);
  await runAt(0);
  expect([...popularityTypes].sort()).toEqual([1, 2, 3, 4]);
  readsBy19 = await runAt(19);
  readsBy20 = await runAt(20);
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("keeps the 00:07 UTC popularity refresh through the 19:07 job", () => {
  expect(readsBy19).toBe(4);
});

it("bug aacd9947: the 20:07 job skips IGDB popularity after a successful 00:07 UTC refresh", () => {
  expect(readsBy20).toBe(4);
});
