import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { HOUR_MS, manifestKey } from "../src/prices/engine";
import {
  isSteamOpeningRefresh,
  OPENING_BUCKETS,
  OPENING_FIRST_BUCKET,
  OPENING_HOT_SHARDS,
  openingHotBucket,
  openingWarmBucket,
  openingWarmSlot,
  STEAM_OPENING_APP_IDS,
  STEAM_OPENING_BUCKET,
  STEAM_OPENING_MARKETS,
  STEAM_OPENING_SLOT,
  steamCheckKeys,
} from "../src/prices/heat";
import { dueSteamOpeningMessages, OPENING_WINDOW_MS } from "../src/prices/opening";
import { readCurrentPrices } from "../src/prices/read";
import { refreshBucket } from "../src/prices/refresh";
import { runScheduler } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import type { PriceRefreshMessage } from "../src/prices/types";
import { migrate } from "./helpers";
import { storefront } from "./steam-storefront";

beforeAll(migrate);

const START = Date.parse("2026-12-17T18:00:00Z");
const tick = (slot: number) => START + slot * HOUR_MS + 7 * 60_000;
const APPS = Array.from({ length: 600 }, (_, index) => String(20_000 + index));
const HOT = APPS.slice(0, 500);
const WARM = APPS.slice(500);
const REGIONS = ["us", "gb"];
const DAY = 24 * HOUR_MS;

