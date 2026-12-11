import { scheduleMapDecisions } from "./catalog/mapdecide";
import { cronErrorClass, type CronErrorClass } from "./cron-error";
import { schedulePriceAlerts } from "./alerts/outbox";
import { routes } from "./api";
import { scheduleIgdbDump } from "./catalog/dump";
import { scheduleCatalogRefresh } from "./catalog/refresh";
import { snapshotMappingStatus } from "./catalog/mapstatus";
import { stagingPriceSample, type WorkerEnv } from "./env";
import { recoverNewsWebhooks } from "./news-webhooks/outbox";
import { escalateTakedowns } from "./news/takedowns";
import { escalatePublisherTakedowns } from "./news/publisher-takedowns";
import { scheduleGlobal } from "./global/schedule";
import {
  D1_LOAD_WINDOW_MS,
  isHalfHourSample,
  observeSaleWindows,
  PACE_AFTER_ROWS,
} from "./prices/observed-sale";
import { snapshotPriceFreshness } from "./prices/overview";
import { runScheduler } from "./prices/scheduler";
import { scheduleStagingPrices } from "./prices/staging";
import { handleQueue } from "./queue";
import { handleNewsQueue, NEWS_CRON, scheduleNews } from "./news/queue";
import { Router } from "./routes";
import { markOpeningSignupTracking, pruneSignupTokens } from "./signup";
import { refreshEndpointStatus } from "./status/metrics";
import { scheduleSubscriptions } from "./subscriptions/refresh";

export type { WorkerEnv } from "./env";
export { IgdbImageMirror } from "./images/mirror";
export { AccountLimiter } from "./limiter";

export const router = new Router(routes);

export async function runScheduled(env: WorkerEnv, scheduledTime: number): Promise<void> {
  const started = performance.now();
  const sample = stagingPriceSample(env);
  const saleWindows = observeSaleWindows(env.DB, scheduledTime);
  const jobs = [
    ["sale_windows", () => saleWindows],
    [
      "prices",
      async () => {
        await saleWindows.catch(() => undefined);
        return sample
          ? scheduleStagingPrices(env, sample, scheduledTime)
          : runScheduler(env, scheduledTime);
      },
    ],
    ["price_freshness", () => snapshotPriceFreshness(env, scheduledTime)],
    ["price_alerts", () => schedulePriceAlerts(env, scheduledTime)],
    [
      "news_takedowns",
      () =>
        Promise.all([
          escalateTakedowns(env.DB, scheduledTime),
          escalatePublisherTakedowns(env.DB, scheduledTime),
        ]),
    ],
    ...(!sample
      ? ([
          ["catalog", () => scheduleCatalogRefresh(env, scheduledTime)],
          ["subscriptions", () => scheduleSubscriptions(env, scheduledTime)],
          ["global", () => scheduleGlobal(env, scheduledTime)],
          ["igdb_dump", () => scheduleIgdbDump(env, scheduledTime)],
        ] as const)
      : []),
    ["signup_prune", () => pruneSignupTokens(env.DB, scheduledTime)],
    ["signup_opening_tracking", () => markOpeningSignupTracking(env.DB, Date.now())],
    ...(!sample ? ([["map_decisions", () => scheduleMapDecisions(env)]] as const) : []),
    // The paged coverage scan reads ~1M rows; inside D1's ten-second load window of the store-wide reads
    // of sale_windows (or of their failure) it overloads D1. Both wait out sale_windows; the scan then
    // waits out the window too, unless sale_windows read too little to matter.
    [
      "mapping_status",
      async () => {
        const observed = await saleWindows.catch(() => undefined);
        if (observed === undefined || observed.d1_rows_read >= PACE_AFTER_ROWS)
          await new Promise((resolve) => setTimeout(resolve, D1_LOAD_WINDOW_MS));
        return snapshotMappingStatus(env, scheduledTime);
      },
    ],
    ["endpoint_status", () => refreshEndpointStatus(env, scheduledTime, routes)],
  ] as const;
  const timings = await Promise.all(
    jobs.map(async ([name, run]) => {
      const jobStarted = performance.now();
      let usage:
        | Awaited<
            ReturnType<
              | typeof snapshotMappingStatus
              | typeof snapshotPriceFreshness
              | typeof observeSaleWindows
            >
          >
        | undefined;
      let outcome: "fulfilled" | "rejected" = "fulfilled";
      let errorClass: CronErrorClass | undefined;
      try {
        if (name === "mapping_status") usage = await run();
        else if (name === "price_freshness") usage = await run();
        else if (name === "sale_windows") usage = await run();
        else await run();
      } catch (error) {
        outcome = "rejected";
        errorClass = cronErrorClass(error);
      }
      return {
        name,
        outcome,
        ...(errorClass && { error_class: errorClass }),
        wall_ms: performance.now() - jobStarted,
        ...usage,
      };
    }),
  );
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
    if (controller.cron === NEWS_CRON) {
      const jobs = [
        ["news", scheduleNews(env, controller.scheduledTime)],
        ["news_webhooks", recoverNewsWebhooks(env, controller.scheduledTime)],
        ...(isHalfHourSample(controller.scheduledTime)
          ? ([
              [
                "sale_windows",
                observeSaleWindows(env.DB, controller.scheduledTime, { confirmOnly: true }),
              ],
            ] as const)
          : []),
      ] as const;
      const outcomes = await Promise.allSettled(jobs.map(([, result]) => result));
      const saleWindows = jobs.findIndex(([name]) => name === "sale_windows");
      const observed = outcomes[saleWindows];
      if (observed?.status === "fulfilled") {
        console.log({
          event: "sale_windows_confirm",
          scheduled_time: controller.scheduledTime,
          ...observed.value,
        });
      }
      const failed = jobs
        .filter((_, index) => outcomes[index].status === "rejected")
        .map(([name]) => name);
      if (failed.length > 0) throw new Error(`scheduled jobs failed: ${failed.join(", ")}`);
    } else {
      await runScheduled(env, controller.scheduledTime);
    }
  },

  async queue(batch: MessageBatch<unknown>, env: WorkerEnv): Promise<void> {
    if (batch.queue?.endsWith("-news")) await handleNewsQueue(batch, env);
    else await handleQueue(batch, env);
  },
} satisfies ExportedHandler<WorkerEnv>;
