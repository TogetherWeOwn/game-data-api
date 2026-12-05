import type { WorkerEnv } from "../env";
import { planGogPilot } from "../stores/gog/pilot";
import {
  ADAPTERS,
  bucketCheckKey,
  bucketOf,
  CYCLE_HOURS,
  DAY_MS,
  HOUR_MS,
  manifestKey,
  utcDay,
  type ProductManifest,
} from "./engine";
import { checkArchiveMarker, listArchiveMarkers, promoteArchiveMarker } from "./archive";
import { getStoreHealth, isBackingOff } from "./health";
import { dueSteamHeatMessages, STEAM_DAILY_HOURS, STEAM_OPENING_APP_IDS, STEAM_OPENING_BUCKET,
  STEAM_OPENING_MARKETS, STEAM_OPENING_SLOT } from "./heat";
import { acquireLease } from "./lease";
import { dueSteamOpeningMessages } from "./opening";
import { queueBatches, wakeListingDispatch } from "./listing-dispatch";
import { resumeStalledSeed } from "./seed";
import { canaryGateOpen, dueListingMessages, releaseLeases } from "./listing";
import type {
  PriceArchiveMessage,
  PriceCanaryMessage,
  PriceGogHotMessage,
  PriceListingMessage,
  PriceRefreshMessage,
  PriceSeedMessage,
  StoreAdapter,
} from "./types";

/** The top list is rebuilt daily; a failed seed is retried after the lease expires. */
const MANIFEST_MAX_AGE_MS = DAY_MS - HOUR_MS;
const SEED_LEASE_MS = 2 * HOUR_MS;
/** Any bucket of a store region without a fresh price this long writes an alert to Workers Logs. */
const STALE_ALERT_MS = DAY_MS;
const ARCHIVE_LOOKBACK_DAYS = 7;
const ARCHIVE_LEASE_MS = 2 * HOUR_MS;
const ARCHIVE_GRACE_MS = HOUR_MS;
const ARCHIVE_PROMOTIONS_PER_TICK = 8;

export { acquireLease };

export async function readManifest(env: WorkerEnv, store: string): Promise<ProductManifest | null> {
  const object = await env.DATA.get(manifestKey(store));
  return object === null ? null : object.json<ProductManifest>();
}

/**
 * The newest dated daily list (`manifests/<store>/YYYY-MM-DD.json`) written at or before `cutoff`,
 * or null. Subfolders such as seed progress are not listed (delimiter).
 */
