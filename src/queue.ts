import { MAP_DECIDE, runMapDecisions } from "./catalog/mapdecide";
import { ALERT_DELIVER } from "./alerts/outbox";
import { handleAlertMessage } from "./alerts/queue";
import { handleNewsWebhookMessage } from "./news-webhooks/delivery";
import { NEWS_DELIVER } from "./news-webhooks/outbox";
import { IGDB_DUMP, runIgdbDump } from "./catalog/dump";
import { CATALOG_REFRESH, runCatalogRefresh } from "./catalog/refresh";
import { stagingPriceSample, type WorkerEnv } from "./env";
import { buildExport, EXPORT_JOB } from "./exports/storage";
import { GLOBAL_HOURLY, runHourly, type HourlyMessage } from "./global/hourly";
import {
  GLOBAL_SAMPLE,
  GLOBAL_SLOT,
  planSlot,
  sampleChunk,
  type SampleMessage,
  type SlotMessage,
} from "./global/sampler";
import { steamFetch, type Fetch } from "./global/steam";
import { archiveDay } from "./prices/archive";
import { adapterFor } from "./prices/engine";
import { getStoreHealth, isBackingOff, storeHealthQuery, type StoreHealth } from "./prices/health";
import { isSteamOpeningRefresh, STEAM_OPENING_BUCKET, steamOpeningRetryDelay } from "./prices/heat";
import {
  canaryGateOpen,
  canaryStateQuery,
  defaultEntryFetcher,
  refreshListingEntry,
  runCanary,
  type CanaryState,
  type EntryAuthorizer,
  type EntryFetcher,
  type ListingOutcome,
} from "./prices/listing";
import {
  collectRefreshDays,
  defaultFetcher,
  refreshBucket,
  type Fetcher,
  type RecordRefreshDay,
} from "./prices/refresh";
import { dispatchListings, LISTING_DISPATCH } from "./prices/listing-dispatch";
import { heldPagesRefused, holdPage, isHeldPage } from "./prices/page-hold";
import { seedSteamTopList } from "./prices/seed";
import { allowsStagingJob } from "./prices/staging";
import type {
  PriceArchiveMessage,
  PriceCanaryMessage,
  PriceDetailMessage,
  PriceGogHotMessage,
  PriceListingMessage,
  PriceRefreshMessage,
  PriceSeedMessage,
  PriceSlugsMessage,
  StoreAdapter,
} from "./prices/types";
import { defaultSlugFetcher, readSlugRedirects, type SlugFetcher } from "./prices/slugs";
import { eshopCheckKeys } from "./stores/eshop/adapter";
import { fanaticalEntryAuthorizer } from "./stores/fanatical/adapter";
import { seedXboxFromSitemaps } from "./stores/xbox/seed";
import { refreshGogHot } from "./stores/gog/pilot";
import {
  canStartPsnRead,
  claimPsnRead,
  deferChargedPsnRead,
  deferPsnRead,
  drainPendingPsnRefunds,
  finishPsnRead,
  isPsnDetailConfirmed,
  psnDetailDailyCap,
  PsnRefundPendingError,
  recordUnissuedPsnRead,
  recoverPsnRead,
  releasePsnRead,
  rememberPendingPsnRefund,
  startPsnRead,
  type PsnReadClaim,
} from "./stores/psn/detail-budget";
import { refreshSubscriptions, SUBSCRIPTION_REFRESH } from "./subscriptions/refresh";

export interface QueueDeps {
  fetcher: Fetcher;
  now: () => number;
  steamFetch?: Fetch;
  igdbFetch?: typeof fetch;
  subscriptionFetch?: typeof fetch;
  fetchEntry?: EntryFetcher;
  fetchSlug?: SlugFetcher;
  psnDetailRead?: PsnDetailRead;
  recordDay?: RecordRefreshDay;
}

type QueueBatchDeps = QueueDeps & { authorizeFanaticalEntry: EntryAuthorizer };