beforeEach(async () => {
  await env.DB.batch([
    ...[
      "price_check",
      "price_current",
      "game_price_snapshot",
      "job_lease",
      "store_health",
      "global_app",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare(
      "UPDATE price_sale_event SET starts_at = ?1, cancelled_at = NULL WHERE id = 'steam-winter-2026'",
    ).bind(START),
  ]);
});

const plan = (slot: number, at = tick(slot)) => dueSteamOpeningMessages(env.DB, APPS, REGIONS, at);

async function run(
  messages: PriceRefreshMessage[],
  at: number,
  fail: (message: PriceRefreshMessage) => Response | null = () => null,
) {
  const results: string[] = [];
  for (const message of messages) {
    const failure = fail(message);
    results.push(
      (
        await refreshBucket(
          env,
          steamAdapter,
          message,
          async (url) => failure ?? storefront(url, () => true),
          () => at,
        )
      ).result,
    );
  }
  return results;
}

const ids = (messages: PriceRefreshMessage[]) =>
  new Set(messages.flatMap((message) => message.productIds));

it("keeps the opening buckets after the daily, HOT/WARM and example ranges, stable per app", () => {
  expect(OPENING_FIRST_BUCKET).toBe(128 + 48 + 1);
  for (const id of APPS) {
    const keys = steamCheckKeys(id);
    expect(keys).toContain(`bucket:${openingHotBucket(id)}`);
    expect(keys).toContain(`bucket:${openingWarmBucket(id)}`);
    expect(openingHotBucket(id)).toBeLessThan(OPENING_FIRST_BUCKET + OPENING_HOT_SHARDS);
    expect(openingWarmBucket(id)).toBeGreaterThanOrEqual(OPENING_FIRST_BUCKET + OPENING_HOT_SHARDS);
    expect(openingWarmBucket(id)).toBeLessThan(OPENING_FIRST_BUCKET + OPENING_BUCKETS);
  }
});

it("reads HOT apps in the first slot and each WARM app in its slot, then shows the opening price", async () => {
  expect((await plan(0, START - HOUR_MS)).slot).toBeNull();
  const first = await plan(0);
  expect(first).toMatchObject({ slot: 0, hotChecks: 1_000, warmChecks: 0, deferred: 0 });
  expect(ids(first.messages)).toEqual(new Set(HOT));
  expect(
    first.messages.every((message) => message.productIds.length <= steamAdapter.maxBatch),
  ).toBe(true);
  await run(first.messages, tick(0));

  const warmSeen = new Set<string>();
  for (let slot = 1; slot <= 5; slot += 1) {
    const due = await plan(slot);
    expect(due.hotChecks).toBe(0);
    for (const id of ids(due.messages)) {
      expect(WARM).toContain(id);
      expect(openingWarmSlot(id)).toBe(slot - 1);
      warmSeen.add(id);
    }
    await run(due.messages, tick(slot));
  }
  expect(warmSeen).toEqual(new Set(WARM));
  expect((await plan(6)).messages).toEqual([]);

  const read = await readCurrentPrices(env, steamAdapter, [HOT[0], WARM[0]], REGIONS, tick(6));
  for (const prices of read.values()) {
    for (const price of prices) {
      expect(price.price).toMatchObject({ finalMinor: 1000, discountPercent: 50 });
      expect(Date.parse(price.checkedAt ?? "")).toBeGreaterThanOrEqual(START);
    }
  }
});

it("queues a repeated cron delivery of the same tick once", async () => {
  expect((await plan(0)).messages.length).toBe(16);
  expect(await plan(0)).toMatchObject({ slot: 0, messages: [] });
});

it("plans nothing for a cancelled event or after the opening window", async () => {
  await env.DB.prepare(
    "UPDATE price_sale_event SET cancelled_at = ?1 WHERE id = 'steam-winter-2026'",
  )
    .bind(START)
    .run();
  expect(await plan(0)).toMatchObject({ slot: null, messages: [] });
  await env.DB.prepare(
    "UPDATE price_sale_event SET cancelled_at = NULL WHERE id = 'steam-winter-2026'",
  ).run();
  expect(await plan(0, START + OPENING_WINDOW_MS)).toMatchObject({ slot: null, messages: [] });
});

it("starts over when the event moves, so reads before the new start do not count", async () => {
  await run((await plan(0)).messages, tick(0));
  expect((await plan(1)).hotChecks).toBe(0);
  const moved = START + 3 * HOUR_MS;
  await env.DB.prepare("UPDATE price_sale_event SET starts_at = ?1 WHERE id = 'steam-winter-2026'")
    .bind(moved)
    .run();
  expect((await plan(2)).slot).toBeNull();
  const again = await dueSteamOpeningMessages(env.DB, APPS, REGIONS, moved + 7 * 60_000);
  expect(again).toMatchObject({ slot: 0, hotChecks: 1_000 });
});

it("queues buckets again after back-off or failed reads, without duplicate history", async () => {
  const first = await plan(0);
  const blockedIndex = first.messages.findIndex(
    (message) => message.region === "gb" && message.bucket === OPENING_FIRST_BUCKET + 1,
  );
  expect(blockedIndex).toBeGreaterThanOrEqual(0);
  const results = await run(first.messages, tick(0), (message) =>
    message === first.messages[blockedIndex] ? new Response("", { status: 429 }) : null,
  );
  expect(results).toContain("skipped_backoff");
  expect(results).toEqual([
    ...first.messages.slice(0, blockedIndex).map(() => "written"),
    "blocked",
    ...first.messages.slice(blockedIndex + 1).map(() => "skipped_backoff"),
  ]);
  const skipped = first.messages.slice(blockedIndex);

  const retry = await plan(1);
  expect(retry.messages.map((message) => `${message.region}|${message.bucket}`)).toEqual(
    expect.arrayContaining(skipped.map((message) => `${message.region}|${message.bucket}`)),
  );
  expect(retry.hotChecks).toBe(
    skipped.reduce((sum, message) => sum + message.productIds.length, 0),
  );
  await env.DB.prepare("DELETE FROM store_health").run();
  await run(retry.messages, tick(1));
  await run(first.messages.slice(0, 2), tick(1) + 60_000);
  const history = await env.DB.prepare(
    "SELECT COUNT(*) AS rows, COUNT(DISTINCT product_id || region) AS pairs FROM game_price_snapshot WHERE store = 'steam'",
  ).first<{ rows: number; pairs: number }>();
  expect(history!.rows).toBe(history!.pairs);
  expect(history!.pairs).toBeGreaterThanOrEqual(1_000);
  expect((await plan(2)).hotChecks).toBe(0);
});

it("limits catch-up after missed ticks to one regular WARM slot per tick, HOT first", async () => {
  const late = await plan(5);
  expect(late.messages).toHaveLength(12 * REGIONS.length);
  for (const region of REGIONS)
    expect(late.messages.filter((message) => message.region === region)).toHaveLength(12);
  expect(late.hotChecks).toBe(1_000);
  expect(late.deferred).toBeGreaterThan(0);
  expect(
    late.messages
      .slice(0, 16)
      .every((message) => message.bucket < OPENING_FIRST_BUCKET + OPENING_HOT_SHARDS),
  ).toBe(true);
});

it("adds the opening reads to the hourly Steam schedule in every region", async () => {
  await env.DATA.put(
    manifestKey("steam"),
    JSON.stringify({
      store: "steam",
      generatedAt: tick(0),
      firstGeneratedAt: tick(0) - 2 * DAY,
      productIds: APPS,
      sources: [],
    }),
  );
  await env.DB.prepare(`INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
    VALUES ('steam', ?1, ?1, 6, 6, ?1) ON CONFLICT (store) DO UPDATE SET enabled_at = excluded.enabled_at`)
    .bind(tick(0))
    .run();
  const sendBatch = vi
    .fn<(batch: { body: PriceRefreshMessage }[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  await runScheduler({ ...env, REFRESH_QUEUE: { sendBatch } as unknown as Queue }, tick(0));
  const opening = sendBatch.mock.calls
    .flatMap(([batch]) => batch.map(({ body }) => body))
    .filter((body) => body.kind === "price.refresh" && body.bucket >= OPENING_FIRST_BUCKET);
  expect(new Set(opening.map((body) => body.region))).toEqual(
    new Set(steamAdapter.regions.map((region) => region.code)),
  );
  expect(ids(opening)).toEqual(new Set(HOT));
});

it("runs alongside the four example opening checks without duplicate history", async () => {
  const tracked = [...STEAM_OPENING_APP_IDS, ...APPS.slice(STEAM_OPENING_APP_IDS.length)];
  expect(STEAM_OPENING_SLOT).toBe(tick(0));
  const examples = STEAM_OPENING_MARKETS.map((region): PriceRefreshMessage => ({
    kind: "price.refresh",
    store: "steam",
    region,
    bucket: STEAM_OPENING_BUCKET,
    productIds: [...STEAM_OPENING_APP_IDS],
    scheduledAt: STEAM_OPENING_SLOT,
  }));
  expect(examples.every(isSteamOpeningRefresh)).toBe(true);
  expect(await run(examples, tick(0))).toEqual(["written", "written"]);
  const cohort = await dueSteamOpeningMessages(env.DB, tracked, REGIONS, tick(0));
  expect(ids(cohort.messages)).toEqual(expect.objectContaining({ size: 500 }));
  for (const id of STEAM_OPENING_APP_IDS) {
    expect(ids(cohort.messages).has(id)).toBe(true);
    expect(steamCheckKeys(id)).toEqual(
      expect.arrayContaining([`bucket:${STEAM_OPENING_BUCKET}`, `bucket:${openingHotBucket(id)}`]),
    );
  }
  await run(cohort.messages, tick(0) + 60_000);
  const history = await env.DB.prepare(
    `SELECT COUNT(*) AS rows, COUNT(DISTINCT product_id || region) AS pairs FROM game_price_snapshot
     WHERE store = 'steam' AND product_id IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify(STEAM_OPENING_APP_IDS))
    .first<{ rows: number; pairs: number }>();
  expect(history).toEqual({ rows: 4, pairs: 4 });
});
