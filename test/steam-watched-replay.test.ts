import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { HOUR_MS } from "../src/prices/engine";
import { dueSteamHeatMessages, HOT_PRODUCTS, WATCHED_PER_HOUR } from "../src/prices/heat";
import { refreshBucket, type DayCounters } from "../src/prices/refresh";
import { dueBucketMessages } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import type { PriceRefreshMessage } from "../src/prices/types";
import { createAccount, migrate } from "./helpers";
import { storefront } from "./steam-storefront";
import { seedWatched } from "./steam-watched";

beforeAll(migrate);

const FIRST_TICK = Date.parse("2026-12-17T12:07:00Z");
const TICKS = 24;
const APPS = Array.from({ length: 10_000 }, (_, index) => String(10_000 + index * 7));
const REGIONS = steamAdapter.regions.map((region) => region.code);
const CALL_MS = 2_000;
const MESSAGE_MS = 500;
const CONSUMERS = 2;
const CONSUMER_BATCH_MESSAGES = 2 * 40;

async function reset(watched: number, keyId: string) {
  await env.DB.batch([
    ...[
      "price_check",
      "price_current",
      "game_price_snapshot",
      "price_history_minimum",
      "price_refresh_day",
      "job_lease",
      "global_app",
      "price_alerts",
      "game_external_ids",
      "games",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 5999)
      INSERT INTO global_app (appid, sampled_at, peak_24h) SELECT 10000 + i * 7, ?1, 100000 - i FROM n`).bind(
      FIRST_TICK,
    ),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 9999),
      r(region, currency) AS (VALUES ('us','USD'),('gb','GBP'),('de','EUR'),('jp','JPY'),('br','BRL'),('ca','CAD'))
      INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
        discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
        low_currency, low_minor, low_since)
      SELECT 'steam', CAST(10000 + i * 7 AS TEXT), region, 'priced', currency, 2000, 2000, 0,
        'priced|' || currency || '|2000|2000|0|', ?1, 'store_api', 'direct', 1, 'fixture', ?1, currency, 2000, ?1
      FROM n CROSS JOIN r`).bind(FIRST_TICK - 48 * HOUR_MS),
  ]);
  const apps = APPS.slice(HOT_PRODUCTS + 100, HOT_PRODUCTS + 100 + 2_000);
  await seedWatched(keyId, [
    ...apps.slice(0, watched).map((appId, index) => ({ appId, createdAt: FIRST_TICK - index })),
    ...apps
      .slice(0, watched)
      .filter((_, index) => index % 4 === 0)
      .map((appId, index) => ({ appId, region: "gb", createdAt: FIRST_TICK - index })),
  ]);
  return apps;
}

