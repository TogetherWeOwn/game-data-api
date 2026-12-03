import { CATALOG_REFRESH, runCatalogRefresh } from "./catalog/refresh";
import type { WorkerEnv } from "./env";
import { GLOBAL_HOURLY, runHourly } from "./global/hourly";
import { GLOBAL_SAMPLE, GLOBAL_SLOT, planSlot, sampleChunk, type SampleMessage, type SlotMessage } from "./global/sampler";
import { steamFetch, type Fetch } from "./global/steam";
import { archiveDay } from "./prices/archive";
import { adapterFor } from "./prices/engine";
import { defaultFetcher, refreshBucket, type Fetcher } from "./prices/refresh";
import { seedSteamTopList } from "./prices/seed";
import type { PriceArchiveMessage, PriceRefreshMessage, PriceSeedMessage } from "./prices/types";

export interface QueueDeps {
  fetcher: Fetcher;
  now: () => number;
  /** Steam Web API reads for Global popularity. */
  steamFetch?: Fetch;
  igdbFetch?: typeof fetch;
}

const globalDeps = (deps: QueueDeps) => ({
  steamFetch: deps.steamFetch ?? steamFetch,
  igdbFetch: deps.igdbFetch ?? fetch,
  now: deps.now,
});

type Handler = (body: never, env: WorkerEnv, deps: QueueDeps) => Promise<unknown>;

/**
 * Every REFRESH_QUEUE message is `{ kind, ... }`. Add a feature's jobs as one entry here.
 * Handlers must be idempotent: Queues delivers at least once.
 */
const HANDLERS: Record<string, Handler> = {
  [CATALOG_REFRESH]: (_body, env) => runCatalogRefresh(env),
  "price.refresh": async (body: PriceRefreshMessage, env, deps) => {
    const adapter = adapterFor(body.store);
    if (adapter?.mode !== "batch") {
      throw new Error(`No batch adapter for store ${body.store}`);
    }
    return refreshBucket(env, adapter, body, deps.fetcher, deps.now);
  },
  "price.seed": async (body: PriceSeedMessage, env, deps) => {
    if (body.store !== "steam") {
      throw new Error(`No seed for store ${body.store}`);
    }
    return seedSteamTopList(env, body, deps.fetcher, deps.now);
  },
  "price.archive": async (body: PriceArchiveMessage, env) => archiveDay(env, body.store, body.day),
  [GLOBAL_SLOT]: (body: SlotMessage, env, deps) => planSlot(env, body, deps.now()),
  [GLOBAL_SAMPLE]: (body: SampleMessage, env, deps) => sampleChunk(env, body, globalDeps(deps)),
  [GLOBAL_HOURLY]: (_body, env, deps) => runHourly(env, globalDeps(deps)),
};

const RETRY_DELAY_SECONDS = 120;

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: WorkerEnv,
  deps: QueueDeps = { fetcher: defaultFetcher, now: Date.now },
): Promise<void> {
  // Sequential on purpose: one store request at a time per consumer keeps us polite to stores.
  for (const message of batch.messages) {
    const kind = (message.body as { kind?: unknown } | null)?.kind;
    const handler = typeof kind === "string" && Object.hasOwn(HANDLERS, kind) ? HANDLERS[kind] : undefined;
    if (handler === undefined) {
      console.error({ event: "queue_unknown_kind", kind: String(kind), id: message.id });
      message.ack();
      continue;
    }
    try {
      const outcome = await handler(message.body as never, env, deps);
      console.log({ event: "queue_done", kind, attempts: message.attempts, outcome });
      message.ack();
    } catch (error) {
      console.error({
        event: "queue_failed",
        kind,
        attempts: message.attempts,
        error: error instanceof Error ? error.message : String(error),
      });
      // Jittered so an hourly burst that failed together does not retry together.
      message.retry({
        delaySeconds: RETRY_DELAY_SECONDS * message.attempts + Math.floor(Math.random() * RETRY_DELAY_SECONDS),
      });
    }
  }
}
