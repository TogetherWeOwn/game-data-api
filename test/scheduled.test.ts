import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { archiveMarkerKey } from "../src/prices/archive";
import { bucketOf, HOUR_MS } from "../src/prices/engine";
import type { PriceRefreshMessage } from "../src/prices/types";
import { EXPORT_JOB } from "../src/exports/storage";
import { handleQueue } from "../src/queue";
import { admin, migrate } from "./helpers";

beforeAll(migrate);

const sample = {
  everyHours: 12,
  regions: ["us", "gb"],
  products: { steam: ["1091500"], xbox: ["9NJ6F163VF8C"] },
};

function stagingSchedule() {
  const sent: { kind: string }[] = [];
  const target = {
    ...env,
    STAGING_PRICE_SAMPLE: sample,
    REFRESH_QUEUE: {
      send: async (body: { kind: string }) => {
        sent.push(body);
      },
      sendBatch: async (batch: { body: { kind: string } }[]) => {
        sent.push(...batch.map(({ body }) => body));
      },
    } as unknown as Queue,
  };
  const tick = (at: number) =>
    worker.scheduled({ cron: "7 * * * *", scheduledTime: at, noRetry() {} }, target);
  const archives = () => sent.filter(({ kind }) => kind === "price.archive");
  return { sent, tick, archives };
}

it("keeps hourly maintenance on staging and queues only the configured prices twice a day", async () => {
  const { sent, tick, archives } = stagingSchedule();
  const scheduledTime = Date.parse("2026-12-02T12:07:00Z");
  for (const store of Object.keys(sample.products))
    await env.DATA.put(archiveMarkerKey(store, "2026-12-01"), "{}");
  await env.DB.batch(
    Object.keys(sample.products).map((store) =>
      env.DB.prepare(`INSERT INTO store_canary
    (store, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES (?, ?2, ?2, 6, 6, ?2)`).bind(
        store,
        scheduledTime - HOUR_MS,
      ),
    ),
  );
  await tick(scheduledTime);
  expect(sent.filter(({ kind }) => kind !== "price.canary")).toEqual(
    Object.entries(sample.products).flatMap(([store, productIds]) =>
      sample.regions.map((region) => ({
        kind: "price.refresh",
        store,
        region,
        productIds,
        bucket: bucketOf(productIds[0]),
        scheduledAt: scheduledTime,
      })),
    ),
  );
  expect(sent.filter(({ kind }) => kind === "price.canary")).toHaveLength(2);

  sent.length = 0;
  await tick(scheduledTime + HOUR_MS);
  expect(sent).toEqual([]);
  expect(await (await admin("/v1/catalog/mappings/status")).json()).toMatchObject({
    computed_at: new Date(scheduledTime + HOUR_MS).toISOString(),
  });

  sent.length = 0;
  const archiveTime = Date.parse("2026-12-03T01:07:00Z");
  await tick(archiveTime);
  expect(archives()).toMatchObject([
    { store: "steam", day: "2026-12-02" },
    { store: "xbox", day: "2026-12-02" },
  ]);
  sent.length = 0;
  await tick(archiveTime + HOUR_MS);
  expect(archives()).toEqual([]);
  await env.DATA.put(archiveMarkerKey("steam", "2026-12-02"), "{}");
  await tick(archiveTime + 2 * HOUR_MS);
  expect(archives()).toMatchObject([{ store: "xbox", day: "2026-12-02" }]);
});

it("drains old bulk messages and still consumes the sampled price and export jobs", async () => {
  const scheduledAt = Date.parse("2026-12-03T12:07:00Z");
  const price: PriceRefreshMessage = {
    kind: "price.refresh",
    store: "steam",
    region: "us",
    productIds: ["1091500"],
    bucket: bucketOf("1091500"),
    scheduledAt,
  };
  const messages = [
    { ...price, productIds: ["1091500", "730"] },
    { ...price, region: "de" },
    { kind: "price.seed", store: "steam" },
    { kind: "price.listing", store: "xbox" },
    { kind: "price.detail", store: "psn" },
    { kind: "catalog.refresh" },
    { kind: "catalog.igdb-dump" },
    { kind: "global.hourly" },
    { kind: "global.sample" },
    price,
    { kind: EXPORT_JOB, dataset: "prices" },
  ].map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() }));
  await env.DB.prepare(`INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
    VALUES ('steam', ?1, ?1, 6, 6, ?1) ON CONFLICT (store) DO UPDATE SET enabled_at = excluded.enabled_at`)
    .bind(scheduledAt)
    .run();
  const fetcher = vi.fn(
    async () => new Response(JSON.stringify({ "1091500": { success: false } })),
  );
  await handleQueue(
    { queue: "refresh", messages } as unknown as MessageBatch,
    { ...env, STAGING_PRICE_SAMPLE: sample },
    { fetcher, now: () => scheduledAt },
  );
  expect(fetcher).toHaveBeenCalledOnce();
  expect(
    await env.DB.prepare(
      "SELECT status FROM price_current WHERE store = 'steam' AND product_id = '1091500' AND region = 'us'",
    ).first("status"),
  ).toBe("unavailable");
  for (const { ack, retry } of messages) {
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  }
});

