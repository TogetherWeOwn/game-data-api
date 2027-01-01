import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR_MS } from "../src/prices/engine";
import { dueListingWork, getCanaryState, nextCanaryState, runCanary } from "../src/prices/listing";
import { epicAdapter } from "../src/stores/epic/adapter";

const slotAt = Date.parse("2026-12-02T12:00:00Z");
/** The gate opened when the 12:00 slot's run finished, two minutes into the next hour. */
const openedAt = slotAt + HOUR_MS + 2 * 60_000;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    ["store_canary", "store_health", "job_lease"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

const canary = (failures: string[], scheduledAt: number, at: number) =>
  runCanary(
    env,
    { ...epicAdapter, canary: async () => ({ failures, storeCalls: 1, productsChecked: 1 }) },
    { kind: "price.canary", store: "epic", scheduledAt },
    async () => new Response(),
    () => at,
  );

const store = (streakRuns: number, lastSlot: number, enabledAt: number | null) =>
  env.DB.prepare(
    `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, streak_runs, streak_slot, streak_hour, enabled_at)
     VALUES ('epic', ?1, ?2, ?2, ?3, ?3, ?3, ?4, ?4, ?5)`,
  )
    .bind(
      lastSlot - (streakRuns - 1) * HOUR_MS,
      enabledAt ?? lastSlot + 60_000,
      streakRuns,
      Math.floor(lastSlot / HOUR_MS),
      enabledAt,
    )
    .run();

describe("a canary failure near the gate's opening", () => {
  it("leaves the gate open when its slot is after the opening streak", async () => {
    await store(6, slotAt, openedAt);
    // Scheduled at 13:00, before the gate's 13:02 opening, but for the slot after it.
    await canary(["price mismatch"], slotAt + HOUR_MS, openedAt + 60_000);
    expect((await getCanaryState(env.DB, "epic"))?.enabled_at).toBe(openedAt);
  });

  it("closes the gate when its slot is in the opening streak", async () => {
    await store(6, slotAt, openedAt);
    await canary(["price mismatch"], slotAt, openedAt + 60_000);
    expect((await getCanaryState(env.DB, "epic"))?.enabled_at).toBeNull();
  });

  it("plans the same state it stores", async () => {
    await store(6, slotAt, openedAt);
    const open = await getCanaryState(env.DB, "epic");
    const failed = (scheduledAt: number) =>
      nextCanaryState(open, "epic", false, "boom", openedAt + 60_000, scheduledAt).enabled_at;
    expect(failed(slotAt + HOUR_MS)).toBe(openedAt);
    expect(failed(slotAt)).toBeNull();
  });
});

describe("sweeps when the gate opens again", () => {
  it("start at the next run, although their lease was taken before the gate closed", async () => {
    await store(6, slotAt - 8 * HOUR_MS, slotAt - 8 * HOUR_MS);
    const first = await dueListingWork(env, epicAdapter, slotAt - 7 * HOUR_MS);
    expect(first.pages.length).toBeGreaterThan(0);
    await env.DB.prepare("DELETE FROM store_canary").run();
    await store(5, slotAt - HOUR_MS, null);
    expect((await canary([], slotAt, slotAt + 60_000)).enabledAt).toBe(slotAt + 60_000);
    const again = await dueListingWork(env, epicAdapter, slotAt + 2 * 60_000);
    const full = again.pages.filter(({ sweep }) => sweep === "full").map(({ region }) => region);
    expect(new Set(full).size).toBe(epicAdapter.regions.length);
  });
});
