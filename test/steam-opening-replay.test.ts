// Opening-day budget replay for the Steam Winter Sale on local D1 (Miniflare): 10,000 tracked apps in
// six regions, the deployed schedule with and without the confirmed Steamworks start. Each hourly
// tick runs the real planners, then every queued message through refreshBucket against a fake
// storefront. Queue timing is modelled from the two consumers that read sequentially.
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { bucketOf, HOUR_MS } from "../src/prices/engine";
import { dueSteamHeatMessages, HOT_PRODUCTS, steamCheckKeys, WARM_PRODUCTS } from "../src/prices/heat";
import { dueSteamOpeningMessages } from "../src/prices/opening";
import { readCurrentPrices } from "../src/prices/read";
import { refreshBucket, type DayCounters } from "../src/prices/refresh";
import { dueBucketMessages } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import type { PriceRefreshMessage } from "../src/prices/types";
import { migrate } from "./helpers";
import { storefront } from "./steam-storefront";

beforeAll(migrate);

const START = Date.parse("2026-12-17T18:00:00Z");
const FIRST_TICK = START - 6 * HOUR_MS + 7 * 60_000;
const TICKS = 24;
const APPS = Array.from({ length: 10_000 }, (_, index) => String(10_000 + index * 7));
const REGIONS = steamAdapter.regions.map((region) => region.code);
/** Conservative queue model: one storefront read, then the message's D1 and R2 bookkeeping. */
const CALL_MS = 2_000;
const MESSAGE_MS = 500;
const CONSUMERS = 2;
/** The opening may add at most one round of the two 40-message consumers to any slot. */
const SLOT_EXTRA_MESSAGES = 2 * 40;

const onSale = (id: string) => bucketOf(`sale:${id}`) % 10 < 7;

async function reset() {
  await env.DB.batch([
    ...["price_check", "price_current", "game_price_snapshot", "price_history_minimum", "price_refresh_day", "job_lease", "global_app"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    // Global ranks for the top 6,000; the rest fall back to the manifest order.
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 5999)
      INSERT INTO global_app (appid, sampled_at, peak_24h) SELECT 10000 + i * 7, ?1, 100000 - i FROM n`).bind(FIRST_TICK),
    // Every app was confirmed at full price before the day.
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 9999),
      r(region, currency) AS (VALUES ('us','USD'),('gb','GBP'),('de','EUR'),('jp','JPY'),('br','BRL'),('ca','CAD'))
      INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
        discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
        low_currency, low_minor, low_since)
      SELECT 'steam', CAST(10000 + i * 7 AS TEXT), region, 'priced', currency, 2000, 2000, 0,
        'priced|' || currency || '|2000|2000|0|', ?1, 'store_api', 'direct', 1, 'fixture', ?1, currency, 2000, ?1
      FROM n CROSS JOIN r`).bind(FIRST_TICK - 48 * HOUR_MS),
  ]);
}

interface Slot {
  tick: string;
  messages: number;
  openingMessages: number;
  storeCalls: number;
  priceRows: number;
  checkRows: number;
  drainMinutes: number;
}

/** Both runs keep the confirmed event (and its sale minimums); the baseline only skips the opening planner. */
async function replay(withOpening: boolean) {
  await reset();
  const manifest = { store: "steam", generatedAt: FIRST_TICK, firstGeneratedAt: FIRST_TICK, productIds: APPS, sources: [] };
  const checked = new Map<string, number>();
  const slots: Slot[] = [];
  for (let tick = 0; tick < TICKS; tick += 1) {
    const now = FIRST_TICK + tick * HOUR_MS;
    const heat = await dueSteamHeatMessages(env.DB, APPS, REGIONS, now);
    const opening = withOpening ? await dueSteamOpeningMessages(env.DB, APPS, REGIONS, now) : { messages: [] };
    const messages: PriceRefreshMessage[] = [...dueBucketMessages(manifest, REGIONS, now), ...heat.messages, ...opening.messages];
    const slot: Slot = {
      tick: new Date(now).toISOString().slice(11, 16), messages: messages.length, openingMessages: opening.messages.length,
      storeCalls: 0, priceRows: 0, checkRows: 0, drainMinutes: 0,
    };
    const free = Array.from({ length: CONSUMERS }, () => now);
    for (const message of messages) {
      const consumer = free.indexOf(Math.min(...free));
      let clock = free[consumer];
      const outcome = await refreshBucket(env, steamAdapter, message, async (url) => {
        clock += CALL_MS;
        return storefront(url, (id) => clock >= START && onSale(id));
      }, () => clock, {
        recordDay: async (_day: string, _store: string, _region: string, counters: DayCounters) => {
          slot.priceRows += counters.priceRowsWritten;
          slot.checkRows += counters.checkRowsWritten;
        },
      });
      expect(outcome.result).not.toBe("blocked");
      free[consumer] = clock + MESSAGE_MS;
      slot.storeCalls += outcome.storeCalls;
      for (const id of message.productIds) {
        const key = `${message.region}|${id}`;
        if (clock >= START && !checked.has(key)) checked.set(key, clock);
      }
    }
    slot.drainMinutes = Math.round((Math.max(...free) - now) / 60_000 * 10) / 10;
    slots.push(slot);
  }
  return { slots, checked };
}