it("reports one slow job and a separate failed job after all hourly jobs finish", async ({
  onTestFinished,
}) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  onTestFinished(() => {
    log.mockRestore();
  });

  const sent: unknown[] = [];
  const queue = {
    send: async (body: unknown) => {
      sent.push(body);
    },
    sendBatch: async (batch: { body: { kind: string } }[]) => {
      if (batch.some(({ body }) => body.kind === "global.hourly")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      sent.push(...batch.map(({ body }) => body));
    },
  } as unknown as Queue;
  const scheduledTime = Date.parse("2026-12-03T20:07:00Z");
  await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at)
    VALUES ('epic', 'us', 'cron-telemetry', ?1, ?1)`)
    .bind(scheduledTime)
    .run();
  let freshnessRowsRead = 0;
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          if (sql.includes("DELETE FROM signup_tokens")) throw new Error("prune failed");
          const statement = target.prepare(sql);
          if (!sql.includes("AS earliest_success_at")) return statement;
          return {
            bind(...args: unknown[]) {
              const bound = statement.bind(...args);
              return {
                async all<T>() {
                  const result = await bound.all<T>();
                  freshnessRowsRead = result.meta.rows_read;
                  return result;
                },
              };
            },
          };
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const controller = { cron: "7 * * * *", scheduledTime, noRetry() {} } as ScheduledController;
  const listedPrefixes: (string | undefined)[] = [];
  const data = new Proxy(env.DATA, {
    get(target, key) {
      if (key === "list") {
        return (options?: R2ListOptions) => {
          listedPrefixes.push(options?.prefix);
          return target.list(options);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await expect(
    worker.scheduled(controller, {
      ...env,
      KEY_ENV: "live",
      STAGING_PRICE_SAMPLE: sample,
      DB: db,
      DATA: data,
      REFRESH_QUEUE: queue,
    }),
  ).rejects.toThrow("scheduled jobs failed: signup_prune");

  expect(listedPrefixes).not.toContain("exports/v1/files/");
  expect(sent).toContainEqual({
    kind: "global.hourly",
    hour: Math.floor(scheduledTime / HOUR_MS) * HOUR_MS,
  });
  expect(await (await admin("/v1/catalog/mappings/status")).json()).toEqual({
    computed_at: new Date(scheduledTime).toISOString(),
    stores: [],
  });

  const summaries = log.mock.calls
    .map(([entry]) => entry)
    .filter((entry) => entry?.event === "cron_summary");
  expect(summaries).toHaveLength(1);
  const [summary] = summaries;
  expect(summary).toMatchObject({ scheduled_time: scheduledTime, build: env.BUILD_COMMIT });
  expect(
    summary.jobs.map(({ name, outcome }: { name: string; outcome: string }) => [name, outcome]),
  ).toEqual([
    ["sale_windows", "fulfilled"],
    ["prices", "fulfilled"],
    ["price_freshness", "fulfilled"],
    ["price_alerts", "fulfilled"],
    ["news_takedowns", "fulfilled"],
    ["catalog", "fulfilled"],
    ["subscriptions", "fulfilled"],
    ["global", "fulfilled"],
    ["igdb_dump", "fulfilled"],
    ["signup_prune", "rejected"],
    ["signup_opening_tracking", "fulfilled"],
    ["map_decisions", "fulfilled"],
    ["mapping_status", "fulfilled"],
    ["endpoint_status", "fulfilled"],
  ]);
  for (const { wall_ms } of summary.jobs) {
    expect(wall_ms).toBeGreaterThanOrEqual(0);
    expect(wall_ms).toBeLessThanOrEqual(summary.wall_ms);
  }
  expect(
    summary.jobs.find(({ name }: { name: string }) => name === "global").wall_ms,
  ).toBeGreaterThanOrEqual(90);
  expect(freshnessRowsRead).toBeGreaterThan(0);
  expect(
    summary.jobs.find(({ name }: { name: string }) => name === "price_freshness"),
  ).toMatchObject({
    d1_rows_read: freshnessRowsRead,
    d1_rows_written: 0,
    r2_puts: 1,
  });
  expect(
    summary.jobs.find(({ name }: { name: string }) => name === "mapping_status"),
  ).toMatchObject({
    d1_rows_read: expect.any(Number),
    r2_heads: 1,
    r2_puts: 1,
  });
  expect(summary.jobs.find(({ name }: { name: string }) => name === "sale_windows")).toMatchObject({
    sampled: 0,
    opened: [],
    closed: [],
    d1_rows_read: expect.any(Number),
    d1_rows_written: 0,
  });
  expect(JSON.stringify(summary)).not.toContain("prune failed");
  expect(summary.jobs.find(({ name }: { name: string }) => name === "signup_prune")).toMatchObject({
    error_class: "other",
    d1_rows_read: 0,
    d1_rows_written: 0,
  });
  expect(
    summary.jobs
      .filter(({ outcome }: { outcome: string }) => outcome === "fulfilled")
      .some((job: object) => "error_class" in job),
  ).toBe(false);
});

it("classifies every rejected hourly job, including a failed store schedule, and never logs exception text", async ({
  onTestFinished,
}) => {
  const canary = "ZZ-CANARY-7f3a91 SELECT secret FROM accounts";
  const calls: unknown[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    const spy = vi.spyOn(console, level).mockImplementation((entry: unknown) => {
      calls.push(entry);
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
  }
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          if (sql.includes("DELETE FROM signup_tokens"))
            throw new Error(`R2 operation failed ${canary}`);
          if (sql.startsWith("UPDATE steam_news_takedowns"))
            throw new Error(`D1_ERROR: D1 DB is overloaded. ${canary}`);
          if (sql.startsWith("UPDATE publisher_news_takedowns")) {
            return {
              bind: () => ({
                async all() {
                  await new Promise((resolve) => setTimeout(resolve, 0));
                  return { results: [], meta: { rows_read: 3, rows_written: 1 } };
                },
              }),
            };
          }
          const statement = target.prepare(sql);
          if (!sql.startsWith("SELECT * FROM store_health")) return statement;
          return {
            bind: (...args: unknown[]) => {
              if (args[0] === "steam") throw new Error(`D1_ERROR: D1 DB is overloaded. ${canary}`);
              return statement.bind(...args);
            },
          };
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const queue = {
    send: async () => undefined,
    sendBatch: async () => undefined,
  } as unknown as Queue;
  const scheduledTime = Date.parse("2026-12-05T08:07:00Z");
  const controller = { cron: "7 * * * *", scheduledTime, noRetry() {} } as ScheduledController;
  await expect(
    worker.scheduled(controller, { ...env, DB: db, REFRESH_QUEUE: queue }),
  ).rejects.toThrow("scheduled jobs failed: prices, news_takedowns, signup_prune");

  const [summary] = calls
    .map(
      (entry) =>
        entry as {
          event?: string;
          jobs: { name: string; outcome: string; error_class?: string }[];
        },
    )
    .filter((entry) => entry?.event === "cron_summary");
  const rejected = summary.jobs
    .filter(({ outcome }) => outcome === "rejected")
    .map(({ name, error_class }) => [name, error_class]);
  expect(rejected).toEqual([
    ["prices", "d1_busy"],
    ["news_takedowns", "d1_busy"],
    ["signup_prune", "r2"],
  ]);
  expect(summary.jobs.find(({ name }) => name === "news_takedowns")).toMatchObject({
    d1_rows_read: 3,
    d1_rows_written: 1,
  });
  expect(
    calls.some((entry) => (entry as { event?: string })?.event === "price_schedule_failed"),
  ).toBe(true);
  // An Error stringifies to {}: spell out its message and cause so a logged one cannot hide.
  const logged = JSON.stringify(calls, (_key, value: unknown) =>
    value instanceof Error
      ? { name: value.name, message: value.message, cause: value.cause }
      : value,
  );
  expect(logged).not.toContain("ZZ-CANARY");
  expect(logged).not.toContain("secret");
});

it("waits until after the first UTC hour to archive December 31 on staging", async () => {
  const { sent, tick, archives } = stagingSchedule();
  for (const [at, day] of [
    ["2027-01-01T00:07:00Z", "2026-12-30"],
    ["2027-01-01T01:07:00Z", "2026-12-31"],
  ]) {
    sent.length = 0;
    await tick(Date.parse(at));
    expect(archives()).toMatchObject([
      { store: "steam", day },
      { store: "xbox", day },
    ]);
  }
});
