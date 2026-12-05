import { scheduleMapDecisions } from "./catalog/mapdecide";
import { schedulePriceAlerts } from "./alerts/outbox";
import { routes } from "./api";
import { scheduleIgdbDump } from "./catalog/dump";
import { scheduleCatalogRefresh } from "./catalog/refresh";
import { snapshotMappingStatus } from "./catalog/mapstatus";
import type { WorkerEnv } from "./env";
import { escalateTakedowns } from "./news/takedowns";
import { escalatePublisherTakedowns } from "./news/publisher-takedowns";
import { scheduleGlobal } from "./global/schedule";
import { snapshotPriceFreshness } from "./prices/overview";
import { runScheduler } from "./prices/scheduler";
import { handleQueue } from "./queue";
import { handleNewsQueue, NEWS_CRON, scheduleNews } from "./news/queue";
import { Router } from "./routes";
import { pruneSignupTokens } from "./signup";
import { refreshEndpointStatus } from "./status/metrics";
import { scheduleSubscriptions } from "./subscriptions/refresh";

export type { WorkerEnv } from "./env";
export { IgdbImageMirror } from "./images/mirror";
export { AccountLimiter } from "./limiter";

export const router = new Router(routes);

/**
 * Every hourly job runs to completion even when another fails, so one failing job never cuts the
 * others' queue sends short; the failures are reported together once all have settled.
 */
export async function runScheduled(env: WorkerEnv, scheduledTime: number): Promise<void> {
  const started = performance.now();
  const jobs = [
    ["prices", () => runScheduler(env, scheduledTime)],
    ["price_freshness", () => snapshotPriceFreshness(env, scheduledTime)],
    ["price_alerts", () => schedulePriceAlerts(env, scheduledTime)],
    ["news_takedowns", () => Promise.all([escalateTakedowns(env.DB, scheduledTime), escalatePublisherTakedowns(env.DB, scheduledTime)])],
    ["catalog", () => scheduleCatalogRefresh(env, scheduledTime)],
    ["subscriptions", () => scheduleSubscriptions(env, scheduledTime)],
    ["global", () => scheduleGlobal(env, scheduledTime)],
    ["igdb_dump", () => scheduleIgdbDump(env, scheduledTime)],
    ["signup_prune", () => pruneSignupTokens(env.DB, scheduledTime)],
    ["map_decisions", () => scheduleMapDecisions(env)],
    ["mapping_status", () => snapshotMappingStatus(env, scheduledTime)],
    ["endpoint_status", () => refreshEndpointStatus(env, scheduledTime, routes)],
  ] as const;
  const timings = await Promise.all(jobs.map(async ([name, run]) => {
    const jobStarted = performance.now();
    let usage: Awaited<ReturnType<typeof snapshotMappingStatus>> | undefined;
    let outcome: "fulfilled" | "rejected" = "fulfilled";
    try {
      if (name === "mapping_status") usage = await run();
      else await run();
    } catch {
      // Exception text can carry fragments of stored or upstream data.
      outcome = "rejected";
    }
    return { name, outcome, wall_ms: performance.now() - jobStarted, ...usage };
  }));
  console.log({
    event: "cron_summary",
    scheduled_time: scheduledTime,
    build: env.BUILD_COMMIT,
    wall_ms: performance.now() - started,
    jobs: timings,
  });
  const failed = timings.filter(({ outcome }) => outcome === "rejected").map(({ name }) => name);
  if (failed.length > 0) throw new Error(`scheduled jobs failed: ${failed.join(", ")}`);
}

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return router.handle(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: WorkerEnv): Promise<void> {
    if (controller.cron === NEWS_CRON) await scheduleNews(env, controller.scheduledTime);
    else await runScheduled(env, controller.scheduledTime);
  },

  async queue(batch: MessageBatch<unknown>, env: WorkerEnv): Promise<void> {
    if (batch.queue?.endsWith("-news")) await handleNewsQueue(batch, env);
    else await handleQueue(batch, env);
  },
} satisfies ExportedHandler<WorkerEnv>;
