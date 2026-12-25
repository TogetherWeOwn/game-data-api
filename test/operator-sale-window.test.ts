import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { dueListingWork, getCanaryState, runCanary } from "../src/prices/listing";
import { priceHealth } from "../src/prices/overview";
import type { StoreAdapter } from "../src/prices/types";
import { gogAdapter } from "../src/stores/gog/adapter";
import { nuuvemAdapter } from "../src/stores/nuuvem/adapter";

const MIDNIGHT = Date.UTC(2026, 11, 26);
const tick = (hour: number) => MIDNIGHT + hour * HOUR_MS + 7 * 60_000;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    ["store_sale_window", "store_canary", "job_lease"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

const setWindow = (store: string, startsAt: number, endsAt: number) =>
  env.DB.prepare("INSERT INTO store_sale_window (store, starts_at, ends_at) VALUES (?1, ?2, ?3)")
    .bind(store, startsAt, endsAt)
    .run();

const openGate = (store: string, at: number) =>
  env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, last_pass_at, streak_started_at, enabled_at) VALUES (?1, ?2, ?2, ?2, ?2)",
  )
    .bind(store, at)
    .run();

/** Runs every hourly tick with a passing canary and returns the hours on which the canary ran. */
async function canaryHours(store: StoreAdapter, hours: number): Promise<number[]> {
  const adapter: StoreAdapter = {
    ...store,
    canary: async () => ({ failures: [], storeCalls: 0, productsChecked: 1 }),
  };
  const ran: number[] = [];
  for (let hour = 0; hour < hours; hour += 1) {
    const scheduledAt = tick(hour);
    if (!(await dueListingWork(env, adapter, scheduledAt, { canaryOnly: true })).canary) continue;
    const message = { kind: "price.canary", store: adapter.store, scheduledAt } as const;
    const unread = async () => new Response(null, { status: 500 });
    expect(await runCanary(env, adapter, message, unread, () => scheduledAt)).toMatchObject({
      passed: true,
    });
    ran.push(hour);
  }
  return ran;
}

describe("operator sale window", () => {
  it("runs the store's canary hourly from the start until the end, and only that store's", async () => {
    await openGate("nuuvem", MIDNIGHT - HOUR_MS);
    await openGate("gog", MIDNIGHT - HOUR_MS);
    await setWindow("nuuvem", tick(8), tick(11));
    expect(await canaryHours(nuuvemAdapter, 19)).toEqual([0, 6, 8, 9, 10, 12, 18]);
    expect(await canaryHours(gogAdapter, 19)).toEqual([0, 6, 12, 18]);
  });

  it("keeps the gate streak when a window opens or closes, before and after the gate opens", async () => {
    await setWindow("nuuvem", MIDNIGHT + 2 * HOUR_MS, MIDNIGHT + 4 * HOUR_MS);
    await setWindow("nuuvem", MIDNIGHT + 14 * HOUR_MS, MIDNIGHT + 20 * HOUR_MS);
    const ran = await canaryHours(nuuvemAdapter, 31);
    expect(ran).toEqual([0, 1, 2, 3, 4, 5, 6, 12, 14, 15, 16, 17, 18, 19, 20, 24, 30]);
    expect(await getCanaryState(env.DB, "nuuvem")).toMatchObject({
      streak_started_at: tick(0),
      streak_runs: ran.length,
      enabled_at: tick(5),
      passes: ran.length,
    });
  });

  it("shows the current or next window and its cadence in store health", async () => {
    const winterSaleEnds = Date.parse("2027-01-04T18:00:00Z");
    await openGate("nuuvem", MIDNIGHT - HOUR_MS);
    await openGate("steam", MIDNIGHT - HOUR_MS);
    await setWindow("nuuvem", tick(8), tick(11));
    await setWindow("nuuvem", tick(40), tick(50));
    await setWindow("steam", winterSaleEnds - HOUR_MS, winterSaleEnds + DAY_MS);
    const canary = async (at: number) => (await priceHealth(env, at)).nuuvem.canary;
    const window = (start: number, end: number) => ({
      source: "operator",
      starts_at: new Date(tick(start)).toISOString(),
      ends_at: new Date(tick(end)).toISOString(),
    });
    expect(await canary(tick(8) - 1)).toMatchObject({
      cadence_hours: 6,
      operator_sale_window: window(8, 11),
      sale_window: null,
    });
    expect(await canary(tick(8))).toMatchObject({ cadence_hours: 1 });
    expect(await canary(tick(11))).toMatchObject({
      cadence_hours: 6,
      operator_sale_window: window(40, 50),
    });
    expect(await canary(tick(50))).toMatchObject({ cadence_hours: 6, operator_sale_window: null });
    expect((await priceHealth(env, tick(8))).steam.canary?.sale_window?.after_hours).toBe(1);
  });

  it.each([
    ["given in seconds", tick(0) / 1000, tick(24) / 1000],
    ["longer than 28 days", tick(0), tick(0) + 28 * DAY_MS + 1],
    ["that ends before it starts", tick(1), tick(0)],
  ])("refuses a window %s", async (_name, startsAt, endsAt) => {
    await expect(setWindow("nuuvem", startsAt, endsAt)).rejects.toThrow(/CHECK constraint failed/);
  });
});