/** Hours from the confirmed start until every app of the cohort has a post-opening check in every region. */
function coverageHours(checked: Map<string, number>, cohort: readonly string[]): number {
  let latest = START;
  for (const id of cohort) {
    for (const region of REGIONS) latest = Math.max(latest, checked.get(`${region}|${id}`) ?? Infinity);
  }
  return (latest - START) / HOUR_MS;
}

/**
 * The Steam call budget is the deployed schedule's own ceiling: every tracked app on sale, so every
 * app is HOT (docs/stores.md). Planned storefront reads per hour, without the opening.
 */
async function allHotCeiling(): Promise<number[]> {
  await env.DB.prepare("UPDATE price_current SET final_minor = 1000, discount_percent = 50 WHERE store = 'steam'").run();
  const manifest = { store: "steam", generatedAt: FIRST_TICK, firstGeneratedAt: FIRST_TICK, productIds: APPS, sources: [] };
  const calls: number[] = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const now = FIRST_TICK + hour * HOUR_MS;
    const heat = await dueSteamHeatMessages(env.DB, APPS, REGIONS, now);
    calls.push([...dueBucketMessages(manifest, REGIONS, now), ...heat.messages]
      .reduce((sum, message) => sum + Math.ceil(message.productIds.length / steamAdapter.maxBatch), 0));
  }
  return calls;
}

it.runIf(env.STEAM_OPENING_REPLAY === "on")("refreshes the top 500 within two hours and the top 5,000 within six after the opening, within budget", { timeout: 900_000 }, async () => {
  const hot = APPS.slice(0, HOT_PRODUCTS);
  const warm = APPS.slice(0, WARM_PRODUCTS);
  const today = await replay(false);
  const todayHot = coverageHours(today.checked, hot);
  const todayWarm = coverageHours(today.checked, warm);
  const baselinePeak = Math.max(...today.slots.map((slot) => slot.messages));

  const opening = await replay(true);
  const openingHot = coverageHours(opening.checked, hot);
  const openingWarm = coverageHours(opening.checked, warm);

  // A product read since the opening shows the official post-opening price through the read path.
  const sample = [hot[0], hot[HOT_PRODUCTS - 1], warm[WARM_PRODUCTS - 1]];
  const read = await readCurrentPrices(env, steamAdapter, sample, ["us", "gb"], START + 6 * HOUR_MS);
  for (const id of sample) {
    for (const price of read.get(id) ?? []) {
      expect(Date.parse(price.checkedAt ?? "")).toBeGreaterThanOrEqual(START);
      expect(price.provenance.route).toBe("store_api");
    }
    expect(read.get(id)).toHaveLength(2);
    expect(steamCheckKeys(id)).toHaveLength(8);
  }

  const ceiling = await allHotCeiling();
  const total = (slots: Slot[], field: keyof Slot) => slots.reduce((sum, slot) => sum + (slot[field] as number), 0);
  console.log(JSON.stringify({
    today: { hotHours: todayHot, warmHours: todayWarm, calls: total(today.slots, "storeCalls"),
      messages: total(today.slots, "messages"), d1Rows: total(today.slots, "priceRows") + total(today.slots, "checkRows") },
    opening: { hotHours: openingHot, warmHours: openingWarm, calls: total(opening.slots, "storeCalls"),
      messages: total(opening.slots, "messages"), d1Rows: total(opening.slots, "priceRows") + total(opening.slots, "checkRows") },
    ceiling: { calls: ceiling.reduce((sum, calls) => sum + calls, 0), peak: Math.max(...ceiling) },
    slots: opening.slots.map((slot, index) => ({ ...slot, todayCalls: today.slots[index].storeCalls, todayMessages: today.slots[index].messages })),
  }));

  expect(todayHot).toBeGreaterThan(2);
  expect(openingHot).toBeLessThanOrEqual(2);
  expect(openingWarm).toBeLessThanOrEqual(6);
  expect(total(opening.slots, "storeCalls")).toBeLessThanOrEqual(ceiling.reduce((sum, calls) => sum + calls, 0));
  for (const slot of opening.slots) {
    expect(slot.storeCalls).toBeLessThanOrEqual(Math.max(...ceiling));
    expect(slot.messages).toBeLessThanOrEqual(baselinePeak + SLOT_EXTRA_MESSAGES);
    expect(slot.drainMinutes).toBeLessThan(30);
  }
});
