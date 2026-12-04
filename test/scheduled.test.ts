import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker, { type WorkerEnv } from "../src/index";
import { HOUR_MS } from "../src/prices/engine";
import { admin, migrate } from "./helpers";

beforeAll(migrate);

it("reports one slow job and a separate failed job after all hourly jobs finish", async ({ onTestFinished }) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  onTestFinished(() => { log.mockRestore(); });

  const sent: unknown[] = [];
  const queue = {
    send: async (body: unknown) => { sent.push(body); },
    sendBatch: async (batch: { body: { kind: string } }[]) => {
      if (batch.some(({ body }) => body.kind === "global.hourly")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      sent.push(...batch.map(({ body }) => body));
    },
  } as unknown as Queue;
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          if (sql.includes("DELETE FROM signup_tokens")) throw new Error("prune failed");
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
  const scheduledTime = Date.parse("2026-12-03T20:07:00Z");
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
  }) as R2Bucket;
  await expect(worker.scheduled(controller, { ...env, DB: db, DATA: data, REFRESH_QUEUE: queue } as WorkerEnv))
    .rejects.toThrow("scheduled jobs failed: signup_prune");

  expect(listedPrefixes).not.toContain("exports/v1/files/");
  expect(sent).toContainEqual({ kind: "global.hourly", hour: Math.floor(scheduledTime / HOUR_MS) * HOUR_MS });
  expect(await (await admin("/v1/catalog/mappings/status")).json()).toEqual({
    computed_at: new Date(scheduledTime).toISOString(), stores: [],
  });

  const summaries = log.mock.calls.map(([entry]) => entry).filter((entry) => entry?.event === "cron_summary");
  expect(summaries).toHaveLength(1);
  const [summary] = summaries;
  expect(summary).toMatchObject({ scheduled_time: scheduledTime, build: env.BUILD_COMMIT });
  expect(summary.jobs.map(({ name, outcome }: { name: string; outcome: string }) => [name, outcome])).toEqual([
    ["prices", "fulfilled"],
    ["price_freshness", "fulfilled"],
    ["price_alerts", "fulfilled"],
    ["news_takedowns", "fulfilled"],
    ["catalog", "fulfilled"],
    ["subscriptions", "fulfilled"],
    ["global", "fulfilled"],
    ["igdb_dump", "fulfilled"],
    ["signup_prune", "rejected"],
    ["map_decisions", "fulfilled"],
    ["mapping_status", "fulfilled"],
    ["endpoint_status", "fulfilled"],
  ]);
  for (const { wall_ms } of summary.jobs) {
    expect(wall_ms).toBeGreaterThanOrEqual(0);
    expect(wall_ms).toBeLessThanOrEqual(summary.wall_ms);
  }
  expect(summary.jobs.find(({ name }: { name: string }) => name === "global").wall_ms).toBeGreaterThanOrEqual(90);
  expect(summary.jobs.find(({ name }: { name: string }) => name === "mapping_status")).toMatchObject({
    d1_rows_read: expect.any(Number), r2_heads: 1, r2_puts: 1,
  });
  expect(JSON.stringify(summary)).not.toContain("prune failed");
});
