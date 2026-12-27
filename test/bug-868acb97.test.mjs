import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import worker from "../src/index";
import { HOUR_MS } from "../src/prices/engine";
import { migrate } from "./helpers";

const now = Date.parse("2026-12-02T12:07:00Z");
const reply = JSON.stringify({ result: "unchanged", changes: 0, rejected: 0, next: [] });
const key = (n) =>
  `ingest/replies/humble/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.json`;
const present = async (n) => (await env.DATA.head(key(n))) !== null;

// Local R2 returns at most 100 keys with metadata. The job requests up to 1,000.
const expired = [100, 102, 1003];
const live = 99;
const livePresent = [];
const expiredRemaining = [];

beforeAll(async () => {
  await migrate();
  await Promise.all(
    Array.from({ length: 1003 }, (_, index) => {
      const n = index + 1;
      const expires = expired.includes(n) ? now - HOUR_MS / 2 : now + HOUR_MS / 2;
      return env.DATA.put(key(n), reply, { customMetadata: { expires: String(expires) } });
    }),
  );
  for (const n of expired) expect(await present(n)).toBe(true);

  const bindings = { ...env, REFRESH_QUEUE: { async send() {}, async sendBatch() {} } };
  for (const scheduledTime of [now, now + HOUR_MS]) {
    await worker.scheduled({ cron: "7 * * * *", scheduledTime, noRetry() {} }, bindings);
    livePresent.push(await present(live));
    const remaining = [];
    for (const n of expired) if (await present(n)) remaining.push(n);
    expiredRemaining.push(remaining);
  }
});

it("removes the expired reply at key 100 and keeps its live neighbor until it expires", () => {
  expect(expiredRemaining[0]).not.toContain(100);
  expect(livePresent).toEqual([true, false]);
});

it("bug 868acb97: hourly cleanup removes expired ingest replies beyond the first R2 page", () => {
  expect(expiredRemaining).toEqual([[], []]);
});
