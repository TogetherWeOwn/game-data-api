import { MAP_DECIDE, runMapDecisions } from "./catalog/mapdecide";
import { IGDB_DUMP, runIgdbDump } from "./catalog/dump";
import { CATALOG_REFRESH, runCatalogRefresh } from "./catalog/refresh";
import type { WorkerEnv } from "./env";
import { buildExport, EXPORT_JOB } from "./exports/storage";
import { GLOBAL_HOURLY, runHourly, type HourlyMessage } from "./global/hourly";
import { GLOBAL_SAMPLE, GLOBAL_SLOT, planSlot, sampleChunk, type SampleMessage, type SlotMessage } from "./global/sampler";
import { steamFetch, type Fetch } from "./global/steam";
import { archiveDay } from "./prices/archive";
import { adapterFor } from "./prices/engine";
import { getStoreHealth } from "./prices/health";
import { canaryGateOpen, defaultEntryFetcher, refreshListingEntry, runCanary, type EntryFetcher, type ListingOutcome } from "./prices/listing";
import { defaultFetcher, refreshBucket, type Fetcher } from "./prices/refresh";
import { seedSteamTopList } from "./prices/seed";
import type {
  PriceArchiveMessage,
  PriceCanaryMessage,
  PriceDetailMessage,
  PriceListingMessage,
  PriceRefreshMessage,
  PriceSeedMessage,
  PriceSlugsMessage,
  StoreAdapter,
} from "./prices/types";
import { defaultSlugFetcher, readSlugRedirects, type SlugFetcher } from "./prices/slugs";
import { seedXboxFromSitemaps } from "./stores/xbox/seed";

export interface QueueDeps {
  fetcher: Fetcher;
  now: () => number;
  /** Steam Web API reads for Global popularity. */
  steamFetch?: Fetch;
  igdbFetch?: typeof fetch;
  /** Listing, HOT and canary reads send plan entries (method, headers, body); defaults to a real fetch. */
  fetchEntry?: EntryFetcher;
  /** Slug redirect reads (src/prices/slugs.ts); defaults to a real fetch. */
  fetchSlug?: SlugFetcher;
  /** Lets the batch start its next PSN detail read while this one persists its result. */
  onListingReadComplete?: () => void;
}

/** Logged outcome of a listing read: counters only, never plan entries (headers, bodies). */
function counts({ next, details, ...rest }: ListingOutcome) {
  return { ...rest, next: next.length, details: details.length };
}

/**
 * One sweep page or detail read. A page queued while the gate was open (or redelivered) is
 * dropped if the gate has closed since: a late canary failure must stop the sweep it started.
 */
async function sweepEntry(body: PriceListingMessage | PriceDetailMessage, env: WorkerEnv, deps: QueueDeps) {
  const adapter = directAdapter(body.store);
  const [gateOpen, health] = await Promise.all([
    canaryGateOpen(env.DB, adapter),
    deps.onListingReadComplete === undefined ? undefined : getStoreHealth(env.DB, adapter.store),
  ]);
  if (!gateOpen) {
    return { result: "skipped_canary_gate" };
  }
  return counts(await refreshListingEntry(env, adapter, body, deps.fetchEntry ?? defaultEntryFetcher, deps.now, {
    requireOpenGate: true,
    onReadComplete: deps.onListingReadComplete,
    health,
  }));
}

/** Queue work for stores the Worker reads itself; home-line stores go through their collector. */
function directAdapter(store: string): StoreAdapter {
  const adapter = adapterFor(store);
  if (adapter === null || adapter.fetchStep !== "direct") {
    throw new Error(`No Worker-read adapter for store ${store}`);
  }
  return adapter;
}

const globalDeps = (deps: QueueDeps) => ({
  steamFetch: deps.steamFetch ?? steamFetch,
  // Workers' fetch throws "Illegal invocation" when called as a method of another object.
  igdbFetch: deps.igdbFetch ?? ((input, init) => fetch(input, init)),
  now: deps.now,
});

type Handler = (body: never, env: WorkerEnv, deps: QueueDeps) => Promise<unknown>;