function counts({ next, details, ...rest }: ListingOutcome) {
  return { ...rest, next: next.length, details: details.length };
}

function countGogUsCalls(
  fetchEntry: EntryFetcher,
  purpose: "game" | "canary" | "hot",
  scheduledAt: number,
): EntryFetcher {
  return (entry) => {
    console.log({ event: "gog_us_price_fetch", purpose, scheduledAt, key: entry.key });
    return fetchEntry(entry);
  };
}

interface PsnDetailRead {
  previous?: Promise<boolean>;
  started: () => void;
  passed: () => void;
}

async function readPsnGuard(db: D1Database) {
  const [canary, store] = await db.batch<CanaryState | StoreHealth>([
    canaryStateQuery(db, "psn"),
    storeHealthQuery(db, "psn"),
  ]);
  return {
    gateOpen: (canary.results[0] as CanaryState | undefined)?.enabled_at != null,
    health: (store.results[0] as StoreHealth | undefined) ?? null,
  };
}

async function enqueuePsnRefund(
  env: WorkerEnv,
  body: PriceDetailMessage,
  claim: { claimId: string; startedAt: number; claimUntil: number },
): Promise<boolean> {
  const charged = { status: "read" as const, ...claim };
  if (!env.REFRESH_QUEUE) {
    rememberPendingPsnRefund(env.DB, body, charged);
    return false;
  }
  const send = () =>
    env.REFRESH_QUEUE.send(
      {
        ...body,
        refund: {
          claimId: claim.claimId,
          startedAt: claim.startedAt,
          claimUntil: claim.claimUntil,
        },
      },
      { delaySeconds: RETRY_DELAY_SECONDS },
    );
  try {
    await send().catch(() => send());
    return true;
  } catch {
    rememberPendingPsnRefund(env.DB, body, charged);
    return false;
  }
}

