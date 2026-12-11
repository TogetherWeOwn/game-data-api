import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ADAPTERS, HOUR_MS, manifestKey } from "../src/prices/engine";
import { dueSteamHeatMessages } from "../src/prices/heat";
import {
  CATCHUP_MAX_MESSAGES,
  dueBucketMessages,
  planSlotCatchUp,
  runScheduler,
  slotMarkerKey,
} from "../src/prices/scheduler";
import type { PriceRefreshMessage } from "../src/prices/types";
import type { WorkerEnv } from "../src/index";
import { migrate } from "./helpers";

beforeAll(migrate);

const H = Date.parse("2026-12-05T10:07:00Z");
const hourOf = (at: number) => Math.floor(at / HOUR_MS);
const STEAM_IDS = Array.from({ length: 3_000 }, (_, index) => String(100_000 + index * 10));
const XBOX_IDS = Array.from(
  { length: 1_200 },
  (_, index) => `9N${String(index).padStart(10, "0")}`,
);
const CANARY = "ZZ-CANARY-d9c1f0";

interface Sent {
  body: { kind: string } & Partial<PriceRefreshMessage>;
  delaySeconds?: number;
}

async function manifestFor(store: string, productIds: string[]) {
  await env.DATA.put(
    manifestKey(store),
    JSON.stringify({
      store,
      generatedAt: H,
      firstGeneratedAt: H - 2 * 24 * HOUR_MS,
      productIds,
      sources: [],
    }),
  );
}

beforeEach(async () => {
  await manifestFor("steam", STEAM_IDS);
  await manifestFor("xbox", XBOX_IDS);
  await env.DB.batch(
    ["steam", "xbox"].map((store) =>
      env.DB.prepare(`INSERT INTO store_canary
    (store, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES (?1, ?2, ?2, 6, 6, ?2)
    ON CONFLICT (store) DO UPDATE SET enabled_at = excluded.enabled_at`).bind(
        store,
        H - 6 * HOUR_MS,
      ),
    ),
  );
  await env.DB.prepare("DELETE FROM store_health").run();
  const stale = await env.DATA.list({ prefix: "prices/slot/" });
  if (stale.objects.length > 0) await env.DATA.delete(stale.objects.map(({ key }) => key));
});

