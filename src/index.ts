import { scheduleMapDecisions } from "./catalog/mapdecide";
import { cronErrorClass, withinCronBudget, type CronErrorClass } from "./cron-error";
import { schedulePriceAlerts } from "./alerts/outbox";
import { routes } from "./api";
import { scheduleIgdbDump } from "./catalog/dump";
import { scheduleCatalogRefresh } from "./catalog/refresh";
import { snapshotMappingStatus } from "./catalog/mapstatus";
import { countD1Usage } from "./d1-usage";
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
import { observePrices, writePriceFreshness } from "./prices/overview";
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

function withDb(env: WorkerEnv, db: D1Database): WorkerEnv {
  return new Proxy(env, {
    get: (target, key) => (key === "DB" ? db : Reflect.get(target, key, target)),
  });
}

const PRICE_INPUT_WAIT_MS = 5_000;
const SALE_OBSERVATION_BUDGET_MS = 30_000;

async function priceScheduleInput<T>(pending: Promise<T>, name: string): Promise<T | null> {
  try {
    return await pending;
  } catch (error) {
    console.warn({
      event: "price_schedule_input_unavailable",
      input: name,
      error_class: cronErrorClass(error),
    });
    return null;
  }
}

export async function runScheduled(env: WorkerEnv, scheduledTime: number): Promise<void> {
  const started = performance.now();
  const sample = stagingPriceSample(env);
  const saleCounter = countD1Usage(env.DB);
  const saleAbort = new AbortController();
  const saleWindows = withinCronBudget(
    observeSaleWindows(saleCounter.db, scheduledTime, { signal: saleAbort.signal }),
    "sale_windows",
    SALE_OBSERVATION_BUDGET_MS,
  ).catch((error: unknown) => {
    if (cronErrorClass(error) === "timeout") saleAbort.abort(error);
    throw error;
  });
  const freshnessCounter = countD1Usage(env.DB);
  const prices = withinCronBudget(
    observePrices(freshnessCounter.db, scheduledTime),
    "price_freshness",
    PRICE_INPUT_WAIT_MS,
  );
  const jobs = [
    ["sale_windows", () => saleWindows],
    [
      "prices",
      async (env: WorkerEnv) => {
        const [, observation] = await Promise.all([
          priceScheduleInput(
            withinCronBudget(saleWindows, "sale_windows", PRICE_INPUT_WAIT_MS),
            "sale_windows",
          ),
          sample ? null : priceScheduleInput(prices, "price_freshness"),
        ]);
        if (sample) return scheduleStagingPrices(env, sample, scheduledTime);
        return runScheduler(env, scheduledTime, observation?.snapshot ?? null);
      },
    ],
    [
      "price_freshness",
      async () => {
        const { snapshot } = await prices;
        const writeAbort = new AbortController();
        return withinCronBudget(
          writePriceFreshness(env.DATA, snapshot, writeAbort.signal),
          "price_freshness_write",
          PRICE_INPUT_WAIT_MS,
          writeAbort,
        );
      },
    ],
    ["price_alerts", (env: WorkerEnv) => schedulePriceAlerts(env, scheduledTime)],
    [
      "news_takedowns",
      async (env: WorkerEnv) => {
        const escalations = [
          escalateTakedowns(env.DB, scheduledTime),
          escalatePublisherTakedowns(env.DB, scheduledTime),
        ];
        try {
          await Promise.all(escalations);
        } catch (error) {
          await Promise.allSettled(escalations);
          throw error;
        }
      },
    ],
    ...(!sample
      ? ([
          ["catalog", (env: WorkerEnv) => scheduleCatalogRefresh(env, scheduledTime)],
          ["subscriptions", (env: WorkerEnv) => scheduleSubscriptions(env, scheduledTime)],
          ["global", (env: WorkerEnv) => scheduleGlobal(env, scheduledTime)],
          ["igdb_dump", (env: WorkerEnv) => scheduleIgdbDump(env, scheduledTime)],
        ] as const)
      : []),
    ["signup_prune", (env: WorkerEnv) => pruneSignupTokens(env.DB, scheduledTime)],
    ["signup_opening_tracking", (env: WorkerEnv) => markOpeningSignupTracking(env.DB, Date.now())],
    ...(!sample
      ? ([["map_decisions", (env: WorkerEnv) => scheduleMapDecisions(env)]] as const)
      : []),
    // The paged coverage scan reads ~1M rows; inside D1's ten-second load window of the store-wide reads
    // of sale_windows (or of their failure) it overloads D1. Both wait out sale_windows; the scan then
    // waits out the window too, unless sale_windows read too little to matter.
    [
      "mapping_status",
      async (env: WorkerEnv) => {
        const observed = await saleWindows.catch((error: unknown) => {
          // A timed-out D1 read can still be active. Wait for the next cron before starting the scan.
          if (saleAbort.signal.aborted) throw error;
          return undefined;
        });
        if (observed === undefined || observed.d1_rows_read >= PACE_AFTER_ROWS)
          await new Promise((resolve) => setTimeout(resolve, D1_LOAD_WINDOW_MS));
        return snapshotMappingStatus(env, scheduledTime);
      },
    ],
    ["endpoint_status", (env: WorkerEnv) => refreshEndpointStatus(env, scheduledTime, routes)],
  ] as const;
  const timings = await Promise.all(
    jobs.map(async ([name, run]) => {
      const jobStarted = performance.now();
      const counter =
        name === "sale_windows"
          ? saleCounter
          : name === "price_freshness"
            ? freshnessCounter
            : countD1Usage(env.DB);
      const jobEnv = withDb(env, counter.db);
      let usage:
        | Awaited<ReturnType<typeof snapshotMappingStatus | typeof observeSaleWindows>>
        | Awaited<ReturnType<typeof writePriceFreshness>>
        | undefined;
      let outcome: "fulfilled" | "rejected" = "fulfilled";
      let errorClass: CronErrorClass | undefined;
      try {
        if (name === "mapping_status") usage = await run(jobEnv);
        else if (name === "price_freshness") usage = await run();
        else if (name === "sale_windows") usage = await run();
        else await run(jobEnv);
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
        ...counter.usage(),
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