async function sweepEntry(
  body: PriceListingMessage | PriceDetailMessage,
  env: WorkerEnv,
  deps: QueueBatchDeps,
) {
  if (body.kind === "price.detail") {
    await drainPendingPsnRefunds(env.DB, deps.now());
    if (body.refund) {
      await deferChargedPsnRead(env.DB, body, { status: "read", ...body.refund }, deps.now());
      return { result: "skipped_deferred" };
    }
    if (body.store === "psn" && (await recoverPsnRead(env.DB, body, deps.now()))) {
      return { result: "skipped_deferred" };
    }
  }
  const adapter = directAdapter(body.store);
  const psn = deps.psnDetailRead;
  const fetchEntry = deps.fetchEntry ?? defaultEntryFetcher;
  if (!psn) {
    if (!(await canaryGateOpen(env.DB, adapter))) return { result: "skipped_canary_gate" };
    const options = {
      requireOpenGate: true,
      recordDay: deps.recordDay,
      ...(body.store === "fanatical" && { authorizeEntry: deps.authorizeFanaticalEntry }),
      ...(body.store === "eshop" && { crossCheckKeys: eshopCheckKeys(body.region) }),
    };
    if (
      body.kind === "price.listing" &&
      body.store === "gog" &&
      body.region === "us" &&
      body.entry.key.startsWith("gog:us:game:")
    ) {
      return counts(
        await refreshListingEntry(
          env,
          adapter,
          body,
          countGogUsCalls(fetchEntry, "game", body.sweepAt),
          deps.now,
          options,
        ),
      );
    }
    return counts(await refreshListingEntry(env, adapter, body, fetchEntry, deps.now, options));
  }
  const [previousPassed, prepared] = await Promise.all([
    psn.previous ?? true,
    readPsnGuard(env.DB),
  ]);
  const { gateOpen, health } = previousPassed ? prepared : await readPsnGuard(env.DB);
  if (!gateOpen) {
    if (body.kind === "price.detail") await deferPsnRead(env.DB, body, deps.now());
    return { result: "skipped_canary_gate" };
  }
  const cap = psnDetailDailyCap(env);
  if (body.kind === "price.detail" && cap === null && (await isPsnDetailConfirmed(env.DB, body))) {
    return { result: "skipped_covered" };
  }
  let claim: PsnReadClaim | undefined;
  if (body.kind === "price.detail" && (cap !== null || body.stagedAt !== undefined)) {
    const now = deps.now();
    if (isBackingOff(health, now)) {
      await deferPsnRead(env.DB, body, now);
      return { result: "skipped_deferred" };
    }
    if (cap !== null) {
      try {
        claim = await claimPsnRead(env.DB, body, deps.now, cap);
      } catch (error) {
        if (
          error instanceof PsnRefundPendingError &&
          (await enqueuePsnRefund(env, body, error.claim))
        ) {
          return { result: "skipped_deferred" };
        }
        throw error;
      }
      if (claim.status !== "read") return { result: `skipped_${claim.status}` };
    }
  }
  let finished = false;
  let authorized = false;
  let authorizationAttempted = false;
  let deferredAt: number | undefined;
  const mayStartRead = () => {
    if (claim?.status !== "read") return true;
    const now = deps.now();
    if (canStartPsnRead(claim, now)) return true;
    deferredAt = now;
    return false;
  };
  try {
    const outcome = await refreshListingEntry(
      env,
      adapter,
      body,
      (entry) => {
        psn.started();
        return fetchEntry(entry);
      },
      deps.now,
      {
        requireOpenGate: true,
        onReadComplete: psn.passed,
        health,
        recordDay: deps.recordDay,
        authorizeRead:
          claim?.status === "read"
            ? async () => {
                if (!mayStartRead() || claim?.status !== "read") return false;
                authorizationAttempted = true;
                try {
                  authorized = await startPsnRead(env.DB, body.entry.key, claim);
                } catch {
                  // This delivery never called the store, even if D1 committed the authorization.
                  deferredAt = deps.now();
                }
                return authorized;
              }
            : undefined,
        mayStartRead,
      },
    );
    if (body.kind === "price.detail" && claim?.status === "read" && deferredAt !== undefined) {
      try {
        await deferChargedPsnRead(env.DB, body, claim, deferredAt);
      } catch (error) {
        const enqueued = await enqueuePsnRefund(env, body, claim);
        if (authorizationAttempted) {
          // The lease may no longer be marked unstarted. Keep proof before retrying.
          await recordUnissuedPsnRead(env.DB, body, claim, deferredAt).catch(() => {});
        }
        if (enqueued) return { result: "skipped_deferred" };
        throw error;
      }
    }
    if (
      claim?.status === "read" &&
      (outcome.result === "written" || outcome.result === "unchanged")
    ) {
      await finishPsnRead(env.DB, body.entry.key, claim.startedAt, claim.claimId);
      finished = true;
    }
    return counts(outcome);
  } finally {
    // A read blocked before it starts still needs its receipt if the refund fails.
    if (claim?.status === "read" && authorized && !finished && deferredAt === undefined) {
      try {
        await releasePsnRead(env.DB, body.entry.key, claim);
      } catch {
        // Claim lease expires automatically; preserve the original read failure.
      }
    }
  }
}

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

type Handler = (body: never, env: WorkerEnv, deps: QueueBatchDeps) => Promise<unknown>;

class RetryAfter extends Error {
  constructor(
    message: string,
    readonly delaySeconds: number,
  ) {
    super(message);
  }
}