async function replay(watched: number, keyId: string, measured = watched) {
  const apps = await reset(watched, keyId);
  const manifest = {
    store: "steam",
    generatedAt: FIRST_TICK,
    firstGeneratedAt: FIRST_TICK,
    productIds: APPS,
    sources: [],
  };
  const checks = new Map<string, number[]>();
  let calls = 0;
  let messageCount = 0;
  let priceRows = 0;
  let checkRows = 0;
  let plannerRowsRead = 0;
  let peakCalls = 0;
  let peakMessages = 0;
  let worstDrain = 0;
  for (let tick = 0; tick < TICKS; tick += 1) {
    const now = FIRST_TICK + tick * HOUR_MS;
    const heat = await dueSteamHeatMessages(env.DB, APPS, REGIONS, now);
    plannerRowsRead += heat.rowsRead;
    const messages: PriceRefreshMessage[] = [
      ...dueBucketMessages(manifest, REGIONS, now),
      ...heat.messages,
    ];
    const free = Array.from({ length: CONSUMERS }, () => now);
    let slotCalls = 0;
    for (const message of messages) {
      const consumer = free.indexOf(Math.min(...free));
      let clock = free[consumer];
      const outcome = await refreshBucket(
        env,
        steamAdapter,
        message,
        async (url) => {
          clock += CALL_MS;
          return storefront(url, () => false);
        },
        () => clock,
        {
          recordDay: async (
            _day: string,
            _store: string,
            _region: string,
            counters: DayCounters,
          ) => {
            priceRows += counters.priceRowsWritten;
            checkRows += counters.checkRowsWritten;
          },
        },
      );
      expect(outcome.result).not.toBe("blocked");
      free[consumer] = clock + MESSAGE_MS;
      slotCalls += outcome.storeCalls;
      if (message.region === "us") {
        for (const id of message.productIds) checks.set(id, [...(checks.get(id) ?? []), clock]);
      }
    }
    calls += slotCalls;
    messageCount += messages.length;
    peakCalls = Math.max(peakCalls, slotCalls);
    peakMessages = Math.max(peakMessages, messages.length);
    worstDrain = Math.max(worstDrain, (Math.max(...free) - now) / 60_000);
  }
  const gaps = apps.map((id) => {
    const times = checks.get(id) ?? [];
    return Math.max(0, ...times.slice(1).map((time, index) => time - times[index])) / HOUR_MS;
  });
  const covered = gaps.slice(0, measured).filter((gap) => gap <= 4.5).length;
  return {
    calls,
    messages: messageCount,
    d1WriteRows: priceRows + checkRows,
    plannerRowsReadPerHour: Math.round(plannerRowsRead / TICKS),
    peakCalls,
    peakMessages,
    worstDrainMinutes: Math.round(worstDrain * 10) / 10,
    worstGapHours: Math.round(Math.max(0, ...gaps.slice(0, measured)) * 100) / 100,
    measured,
    watchedWithinFourHours: covered,
  };
}

it.runIf(env.STEAM_WATCHED_REPLAY === "on")(
  "keeps watched apps within the Steam call and consumer budgets",
  { timeout: 1_800_000 },
  async () => {
    const { keyId } = await createAccount({ plan: "pro", name: "Replay" });
    const today = await replay(0, keyId, 200);
    const small = await replay(200, keyId);
    const large = await replay(2_000, keyId);

    await env.DB.prepare(
      "UPDATE price_current SET final_minor = 1000, discount_percent = 50 WHERE store = 'steam'",
    ).run();
    const manifest = {
      store: "steam",
      generatedAt: FIRST_TICK,
      firstGeneratedAt: FIRST_TICK,
      productIds: APPS,
      sources: [],
    };
    const ceiling: number[] = [];
    for (let hour = 0; hour < 24; hour += 1) {
      const now = FIRST_TICK + hour * HOUR_MS;
      const heat = await dueSteamHeatMessages(env.DB, APPS, REGIONS, now);
      ceiling.push(
        [...dueBucketMessages(manifest, REGIONS, now), ...heat.messages].reduce(
          (sum, message) => sum + Math.ceil(message.productIds.length / steamAdapter.maxBatch),
          0,
        ),
      );
    }
    console.log(
      JSON.stringify({
        today,
        watched200: small,
        watched2000: large,
        ceiling: {
          calls: ceiling.reduce((sum, calls) => sum + calls, 0),
          peak: Math.max(...ceiling),
        },
        watchedPerHour: WATCHED_PER_HOUR,
      }),
    );

    expect(today.watchedWithinFourHours).toBe(0);
    expect(small.watchedWithinFourHours).toBe(200);
    expect(large.watchedWithinFourHours).toBeGreaterThan(1_000);
    expect(large.worstGapHours).toBeLessThanOrEqual(12.5);
    for (const run of [small, large]) {
      expect(run.messages).toBeLessThanOrEqual(today.messages);
      expect(run.peakMessages).toBeLessThanOrEqual(today.peakMessages);
      expect(run.peakMessages).toBeLessThanOrEqual(CONSUMER_BATCH_MESSAGES);
      expect(run.calls).toBeLessThanOrEqual(ceiling.reduce((sum, calls) => sum + calls, 0));
      expect(run.peakCalls).toBeLessThanOrEqual(Math.max(...ceiling));
      expect(run.worstDrainMinutes).toBeLessThan(30);
    }
  },
);
