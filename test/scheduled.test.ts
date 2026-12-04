import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker, { type WorkerEnv } from "../src/index";
import { HOUR_MS } from "../src/prices/engine";
import { migrate } from "./helpers";

beforeAll(migrate);

it("logs the slow and failed jobs in one summary after all hourly jobs finish", async () => {
  const sent: unknown[] = [];
  // Hold Global's queue batch past the signup failure.
  const queue = {
    send: async (body: unknown) => { sent.push(body); },
    sendBatch: async (batch: { body: { kind: string } }[]) => {
      if (batch.some(({ body }) => body.kind === "global.hourly")) {
        await new Promise<void>((resolve) => setTimeout(resolve, 80));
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
  const summaries = vi.spyOn(console, "info");
  try {
    await expect(worker.scheduled(controller, { ...env, DB: db, REFRESH_QUEUE: queue } as WorkerEnv))
      .rejects.toThrow("scheduled jobs failed: signup_prune");
    expect(sent).toContainEqual({ kind: "global.hourly", hour: Math.floor(scheduledTime / HOUR_MS) * HOUR_MS });
    const logs = summaries.mock.calls.flat().filter((arg) => arg?.event === "cron_jobs_timing");
    expect(logs).toHaveLength(1);
    const [summary] = logs;
    expect(summary).toEqual({
      event: "cron_jobs_timing",
      scheduled_time_ms: scheduledTime,
      elapsed_ms: expect.any(Number),
      jobs: Object.fromEntries([
        "prices", "price_freshness", "price_alerts", "catalog", "global", "igdb_dump",
        "signup_prune", "map_decisions", "endpoint_status", "export_prune",
      ].map((name) => [name, {
        elapsed_ms: expect.any(Number),
        outcome: name === "signup_prune" ? "rejected" : "fulfilled",
      }])),
    });
    expect(summary.jobs.global.elapsed_ms).toBeGreaterThanOrEqual(75);
    expect(summary.jobs.global.elapsed_ms).toBeGreaterThan(summary.jobs.signup_prune.elapsed_ms);
    expect(summary.elapsed_ms).toBeGreaterThanOrEqual(summary.jobs.global.elapsed_ms);
  } finally {
    summaries.mockRestore();
  }
});