/** Handlers must be idempotent: Queues delivers at least once. */
const HANDLERS: Record<string, Handler> = {
  [CATALOG_REFRESH]: (_body, env) => runCatalogRefresh(env),
  [SUBSCRIPTION_REFRESH]: (body: Parameters<typeof refreshSubscriptions>[1], env, deps) =>
    refreshSubscriptions(env, body, deps.subscriptionFetch, deps.now),
  [IGDB_DUMP]: (_body, env) => runIgdbDump(env),
  [MAP_DECIDE]: (_body, env, deps) => runMapDecisions(env, deps.now()),
  [EXPORT_JOB]: (body: { dataset?: unknown }, env, deps) =>
    buildExport(env, body.dataset, deps.now()),
  "price.refresh": async (body: PriceRefreshMessage, env, deps) => {
    const adapter = adapterFor(body.store);
    if (adapter?.mode !== "batch") {
      throw new Error(`No batch adapter for store ${body.store}`);
    }
    if (!(await canaryGateOpen(env.DB, adapter))) {
      return { result: "skipped_canary_gate" };
    }
    if (
      body.store === "steam" &&
      body.bucket === STEAM_OPENING_BUCKET &&
      !isSteamOpeningRefresh(body)
    ) {
      console.error({ event: "steam_sale_opening_invalid" });
      return { result: "invalid_opening" };
    }
    const outcome = await refreshBucket(env, adapter, body, deps.fetcher, deps.now, {
      requireOpenGate: true,
      recordDay: deps.recordDay,
    });
    if (
      isSteamOpeningRefresh(body) &&
      (outcome.result === "blocked" || outcome.result === "skipped_backoff")
    ) {
      const health = await getStoreHealth(env.DB, adapter.store);
      const delaySeconds = steamOpeningRetryDelay(
        health?.blocked_until ?? null,
        deps.now(),
        Math.floor(Math.random() * 30_000),
      );
      if (delaySeconds !== null)
        throw new RetryAfter(`steam sale opening ${outcome.result}`, delaySeconds);
    }
    return outcome;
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
  "price.listing": async (body: PriceListingMessage, env, deps) => {
    if (isHeldPage(body) && (await heldPagesRefused(env.DB, body.store, deps.now())))
      return { result: "skipped_held_refusal" };
    return sweepEntry(body, env, deps);
  },
  "price.gog-hot": async (body: PriceGogHotMessage, env, deps) => ({
    scheduledAt: body.scheduledAt,
    replacesSweep: body.replacesSweep,
    ...(await refreshGogHot(
      env,
      body,
      countGogUsCalls(deps.fetchEntry ?? defaultEntryFetcher, "hot", body.scheduledAt),
      deps.now,
    )),
  }),
  "price.detail": async (body: PriceDetailMessage, env, deps) => sweepEntry(body, env, deps),
  [LISTING_DISPATCH]: (_body, env, deps) => dispatchListings(env, deps.now()),
  "price.canary": async (body: PriceCanaryMessage, env, deps) => {
    const fetchEntry = deps.fetchEntry ?? defaultEntryFetcher;
    const adapter = directAdapter(body.store);
    if (adapter.store !== "gog") return runCanary(env, adapter, body, fetchEntry, deps.now);
    return {
      store: body.store,
      scheduledAt: body.scheduledAt,
      ...(await runCanary(
        env,
        adapter,
        body,
        countGogUsCalls(fetchEntry, "canary", body.scheduledAt),
        deps.now,
      )),
    };
  },
  "price.archive": async (body: PriceArchiveMessage, env) => archiveDay(env, body.store, body.day),
  "price.slugs": async (body: PriceSlugsMessage, env, deps) =>
    readSlugRedirects(
      env,
      directAdapter(body.store),
      body,
      deps.fetchSlug ?? defaultSlugFetcher,
      deps.now,
    ),
  [GLOBAL_SLOT]: (body: SlotMessage, env, deps) => planSlot(env, body, deps.now()),
  [GLOBAL_SAMPLE]: (body: SampleMessage, env, deps) => sampleChunk(env, body, globalDeps(deps)),
  [GLOBAL_HOURLY]: (body: Partial<HourlyMessage>, env, deps) =>
    runHourly(env, globalDeps(deps), body),
};

const RETRY_DELAY_SECONDS = 120;
const MAX_PENDING_PSN_DETAILS = 6;
const UNCHANGED_PRICE_LOG_RATE = 0.1;

function isRoutineCompletion(kind: unknown, attempts: number, outcome: unknown): boolean {
  return (
    attempts === 1 &&
    (kind === "price.refresh" || kind === "price.listing" || kind === "price.detail") &&
    outcome !== null &&
    typeof outcome === "object" &&
    "result" in outcome &&
    outcome.result === "unchanged" &&
    "rejected" in outcome &&
    outcome.rejected === 0
  );
}

function isSkippedPage(body: unknown, outcome: unknown): body is PriceListingMessage {
  const page = body as PriceListingMessage;
  return (
    page.kind === "price.listing" &&
    !page.first &&
    !isHeldPage(page) &&
    (outcome as { result?: unknown }).result === "skipped_backoff"
  );
}

async function handleMessage(message: Message<unknown>, env: WorkerEnv, deps: QueueBatchDeps) {
  const kind = (message.body as { kind?: unknown } | null)?.kind;
  const handler =
    typeof kind === "string" && Object.hasOwn(HANDLERS, kind) ? HANDLERS[kind] : undefined;
  if (handler === undefined) {
    console.error({ event: "queue_unknown_kind", kind: String(kind), id: message.id });
    message.ack();
    return;
  }
  const sample = stagingPriceSample(env);
  if (sample && !allowsStagingJob(sample, message.body)) {
    console.log({ event: "queue_skipped_staging_sample", kind });
    message.ack();
    return;
  }
  const body = message.body as PriceRefreshMessage;
  const opening =
    kind === "price.refresh" && isSteamOpeningRefresh(body)
      ? {
          steamSaleOpening: {
            scheduledAt: body.scheduledAt,
            region: body.region,
            productIds: body.productIds,
          },
        }
      : undefined;
  try {
    const outcome = await handler(message.body as never, env, deps);
    const heldSeconds = isSkippedPage(message.body, outcome)
      ? await holdPage(env, directAdapter(message.body.store), message.body, deps.now)
      : null;
    if (
      opening ||
      !isRoutineCompletion(kind, message.attempts, outcome) ||
      Math.random() < UNCHANGED_PRICE_LOG_RATE
    ) {
      console.log({
        event: "queue_done",
        kind,
        attempts: message.attempts,
        outcome,
        ...opening,
        ...(heldSeconds !== null && { heldSeconds }),
      });
    }
    message.ack();
  } catch (error) {
    console.error({
      event: "queue_failed",
      kind,
      attempts: message.attempts,
      error: error instanceof Error ? error.message : String(error),
      ...opening,
    });
    message.retry({
      delaySeconds:
        error instanceof RetryAfter
          ? error.delaySeconds
          : RETRY_DELAY_SECONDS * message.attempts +
            Math.floor(Math.random() * RETRY_DELAY_SECONDS),
    });
  }
}

async function handleWebhookMessage(
  message: Message<unknown>,
  env: WorkerEnv,
  queue: string,
  now: () => number,
): Promise<boolean> {
  return (
    (await handleAlertMessage(env, queue, message, now())) ||
    (await handleNewsWebhookMessage(env, queue, message, now))
  );
}

interface WebhookLaneRow {
  id: string;
  account_id: string;
  endpoint: string;
}

function webhookLane(accountId: string, endpoint: string): string {
  return `${accountId}\0${URL.parse(endpoint)?.hostname ?? endpoint}`;
}

async function webhookDeliveryLanes(
  db: D1Database,
  messages: readonly Message<unknown>[],
): Promise<Map<string, string> | null> {
  const alertIds = new Set<string>();
  const newsIds = new Set<string>();
  let deliveries = 0;
  for (const message of messages) {
    const body = message.body as { kind?: unknown; id?: unknown } | null;
    if (body?.kind !== ALERT_DELIVER && body?.kind !== NEWS_DELIVER) continue;
    deliveries += 1;
    if (typeof body.id !== "string") continue;
    if (body.kind === ALERT_DELIVER) alertIds.add(body.id);
    else newsIds.add(body.id);
  }
  if (deliveries < 2) return null;
  const queries: [string, D1PreparedStatement][] = [];
  if (alertIds.size > 0) {
    queries.push([
      ALERT_DELIVER,
      db
        .prepare(`SELECT d.id, k.account_id, a.endpoint
        FROM price_alert_deliveries d JOIN price_alerts a ON a.id = d.alert_id
        JOIN api_keys k ON k.id = a.key_id
        WHERE d.id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify([...alertIds])),
    ]);
  }
  if (newsIds.size > 0) {
    queries.push([
      NEWS_DELIVER,
      db
        .prepare(`SELECT d.id, k.account_id, s.endpoint
        FROM news_webhook_deliveries d JOIN news_webhook_subscriptions s ON s.id = d.subscription_id
        JOIN api_keys k ON k.id = s.key_id
        WHERE d.id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify([...newsIds])),
    ]);
  }
  if (queries.length === 0) return new Map();
  try {
    const batches = await db.batch<WebhookLaneRow>(queries.map(([, statement]) => statement));
    const lanes = new Map<string, string>();
    for (let i = 0; i < queries.length; i += 1) {
      const kind = queries[i][0];
      for (const row of batches[i].results) {
        lanes.set(`${kind}\0${row.id}`, webhookLane(row.account_id, row.endpoint));
      }
    }
    return lanes;
  } catch {
    return null;
  }
}

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: WorkerEnv,
  deps: QueueDeps = { fetcher: defaultFetcher, now: Date.now },
): Promise<void> {
  const refreshDays = collectRefreshDays(env.DB);
  const batchDeps = {
    ...deps,
    recordDay: refreshDays.record,
    authorizeFanaticalEntry: fanaticalEntryAuthorizer(deps.now),
  };
  const dlq = batch.queue?.endsWith("-altdlq") === true;
  const deliveryLanes = dlq ? null : await webhookDeliveryLanes(env.DB, batch.messages);
  const laneChains = new Map<string, Promise<void>>();
  const pending = new Set<Promise<void>>();
  let previous: Promise<boolean> | undefined;
  for (const message of batch.messages) {
    const body = message.body as { kind?: unknown; id?: unknown; store?: unknown } | null;
    // Distinct customers run concurrently so a hanging receiver never delays another,
    // while deliveries to the same customer host stay serialized within the batch.
    if (deliveryLanes !== null && (body?.kind === ALERT_DELIVER || body?.kind === NEWS_DELIVER)) {
      const lane =
        typeof body.id === "string" ? deliveryLanes.get(`${body.kind}\0${body.id}`) : undefined;
      const prior = lane === undefined ? undefined : laneChains.get(lane);
      const run = (
        prior
          ? prior.then(
              () => undefined,
              () => undefined,
            )
          : Promise.resolve()
      )
        .then(() => handleWebhookMessage(message, env, batch.queue, deps.now))
        .then(() => undefined);
      if (lane !== undefined) laneChains.set(lane, run);
      const tracked = run.finally(() => {
        pending.delete(tracked);
      });
      pending.add(tracked);
      continue;
    }
    if (body?.kind !== "price.detail" || body.store !== "psn") {
      await Promise.all(pending);
      laneChains.clear();
      previous = undefined;
      if (!(await handleWebhookMessage(message, env, batch.queue, deps.now)))
        await handleMessage(message, env, batchDeps);
      continue;
    }
    if (pending.size >= MAX_PENDING_PSN_DETAILS) await Promise.race(pending);
    const started = Promise.withResolvers<void>();
    const read = Promise.withResolvers<boolean>();
    const finished = handleMessage(message, env, {
      ...batchDeps,
      psnDetailRead: { previous, started: started.resolve, passed: () => read.resolve(true) },
    }).finally(() => {
      read.resolve(false);
      pending.delete(finished);
    });
    pending.add(finished);
    previous = previous === undefined ? read.promise : previous.then(() => read.promise);
    await Promise.race([started.promise, finished]);
  }
  await Promise.all(pending);
  try {
    await refreshDays.flush();
  } catch (error) {
    console.error({
      event: "price_refresh_day_flush_failed",
      unconfirmed: refreshDays.pending(),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