export async function newestManifestBefore(env: WorkerEnv, store: string, cutoff: number): Promise<string | null> {
  let newest: { key: string; at: number } | null = null;
  let cursor: string | undefined;
  do {
    const page = await env.DATA.list({ prefix: `manifests/${store}/`, delimiter: "/", cursor });
    for (const object of page.objects) {
      const at = object.uploaded.getTime();
      if (/\/\d{4}-\d{2}-\d{2}\.json$/.test(object.key) && at <= cutoff && (newest === null || at > newest.at)) {
        newest = { key: object.key, at };
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return newest?.key ?? null;
}

/** The buckets due in the hour containing `now`: every bucket comes up once per cycle. */
export function dueBucketMessages(manifest: ProductManifest, regions: readonly string[], now: number): PriceRefreshMessage[] {
  const cycleHours = manifest.store === "steam" ? STEAM_DAILY_HOURS : CYCLE_HOURS;
  const slot = Math.floor(now / HOUR_MS) % cycleHours;
  const byBucket = new Map<number, string[]>();
  for (const productId of manifest.productIds) {
    const bucket = bucketOf(productId);
    if (bucket % cycleHours === slot) {
      const ids = byBucket.get(bucket);
      if (ids === undefined) {
        byBucket.set(bucket, [productId]);
      } else {
        ids.push(productId);
      }
    }
  }
  const messages: PriceRefreshMessage[] = [];
  for (const [bucket, productIds] of [...byBucket].sort(([a], [b]) => a - b)) {
    for (const region of regions) {
      messages.push({ kind: "price.refresh", store: manifest.store, region, bucket, productIds, scheduledAt: now });
    }
  }
  return messages;
}

type ScheduledMessage =
  | PriceRefreshMessage
  | PriceSeedMessage
  | PriceArchiveMessage
  | PriceListingMessage
  | PriceGogHotMessage
  | PriceCanaryMessage;

export interface ScheduleSummary {
  store: string;
  backingOff: boolean;
  seedQueued: boolean;
  seedResumed: boolean;
  refreshQueued: number;
  archiveQueued: number;
  staleRegions: string[];
}

/** Hourly cron: queue the due refresh buckets, the daily seed and archive, and check staleness. */
/**
 * Stored ingest replies and canary snapshots (src/ingest.ts) carry an `expires` time; up to 1,000
 * expired ones are deleted per tick, which outpaces the ~2.7k a day a full collector day writes.
 */
export async function pruneExpiredIngestObjects(env: WorkerEnv, now: number): Promise<void> {
  try {
    const listed = await env.DATA.list({ prefix: "ingest/", limit: 1000, include: ["customMetadata"] });
    const expired = listed.objects.filter((object) => Number(object.customMetadata?.expires ?? Infinity) < now).map((object) => object.key);
    if (expired.length > 0) await env.DATA.delete(expired);
  } catch (error) {
    console.error({ event: "ingest_prune_failed", error: error instanceof Error ? error.message : String(error) });
  }
}

export async function runScheduler(env: WorkerEnv, now: number): Promise<ScheduleSummary[]> {
  const summaries: ScheduleSummary[] = [];
  // Expired ingest replay records and used tickets (src/ingest.ts) are only kept while they matter.
  await env.DB.prepare("DELETE FROM job_lease WHERE name LIKE 'ingest-%' AND leased_until < ?1").bind(now).run();
  await pruneExpiredIngestObjects(env, now);
  // Resume a pending dispatch if its queue wake was lost or exhausted retries.
  await wakeListingDispatch(env, now).catch(() => console.error({ event: "psn_detail_wake_failed" }));
  // Allow the prior day's in-flight refreshes to commit before exporting its changes.
  const archiveDays = Array.from({ length: ARCHIVE_LOOKBACK_DAYS }, (_, index) =>
    utcDay(now - ARCHIVE_GRACE_MS - (index + 1) * DAY_MS),
  );
  const archiveMarkers = await listArchiveMarkers(env.DATA, archiveDays[archiveDays.length - 1]).catch(() => {
    console.error({ event: "price_archive_list_failed" });
    return null;
  });
  const promotions: ArchivePromotion[] = [];
  const failed: string[] = [];
  for (const adapter of Object.values(ADAPTERS)) {
    try {
      summaries.push(await scheduleStore(env, adapter, now, archiveDays, archiveMarkers, promotions));
    } catch (error) {
      failed.push(adapter.store);
      console.error({ event: "price_schedule_failed", store: adapter.store, error: scheduleError(error) });
    }
  }
  // Copy legacy markers only after scheduling all stores. Each copy costs a GET and a PUT.
  for (const { store, day } of promotions) {
    try {
      await promoteArchiveMarker(env.DATA, store, day);
    } catch (error) {
      console.error({ event: "price_archive_promotion_failed", store, day, error: scheduleError(error) });
    }
  }
  if (failed.length > 0) throw new Error(`price scheduling failed for: ${failed.join(", ")}`);
  return summaries;
}

interface ArchivePromotion {
  store: string;
  day: string;
}

async function scheduleSteamOpening(
  env: WorkerEnv, adapter: StoreAdapter, manifest: ProductManifest | null, backingOff: boolean,
): Promise<number> {
  const log = { event: "steam_sale_opening_dispatch", scheduledAt: STEAM_OPENING_SLOT };
  // Queued even during back-off: the consumer waits for the back-off to end if that still meets
  // the deadline, and otherwise records the opening as skipped.
  if (!manifest || !await canaryGateOpen(env.DB, adapter)) {
    console.warn({ ...log, result: !manifest ? "manifest_missing" : "canary_gate_closed" });
    return 0;
  }
  const productIds = STEAM_OPENING_APP_IDS.filter((id) => manifest.productIds.includes(id));
  const untracked = STEAM_OPENING_APP_IDS.filter((id) => !productIds.includes(id));
  if (productIds.length === 0) {
    console.warn({ ...log, result: "not_tracked", untracked });
    return 0;
  }
  const lease = `steam-sale-opening:${STEAM_OPENING_SLOT}`;
  if (!await acquireLease(env.DB, lease, STEAM_OPENING_SLOT, HOUR_MS)) return 0;
  const messages = STEAM_OPENING_MARKETS.map((region): PriceRefreshMessage => ({
    kind: "price.refresh", store: "steam", region, bucket: STEAM_OPENING_BUCKET, productIds, scheduledAt: STEAM_OPENING_SLOT,
  }));
  try {
    await env.REFRESH_QUEUE.sendBatch(messages.map((body) => ({ body, contentType: "json" })));
  } catch (error) {
    await releaseLeases(env.DB, [lease]);
    throw error;
  }
  console.log({ ...log, result: "queued", backingOff, productIds, untracked, markets: STEAM_OPENING_MARKETS,
    appMarketChecks: productIds.length * messages.length });
  return messages.length;
}

function scheduleError(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError: scheduler operation rejected";
  const name = ["AbortError", "RangeError", "SyntaxError", "TimeoutError", "TypeError"].includes(error.name)
    ? error.name : "Error";
  // Use fixed phrases because binding errors may include queries, keys or object contents.
  const reason = /too many subrequests/i.test(error.message) ? "subrequest limit exceeded"
    : /(?:D1_ERROR|D1_EXEC_ERROR)/.test(error.message) ? "D1 operation failed"
    : /(?:^R2\b|\bR2 (?:binding|operation)\b)/i.test(error.message) ? "R2 operation failed"
    : /(?:timed? out|timeout)/i.test(error.message) ? "operation timed out"
    : error instanceof SyntaxError ? "invalid stored JSON"
    : "scheduler operation failed";
  return `${name}: ${reason}`;
}

async function scheduleStore(
  env: WorkerEnv, adapter: StoreAdapter, now: number, archiveDays: readonly string[],
  archiveMarkers: ReadonlySet<string> | null, promotions: ArchivePromotion[],
): Promise<ScheduleSummary> {
  const summary: ScheduleSummary = {
    store: adapter.store,
    backingOff: false,
    seedQueued: false,
    seedResumed: false,
    refreshQueued: 0,
    archiveQueued: 0,
    staleRegions: [],
  };
  const outgoing: ScheduledMessage[] = [];
  const listingLeases: string[] = [];
  if (adapter.mode === "listing" || adapter.hotListingPlan !== undefined) {
    await env.DB.prepare("DELETE FROM listing_dispatch WHERE name LIKE ?1 AND created_at < ?2")
      .bind(`listing:${adapter.store}:%`, now - 2 * DAY_MS)
      .run();
  }

  // HEAD responses have no body, so the seven independent legacy checks can overlap.
  const completion = await Promise.all(archiveDays.map(async (day) => ({
    day, state: await checkArchiveMarker(env.DATA, adapter.store, day, archiveMarkers),
  })));
  // Missing days remain eligible for retry when their short lease expires.
  for (const { day, state } of completion) {
    if (state === "legacy" && archiveMarkers !== null && promotions.length < ARCHIVE_PROMOTIONS_PER_TICK) {
      promotions.push({ store: adapter.store, day });
    }
    if (state === "missing" && await acquireLease(env.DB, `archive:${adapter.store}:${day}`, now, ARCHIVE_LEASE_MS)) {
      outgoing.push({ kind: "price.archive", store: adapter.store, day });
      summary.archiveQueued += 1;
    }
  }

  // Read regardless of back-off: freshness is judged even while refreshes are paused.
  // Listing stores have no top list: their sweeps cover the whole catalog.
  const manifest = adapter.mode === "batch" ? await readManifest(env, adapter.store) : null;
  summary.backingOff = isBackingOff(await getStoreHealth(env.DB, adapter.store), now);
  let openingDispatchFailed = false;
  if (adapter.store === "steam" && now === STEAM_OPENING_SLOT) {
    try {
      summary.refreshQueued += await scheduleSteamOpening(env, adapter, manifest, summary.backingOff);
    } catch (error) {
      openingDispatchFailed = true;
      console.error({ event: "steam_sale_opening_dispatch_failed", scheduledAt: now, error: scheduleError(error) });
    }
  }
  if (!summary.backingOff) {
    // Canary, full and HOT sweeps for whichever hooks the store has (any mode).
    const listing = await dueListingMessages(env, adapter, now);
    listingLeases.push(...listing.leases);
    let messages: ScheduledMessage[] = listing.messages;
    if (adapter.store === "gog") {
      try {
        messages = await planGogPilot(env, now, listing.messages, listingLeases);
      } catch {
        console.error({ event: "gog_us_pilot_plan_failed", scheduledAt: now });
      }
    }
    outgoing.push(...messages);
    summary.refreshQueued += messages.length;
  }
  if (!summary.backingOff && adapter.mode === "batch") {
    if (adapter.store === "steam") {
      summary.seedResumed = await resumeStalledSeed(env, now);
    }
    // One of the two per tick: a stalled run is resumed; only without one does a new run start.
    if (
      !summary.seedResumed &&
      (manifest === null || now - manifest.generatedAt > MANIFEST_MAX_AGE_MS) &&
      (await acquireLease(env.DB, `seed:${adapter.store}`, now, SEED_LEASE_MS))
    ) {
      outgoing.push({ kind: "price.seed", store: adapter.store, scheduledAt: now });
      summary.seedQueued = true;
    }
    // A store with a canary refreshes only once its canary has passed 6 runs in a row.
    if (manifest !== null && (await canaryGateOpen(env.DB, adapter))) {
      const regions = adapter.regions.map((region) => region.code);
      const refresh = dueBucketMessages(manifest, regions, now);
      if (adapter.store === "steam") {
        try {
          const { messages, ...counts } = await dueSteamHeatMessages(env.DB, manifest.productIds, regions, now);
          console.log({
            event: "price_heat_schedule", store: adapter.store, hour: Math.floor(now / HOUR_MS), ...counts,
            dailyDue: refresh.reduce((total, message) => total + message.productIds.length, 0) / regions.length,
            storeCallsPlanned: [...refresh, ...messages].reduce(
              (total, message) => total + Math.ceil(message.productIds.length / adapter.maxBatch), 0,
            ),
          });
          refresh.push(...messages);
        } catch (error) {
          console.error({ event: "price_heat_schedule_failed", store: adapter.store, error: String(error) });
        }
        try {
          const { messages, ...counts } = await dueSteamOpeningMessages(env.DB, manifest.productIds, regions, now);
          if (counts.slot !== null) {
            console.log({
              event: "price_opening_schedule", store: adapter.store, ...counts, messages: messages.length,
              storeCallsPlanned: messages.reduce((total, message) => total + Math.ceil(message.productIds.length / adapter.maxBatch), 0),
            });
          }
          refresh.push(...messages);
        } catch (error) {
          console.error({ event: "price_opening_schedule_failed", store: adapter.store, error: scheduleError(error) });
        }
      }
      outgoing.push(...refresh);
      summary.refreshQueued += refresh.length;
    }
  }

  try {
    for (const batch of queueBatches(outgoing)) {
      await env.REFRESH_QUEUE.sendBatch(batch.map((body) => {
        if (body.kind === "price.listing" && body.sweepAt > now) {
          return { body, contentType: "json", delaySeconds: Math.ceil((body.sweepAt - now) / 1000) };
        }
        return { body, contentType: "json" };
      }));
    }
  } catch (error) {
    // Unsent canary and sweep work must not stay leased for a whole period.
    await releaseLeases(env.DB, listingLeases);
    throw error;
  }

  // Every bucket the list has needed for over a day must have succeeded within a day, in every
  // region, including while the store backs off. A bucket is "expected" once it is also in the
  // newest daily list stored at least a day ago (so a newly added bucket gets its own grace
  // period, even if a day's copy is missing); before any such list exists, once the store has had
  // a list for a day. No list at all is its own alert.
  if (adapter.mode === "listing") {
    // Once a listing store is enabled, every page it reads must have succeeded within a day.
    if (await canaryGateOpen(env.DB, adapter)) {
      const stale = await env.DB
        .prepare(
          `SELECT DISTINCT region FROM price_check WHERE store = ?1 AND COALESCE(last_success_at, 0) < ?2
             AND (?3 IS NULL OR substr(check_key, 1, length(?3)) <> ?3)`,
        )
        .bind(adapter.store, now - STALE_ALERT_MS, adapter.detailKeyPrefix ?? null)
        .all<{ region: string }>();
      summary.staleRegions = stale.results.map((row) => row.region);
    }
  } else if (manifest === null) {
    console.error({ event: "price_manifest_missing", store: adapter.store });
  } else {
    // A failed R2 lookup must not abort the cron for later stores: fall back to the list-age rule.
    let olderBuckets: Set<number> | null = null;
    try {
      const olderKey = await newestManifestBefore(env, adapter.store, now - STALE_ALERT_MS);
      const older = olderKey === null ? null : await env.DATA.get(olderKey);
      olderBuckets = older === null ? null : new Set((await older.json<ProductManifest>()).productIds.map(bucketOf));
    } catch (error) {
      console.error({
        event: "price_stale_check_degraded",
        store: adapter.store,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const listAge = now - (manifest.firstGeneratedAt ?? manifest.generatedAt);
    const expectedBuckets = [...new Set(manifest.productIds.map(bucketOf))].filter((bucket) =>
      olderBuckets === null ? listAge > STALE_ALERT_MS : olderBuckets.has(bucket),
    );
    const checks = await env.DB
      .prepare("SELECT region, check_key, last_success_at FROM price_check WHERE store = ?")
      .bind(adapter.store)
      .all<{ region: string; check_key: string; last_success_at: number | null }>();
    const lastSuccess = new Map(checks.results.map((row) => [`${row.region}|${row.check_key}`, row.last_success_at]));
    summary.staleRegions = adapter.regions
      .map((region) => region.code)
      .filter((region) =>
        expectedBuckets.some((bucket) => {
          const at = lastSuccess.get(`${region}|${bucketCheckKey(bucket)}`) ?? 0;
          return now - at > STALE_ALERT_MS;
        }),
      );
  }
  if (summary.staleRegions.length > 0) {
    console.error({ event: "price_stale_alert", store: adapter.store, regions: summary.staleRegions });
  }
  console.log({ event: "price_schedule", ...summary });
  if (openingDispatchFailed) throw new Error("Steam sale opening dispatch failed");
  return summary;
}