function harness(
  options: {
    failStoreHealth?: (now: number) => boolean;
    failDelayedSend?: boolean;
    failMarkerPut?: boolean;
  } = {},
) {
  const sent: Sent[] = [];
  let current = H;
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.startsWith("SELECT * FROM store_health")) return statement;
          return {
            bind: (...args: unknown[]) => {
              if (args[0] === "steam" && options.failStoreHealth?.(current)) {
                throw new Error(`D1_ERROR: D1 DB is overloaded. ${CANARY}`);
              }
              return statement.bind(...args);
            },
          };
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const data = new Proxy(env.DATA, {
    get(target, key) {
      if (key === "put" && options.failMarkerPut) {
        return (name: string, ...rest: [never]) =>
          name.startsWith("prices/slot/")
            ? Promise.reject(new Error(`R2 put failed ${CANARY}`))
            : target.put(name, ...rest);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const queue = {
    send: async () => undefined,
    sendBatch: async (batch: { body: Sent["body"]; delaySeconds?: number }[]) => {
      if (options.failDelayedSend && batch.some(({ delaySeconds }) => delaySeconds !== undefined)) {
        throw new Error(`Queue unavailable ${CANARY}`);
      }
      sent.push(...batch.map(({ body, delaySeconds }) => ({ body, delaySeconds })));
    },
  } as unknown as Queue;
  const scheduledEnv = { ...env, DB: db, DATA: data, REFRESH_QUEUE: queue } as WorkerEnv;
  return {
    sent,
    tick: (offsetHours: number) => {
      current = H + offsetHours * HOUR_MS;
      return runScheduler(scheduledEnv, current);
    },
    refreshes: (store: string, scheduledAt: number) =>
      sent.filter(
        ({ body }) =>
          body.kind === "price.refresh" && body.store === store && body.scheduledAt === scheduledAt,
      ),
  };
}

function spyLogs() {
  const calls: unknown[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((entry: unknown) => {
      calls.push(entry);
    });
  }
  return {
    events: (event: string) =>
      calls.filter((entry) => (entry as { event?: string })?.event === event) as Record<
        string,
        unknown
      >[],
    // An Error stringifies to {}, so its message and cause are spelled out to make a leak visible.
    all: () =>
      JSON.stringify(calls, (_key, value: unknown) =>
        value instanceof Error
          ? { name: value.name, message: value.message, cause: value.cause }
          : value,
      ),
  };
}

async function expectedSlot(store: "steam" | "xbox", at: number): Promise<PriceRefreshMessage[]> {
  const adapter = ADAPTERS[store];
  const regions = adapter.regions.map(({ code }) => code);
  const manifest = {
    store,
    generatedAt: H,
    firstGeneratedAt: H,
    productIds: store === "steam" ? STEAM_IDS : XBOX_IDS,
    sources: [],
  };
  const due = dueBucketMessages(manifest, regions, at);
  if (store === "steam")
    due.push(...(await dueSteamHeatMessages(env.DB, manifest.productIds, regions, at)).messages);
  return due;
}

it("makes up an hour lost to a busy D1 once, and queues no duplicate the hour after", async () => {
  const logs = spyLogs();
  const run = harness({ failStoreHealth: (now) => now === H });
  await run.tick(-1);
  expect(await env.DATA.head(slotMarkerKey("steam", hourOf(H) - 1))).not.toBeNull();
  expect(await env.DATA.head(slotMarkerKey("xbox", hourOf(H) - 1))).not.toBeNull();

  await expect(run.tick(0)).rejects.toThrow("price scheduling failed for: steam");
  expect(run.refreshes("steam", H)).toEqual([]);
  expect(run.refreshes("xbox", H).length).toBeGreaterThan(0);
  expect(await env.DATA.head(slotMarkerKey("steam", hourOf(H)))).toBeNull();
  expect(await env.DATA.head(slotMarkerKey("xbox", hourOf(H)))).not.toBeNull();

  await run.tick(1);
  const lost = await expectedSlot("steam", H);
  expect(lost.length).toBeGreaterThan(0);
  const replayed = run.refreshes("steam", H);
  expect(replayed.map(({ body }) => body)).toEqual(lost);
  expect(
    replayed.every(
      ({ delaySeconds }) => delaySeconds !== undefined && delaySeconds >= 0 && delaySeconds < 600,
    ),
  ).toBe(true);
  expect(Math.max(...replayed.map(({ delaySeconds }) => delaySeconds!))).toBeGreaterThanOrEqual(
    300,
  );
  expect(run.refreshes("steam", H + HOUR_MS).length).toBeGreaterThan(0);
  expect(
    run.refreshes("steam", H + HOUR_MS).every(({ delaySeconds }) => delaySeconds === undefined),
  ).toBe(true);
  expect(run.refreshes("xbox", H)).toHaveLength((await expectedSlot("xbox", H)).length);
  expect(
    logs
      .events("price_slot_catchup")
      .filter((entry) => entry.store === "steam" && entry.result === "queued"),
  ).toEqual([
    expect.objectContaining({
      hour: hourOf(H),
      scheduledAt: H,
      queued: lost.length,
      dropped: 0,
      spreadSeconds: 600,
    }),
  ]);
  expect(await env.DATA.head(slotMarkerKey("steam", hourOf(H)))).not.toBeNull();

  const before = run.sent.length;
  await run.tick(2);
  expect(run.refreshes("steam", H)).toHaveLength(lost.length);
  expect(run.refreshes("steam", H + HOUR_MS)).toHaveLength(
    (await expectedSlot("steam", H + HOUR_MS)).length,
  );
  expect(run.sent.slice(before).filter(({ delaySeconds }) => delaySeconds !== undefined)).toEqual(
    [],
  );
  expect(
    logs.events("price_slot_catchup").filter((entry) => entry.result === "queued"),
  ).toHaveLength(1);
  expect(logs.all()).not.toContain(CANARY);
});

it("queues nothing extra while every hour left its marker", async () => {
  const logs = spyLogs();
  const run = harness();
  for (const offset of [-1, 0, 1, 2]) await run.tick(offset);
  const delayed = run.sent.filter(({ delaySeconds }) => delaySeconds !== undefined);
  expect(delayed).toEqual([]);
  expect(
    logs.events("price_slot_catchup").filter((entry) => entry.result !== "no_markers"),
  ).toEqual([]);
});

it("does not replay an hour skipped on purpose while the store backed off", async () => {
  const logs = spyLogs();
  const run = harness({ failStoreHealth: (now) => now === H });
  await run.tick(-1);
  await expect(run.tick(0)).rejects.toThrow();
  await env.DB.prepare(`INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, last_signal, updated_at)
    VALUES ('steam', 'blocked', 1, ?1, 'test', ?2)`)
    .bind(H + 2 * HOUR_MS, H)
    .run();
  await run.tick(1);
  expect(run.refreshes("steam", H)).toEqual([]);
  expect(run.refreshes("steam", H + HOUR_MS)).toEqual([]);
  expect(
    logs
      .events("price_slot_catchup")
      .filter((entry) => entry.store === "steam" && entry.result === "queued"),
  ).toEqual([]);

  expect(await env.DATA.head(slotMarkerKey("steam", hourOf(H) + 1))).not.toBeNull();
  await env.DB.prepare("DELETE FROM store_health").run();
  await run.tick(2);
  expect(run.refreshes("steam", H + 2 * HOUR_MS)).toHaveLength(
    (await expectedSlot("steam", H + 2 * HOUR_MS)).length,
  );
  expect(run.refreshes("steam", H + HOUR_MS)).toEqual([]);
  expect(run.refreshes("steam", H)).toEqual([]);
  expect(
    logs
      .events("price_slot_catchup")
      .filter((entry) => entry.store === "steam" && entry.result === "queued"),
  ).toEqual([]);
});

it("does not replay while the canary gate is closed", async () => {
  const run = harness({ failStoreHealth: (now) => now === H });
  await run.tick(-1);
  await expect(run.tick(0)).rejects.toThrow();
  await env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'steam'").run();
  await run.tick(1);
  expect(run.refreshes("steam", H)).toEqual([]);
  expect(run.refreshes("steam", H + HOUR_MS)).toEqual([]);
});

it("treats a store with no markers at all as new, not as a lost hour", async () => {
  const logs = spyLogs();
  const run = harness();
  await run.tick(0);
  expect(run.sent.filter(({ delaySeconds }) => delaySeconds !== undefined)).toEqual([]);
  expect(logs.events("price_slot_catchup").filter((entry) => entry.store === "steam")).toEqual([
    expect.objectContaining({ result: "no_markers", hour: hourOf(H) - 1 }),
  ]);
  expect(await env.DATA.head(slotMarkerKey("steam", hourOf(H)))).not.toBeNull();
});

it("never fails the prices job when the catch-up or a marker write fails, and logs no exception text", async () => {
  const logs = spyLogs();
  const run = harness({ failStoreHealth: (now) => now === H, failDelayedSend: true });
  await run.tick(-1);
  await expect(run.tick(0)).rejects.toThrow("price scheduling failed for: steam");
  await expect(run.tick(1)).resolves.toBeDefined();
  expect(run.refreshes("steam", H)).toEqual([]);
  expect(
    logs
      .events("price_slot_catchup")
      .filter((entry) => entry.store === "steam" && entry.result !== "no_markers"),
  ).toEqual([expect.objectContaining({ result: "failed", error: expect.any(String) })]);
  expect(await env.DATA.head(slotMarkerKey("steam", hourOf(H)))).toBeNull();

  const broken = harness({ failMarkerPut: true });
  await expect(broken.tick(3)).resolves.toBeDefined();
  expect(logs.events("price_slot_marker_failed").length).toBeGreaterThan(0);
  expect(logs.all()).not.toContain(CANARY);
});

it("keeps only a few markers per store", async () => {
  const run = harness();
  for (let offset = -1; offset <= 10; offset += 1) await run.tick(offset);
  const keys = (await env.DATA.list({ prefix: "prices/slot/steam/" })).objects
    .map(({ key }) => key)
    .sort();
  expect(keys).toEqual([
    slotMarkerKey("steam", hourOf(H) + 9),
    slotMarkerKey("steam", hourOf(H) + 10),
  ]);
});

it("spreads a catch-up over ten minutes and caps a tick's burst at the six-hourly sweep burst", () => {
  const three = planSlotCatchUp(["a", "b", "c"], 0);
  expect(three).toEqual({
    sends: [
      { body: "a", delaySeconds: 0 },
      { body: "b", delaySeconds: 200 },
      { body: "c", delaySeconds: 400 },
    ],
    dropped: 0,
  });

  const many = Array.from({ length: 5_000 }, (_, index) => index);
  const capped = planSlotCatchUp(many, 120);
  expect(capped.sends).toHaveLength(CATCHUP_MAX_MESSAGES - 120);
  expect(capped.dropped).toBe(5_000 - capped.sends.length);
  expect(capped.sends.map(({ delaySeconds }) => delaySeconds)).toEqual(
    capped.sends.map(({ delaySeconds }) => delaySeconds).toSorted((a, b) => a - b),
  );
  expect(Math.max(...capped.sends.map(({ delaySeconds }) => delaySeconds))).toBeLessThan(600);
  expect(planSlotCatchUp(many, CATCHUP_MAX_MESSAGES)).toEqual({ sends: [], dropped: 5_000 });
  expect(planSlotCatchUp([], 0)).toEqual({ sends: [], dropped: 0 });
});

it("keeps the real catch-up well under the burst cap", async () => {
  const run = harness({ failStoreHealth: (now) => now === H });
  await run.tick(-1);
  await expect(run.tick(0)).rejects.toThrow();
  const before = run.sent.length;
  await run.tick(1);
  expect(run.sent.length - before).toBeLessThan(CATCHUP_MAX_MESSAGES);
});