/**
 * Every REFRESH_QUEUE message is `{ kind, ... }`. Add a feature's jobs as one entry here.
 * Handlers must be idempotent: Queues delivers at least once.
 */
const HANDLERS: Record<string, Handler> = {
  [CATALOG_REFRESH]: (_body, env) => runCatalogRefresh(env),
  [IGDB_DUMP]: (_body, env) => runIgdbDump(env),
  [MAP_DECIDE]: (_body, env, deps) => runMapDecisions(env, deps.now()),
  [EXPORT_JOB]: (body: { dataset?: unknown }, env, deps) => buildExport(env, body.dataset, deps.now()),
  "price.refresh": async (body: PriceRefreshMessage, env, deps) => {
    const adapter = adapterFor(body.store);
    if (adapter?.mode !== "batch") {
      throw new Error(`No batch adapter for store ${body.store}`);
    }
    // A refresh queued before the store had a canary (or redelivered since) waits for the gate too.
    if (!(await canaryGateOpen(env.DB, adapter))) {
      return { result: "skipped_canary_gate" };
    }
    return refreshBucket(env, adapter, body, deps.fetcher, deps.now, { requireOpenGate: true });
  },
  "price.seed": async (body: PriceSeedMessage, env, deps) => {
    if (body.store === "steam") {
      return seedSteamTopList(env, body, deps.fetcher, deps.now);
    }
    if (body.store === "xbox") {
      return seedXboxFromSitemaps(env, deps.fetcher, deps.now);
    }
    throw new Error(`No seed for store ${body.store}`);
  },
  "price.listing": async (body: PriceListingMessage, env, deps) => sweepEntry(body, env, deps),
  "price.detail": async (body: PriceDetailMessage, env, deps) => sweepEntry(body, env, deps),
  "price.canary": async (body: PriceCanaryMessage, env, deps) =>
    runCanary(env, directAdapter(body.store), body, deps.fetchEntry ?? defaultEntryFetcher, deps.now),
  "price.archive": async (body: PriceArchiveMessage, env) => archiveDay(env, body.store, body.day),
  "price.slugs": async (body: PriceSlugsMessage, env, deps) =>
    readSlugRedirects(env, directAdapter(body.store), body, deps.fetchSlug ?? defaultSlugFetcher, deps.now),
  [GLOBAL_SLOT]: (body: SlotMessage, env, deps) => planSlot(env, body, deps.now()),
  [GLOBAL_SAMPLE]: (body: SampleMessage, env, deps) => sampleChunk(env, body, globalDeps(deps)),
  [GLOBAL_HOURLY]: (body: Partial<HourlyMessage>, env, deps) => runHourly(env, globalDeps(deps), body),
};

const RETRY_DELAY_SECONDS = 120;
const MAX_PENDING_PSN_DETAILS = 4;

async function handleMessage(message: Message<unknown>, env: WorkerEnv, deps: QueueDeps) {
  const kind = (message.body as { kind?: unknown } | null)?.kind;
  const handler = typeof kind === "string" && Object.hasOwn(HANDLERS, kind) ? HANDLERS[kind] : undefined;
  if (handler === undefined) {
    console.error({ event: "queue_unknown_kind", kind: String(kind), id: message.id });
    message.ack();
    return;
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

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: WorkerEnv,
  deps: QueueDeps = { fetcher: defaultFetcher, now: Date.now },
): Promise<void> {
  // Keep the upstream reads sequential. For PSN detail runs, let the next read overlap the
  // current read's R2 and D1 writes. Other jobs wait for those writes before they start.
  const pending: Promise<void>[] = [];
  for (const message of batch.messages) {
    const body = message.body as { kind?: unknown; store?: unknown } | null;
    if (body?.kind !== "price.detail" || body.store !== "psn") {
      await Promise.all(pending);
      pending.length = 0;
      await handleMessage(message, env, deps);
      continue;
    }
    if (pending.length >= MAX_PENDING_PSN_DETAILS) await pending.shift();
    const read = Promise.withResolvers<void>();
    const finished = handleMessage(message, env, { ...deps, onListingReadComplete: read.resolve });
    pending.push(finished);
    await Promise.race([read.promise, finished]);
  }
  await Promise.all(pending);
}
