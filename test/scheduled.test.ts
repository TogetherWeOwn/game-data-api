import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import worker, { type WorkerEnv } from "../src/index";
import { HOUR_MS } from "../src/prices/engine";
import { admin, migrate } from "./helpers";

beforeAll(migrate);

it("lets every hourly job finish when one fails, then reports the failure", async () => {
  const sent: unknown[] = [];
  // Sends settle a little later, so a handler that stopped waiting at the first failure would miss them.
  const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 20));
  const queue = {
    send: async (body: unknown) => { await later(undefined); sent.push(body); },
    sendBatch: async (batch: { body: unknown }[]) => { await later(undefined); sent.push(...batch.map((message) => message.body)); },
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
  await expect(worker.scheduled(controller, { ...env, DB: db, REFRESH_QUEUE: queue } as WorkerEnv))
    .rejects.toThrow("scheduled jobs failed: signup_prune");
  // The Global hourly message went out, carrying the hour it was queued for.
  expect(sent).toContainEqual({ kind: "global.hourly", hour: Math.floor(scheduledTime / HOUR_MS) * HOUR_MS });
  expect(await (await admin("/v1/catalog/mappings/status")).json()).toEqual({
    computed_at: new Date(scheduledTime).toISOString(), stores: [],
  });
});
