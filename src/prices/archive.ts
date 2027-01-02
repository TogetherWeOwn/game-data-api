import type { WorkerEnv } from "../env";
import { DAY_MS, HOUR_MS, sha256Hex, utcDay } from "./engine";
import { acquireLease } from "./lease";
import type { FetchStep, SourceRoute } from "./types";

const PAGE = 5_000;
const PUBLICATION_LEASE_MS = 16 * 60_000; // Longer than the queue consumer's 15-minute invocation.
const COMPLETED_PREFIX = "history/_complete/";
const REPAIR_PREFIX = "prices/archive-repairs/";
const REPAIRS_PER_TICK = 8;

interface SnapshotRow {
  product_id: string;
  region: string;
  observed_at: number;
  [column: string]: unknown;
}

export function archivePrefix(store: string, day: string): string {
  return `history/${store}/${day.replaceAll("-", "/")}/`;
}

function legacyArchiveMarkerKey(store: string, day: string): string {
  return `${archivePrefix(store, day)}_complete.json`;
}

export function archiveMarkerKey(store: string, day: string): string {
  return `${COMPLETED_PREFIX}${day}/${store}.json`;
}

export async function listArchiveMarkers(
  bucket: R2Bucket,
  oldestDay: string,
): Promise<Set<string>> {
  const keys = new Set<string>();
  let page = await bucket.list({
    prefix: COMPLETED_PREFIX,
    startAfter: `${COMPLETED_PREFIX}${oldestDay}/`,
  });
  for (;;) {
    for (const { key } of page.objects) keys.add(key);
    if (!page.truncated) return keys;
    page = await bucket.list({ prefix: COMPLETED_PREFIX, cursor: page.cursor });
  }
}

interface ArchiveTotals {
  parts: number;
  rows: number;
}

// Read one bounded page of outstanding work, never the history of completed days.
// Moves are recorded in the same D1 batch as the replacement snapshot.
export async function listArchiveRepairs(env: WorkerEnv): Promise<Map<string, Set<string>>> {
  const repairs = new Map<string, Set<string>>();
  const moves = await env.DB.prepare("SELECT store, day FROM price_archive_move LIMIT ?1")
    .bind(REPAIRS_PER_TICK)
    .all<{ store: string; day: string }>();
  const add = (store: string, day: string) => {
    const days = repairs.get(store) ?? new Set<string>();
    days.add(day);
    repairs.set(store, days);
  };
  for (const { store, day } of moves.results) add(store, day);
  const bucket = env.DATA;
  const page = await bucket.list({ prefix: REPAIR_PREFIX, limit: REPAIRS_PER_TICK });
  for (const { key } of page.objects) {
    const [day, store] = key.slice(REPAIR_PREFIX.length).split("/");
    const indexed = archiveMarkerKey(store, day);
    const marker = await bucket.get(indexed);
    const totals = await marker?.json<ArchiveTotals>();
    // A move can lower the count after the repair was requested. Verify against D1.
    if (marker && totals) {
      const retired = await withPublicationLease(env, store, day, async () => {
        // A publisher can still withdraw the marker, or have stopped before its final count.
        if ((await bucket.head(indexed))?.version !== marker.version) return false;
        const count = await snapshotCount(env.DB, store, Date.parse(`${day}T00:00:00Z`));
        if (count === null || count > totals.rows) return false;
        await bucket.delete(key);
        return true;
      });
      if (retired === null || retired) continue;
    }
    add(store, day);
  }
  return repairs;
}

const JSON_METADATA = { httpMetadata: { contentType: "application/json" } };

function putArchiveIndexIfMissing(bucket: R2Bucket, indexed: string, body: string) {
  return bucket.put(indexed, body, { ...JSON_METADATA, onlyIf: { etagDoesNotMatch: "*" } });
}

/** Older objects hold plain text under the same keys, so a reader has to accept both. */
function gzip(text: string): Promise<ArrayBuffer> {
  return new Response(
    new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
}

const gzipped = (contentType: string) => ({ contentType, contentEncoding: "gzip" });
const CONFIRMATION_TTL_MS = 4 * HOUR_MS;
const MAX_CONFIRMED_KEYS = 4_096;
const confirmedKeys = new WeakMap<R2Bucket, Map<string, number>>();

function rememberConfirmation(bucket: R2Bucket, key: string): void {
  let keys = confirmedKeys.get(bucket);
  if (keys === undefined) {
    keys = new Map();
    confirmedKeys.set(bucket, keys);
  }
  keys.delete(key);
  keys.set(key, Date.now() + CONFIRMATION_TTL_MS);
  if (keys.size > MAX_CONFIRMED_KEYS) keys.delete(keys.keys().next().value!);
}

export async function promoteArchiveMarker(
  env: WorkerEnv,
  store: string,
  day: string,
): Promise<void> {
  await withPublicationLease(env, store, day, () =>
    checkArchiveCoverage(env, store, day, "publication"),
  );
}

export async function checkArchiveMarker(
  bucket: R2Bucket,
  store: string,
  day: string,
  markers: ReadonlySet<string> | null,
): Promise<"indexed" | "legacy" | "missing"> {
  const key = archiveMarkerKey(store, day);
  if (markers?.has(key)) return "indexed";
  if (await bucket.head(legacyArchiveMarkerKey(store, day))) return "legacy";
  return markers === null && (await bucket.head(key)) ? "indexed" : "missing";
}

interface DailyConfirmation {
  store: string;
  region: string;
  checkKey: string;
  fetchedAt: number;
  /** For a read of several store calls, when the answer for each product asked for arrived, usable or not. */
  readAt?: Record<string, number>;
  productIds: readonly string[];
  sourceRoute: SourceRoute;
  fetchStep: FetchStep;
  apiSellable: boolean;
  sourceRef: string;
  notModifiedReads: number;
}

export async function archiveConfirmation(
  bucket: R2Bucket,
  confirmation: DailyConfirmation,
  ensureSource?: () => Promise<void>,
  skipHead = false,
): Promise<void> {
  const { store, region, fetchedAt, checkKey } = confirmation;
  const productIds = [...new Set(confirmation.productIds)].sort();
  const scope = await sha256Hex(JSON.stringify([checkKey, productIds]));
  const day = utcDay(fetchedAt);
  const key = `${archivePrefix(store, day)}confirmations/${region}/${scope}.json`;
  const cacheable = !skipHead && store !== "psn";
  if (cacheable && (confirmedKeys.get(bucket)?.get(key) ?? 0) > Date.now()) return;
  if (!skipHead && (await bucket.head(key))) {
    if (cacheable) rememberConfirmation(bucket, key);
    return;
  }
  await ensureSource?.();
  const body = await gzip(JSON.stringify({ ...confirmation, productIds }));
  const result = await bucket.put(key, body, {
    httpMetadata: gzipped("application/json"),
    onlyIf: { etagDoesNotMatch: "*" },
  });
  // A null conditional PUT means another writer already published this key.
  if (cacheable) rememberConfirmation(bucket, key);
  if (result !== null)
    console.log({ event: "price_heartbeat", store, region, products: productIds.length });
}

/**
 * A counter write or the invocation can fail after the prices committed, which loses the counters.
 * This keeps the day's exact count instead of the difference: counters may still arrive after it, on
 * a retry or past the archive marker, and a stored difference would then count those changes twice.
 */
const STORED_CHANGES_SQL = `INSERT INTO price_refresh_day (day, store, region, stored_changes)
  SELECT ?1, ?2, stored.key, stored.value
  FROM json_each(?3) AS stored LEFT JOIN price_refresh_day AS counted
    ON counted.day = ?1 AND counted.store = ?2 AND counted.region = stored.key
  WHERE stored.value > COALESCE(counted.changes, 0)
  ON CONFLICT (day, store, region) DO UPDATE SET stored_changes = excluded.stored_changes
  WHERE price_refresh_day.stored_changes IS NOT excluded.stored_changes`;

function snapshotCount(db: D1Database, store: string, start: number) {
  return db
    .prepare(
      "SELECT COUNT(*) AS n FROM game_price_snapshot WHERE store = ?1 AND observed_at >= ?2 AND observed_at < ?3",
    )
    .bind(store, start, start + DAY_MS)
    .first<number>("n");
}

function requestArchiveRepair(env: WorkerEnv, store: string, day: string, count: number) {
  return env.DATA.put(`${REPAIR_PREFIX}${day}/${store}/${count}`, "");
}

async function withPublicationLease<T>(
  env: WorkerEnv,
  store: string,
  day: string,
  work: () => Promise<T>,
): Promise<T | null> {
  // The scheduler lease limits enqueues. Duplicate deliveries still share the same R2 part keys.
  const lease = `archive:publish:${store}:${day}`;
  const now = Date.now();
  if (!(await acquireLease(env.DB, lease, now, PUBLICATION_LEASE_MS))) return null;
  try {
    return await work();
  } finally {
    await env.DB.prepare("DELETE FROM job_lease WHERE name = ?1 AND leased_until = ?2")
      .bind(lease, now + PUBLICATION_LEASE_MS)
      .run();
  }
}

function moveRevision(db: D1Database, store: string, day: string) {
  return db
    .prepare("SELECT revision FROM price_archive_move WHERE store = ?1 AND day = ?2")
    .bind(store, day)
    .first<number>("revision");
}

// Keep larger archives when D1 has less history, unless a known move withdrew a snapshot.
export async function checkArchiveCoverage(
  env: WorkerEnv,
  store: string,
  day: string,
  operation: "refresh" | "archive" | "publication",
): Promise<ArchiveTotals | null> {
  const indexed = archiveMarkerKey(store, day);
  const legacy = legacyArchiveMarkerKey(store, day);
  const published = await env.DATA.get(indexed);
  // Only an indexed archive can finish the job without taking the publication lease.
  const marker = published ?? (operation === "archive" ? null : await env.DATA.get(legacy));
  if (!marker) return null;
  const promote = !published && operation === "publication";
  const body = await marker.text();
  const { parts, rows } = JSON.parse(body) as ArchiveTotals;
  const start = Date.parse(`${day}T00:00:00Z`);
  if (promote && (await env.DATA.head(legacy))?.version !== marker.version) return null;
  const count = await snapshotCount(env.DB, store, start);
  if (promote && (count === null || !Number.isSafeInteger(rows) || rows < 0)) {
    throw new Error(`Cannot verify archive coverage for ${store} ${day}`);
  }
  const moved = (await moveRevision(env.DB, store, day)) !== null;
  if (count !== null && (count > rows || moved)) {
    // The archive job rechecks coverage under the publication lease before changing markers.
    if (operation === "archive") return null;
    // Persist the repair before invalidation, even if the day is about to leave the lookback.
    if (!moved) await requestArchiveRepair(env, store, day, count);
    if (operation === "publication") {
      await env.DATA.delete([legacy, indexed]);
    } else {
      await withPublicationLease(env, store, day, async () => {
        // A publisher may have replaced the markers while the refresh wrote the repair request.
        const current = (await env.DATA.head(indexed)) ?? (await env.DATA.head(legacy));
        if (current?.version === marker.version) await env.DATA.delete([legacy, indexed]);
      });
    }
    return null;
  }
  if (promote) {
    if (!(await putArchiveIndexIfMissing(env.DATA, indexed, body))) {
      throw new Error(`Archive index appeared during promotion for ${store} ${day}`);
    }
    try {
      // Refresh can append rows while promotion holds the lease and then defer invalidation.
      const current = await snapshotCount(env.DB, store, start);
      if (current === null) throw new Error(`Cannot verify archive coverage for ${store} ${day}`);
      if (current <= rows && (await moveRevision(env.DB, store, day)) === null)
        return { parts, rows };
      await requestArchiveRepair(env, store, day, current);
    } catch (error) {
      await env.DATA.delete(indexed);
      throw error;
    }
    await env.DATA.delete([legacy, indexed]);
    return null;
  }
  return { parts, rows };
}

export async function archiveDay(
  env: WorkerEnv,
  store: string,
  day: string,
): Promise<ArchiveTotals> {
  const start = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(start) || utcDay(start) !== day) {
    throw new Error(`Invalid archive day ${day}`);
  }
  const completed = await checkArchiveCoverage(env, store, day, "archive");
  if (completed) return completed;

  const published = await withPublicationLease(env, store, day, async () => {
    const covered = await checkArchiveCoverage(env, store, day, "publication");
    return covered ?? publishArchiveDay(env, store, day, start);
  });
  if (!published) throw new Error(`Archive publication in progress for ${store} ${day}`);
  return published;
}

async function publishArchiveDay(
  env: WorkerEnv,
  store: string,
  day: string,
  start: number,
): Promise<ArchiveTotals> {
  const prefix = archivePrefix(store, day);
  const partKey = (part: number) => `${prefix}part-${String(part).padStart(5, "0")}.ndjson`;
  const revision = await moveRevision(env.DB, store, day);
  let cursor: [string, string, number] = ["", "", 0];
  let parts = 0;
  let rows = 0;
  const changes: Record<string, number> = {};
  for (;;) {
    const page = await env.DB.prepare(
      `SELECT * FROM game_price_snapshot
         WHERE store = ?1 AND observed_at >= ?2 AND observed_at < ?3
           AND (product_id, region, observed_at) > (?4, ?5, ?6)
         ORDER BY product_id, region, observed_at LIMIT ?7`,
    )
      .bind(store, start, start + DAY_MS, ...cursor, PAGE)
      .all<SnapshotRow>();
    if (page.results.length > 0) {
      await env.DATA.put(
        partKey(parts),
        await gzip(`${page.results.map((row) => JSON.stringify(row)).join("\n")}\n`),
        { httpMetadata: gzipped("application/x-ndjson") },
      );
      parts += 1;
      rows += page.results.length;
      for (const { region } of page.results) changes[region] = (changes[region] ?? 0) + 1;
    }
    if (page.results.length < PAGE) {
      break;
    }
    const last = page.results[page.results.length - 1];
    cursor = [last.product_id, last.region, last.observed_at];
  }
  // Moving the last row out of a part can leave an obsolete file, even on an empty day.
  if (revision !== null) {
    for (let part = parts; await env.DATA.head(partKey(part)); part++)
      await env.DATA.delete(partKey(part));
  }
  await env.DB.prepare(STORED_CHANGES_SQL).bind(day, store, JSON.stringify(changes)).run();
  const marker = JSON.stringify({ store, day, parts, rows });
  const legacy = legacyArchiveMarkerKey(store, day);
  const indexed = archiveMarkerKey(store, day);
  let count: number | null = null;
  try {
    await env.DATA.put(legacy, marker, JSON_METADATA);
    try {
      await env.DATA.put(indexed, marker, JSON_METADATA);
    } finally {
      // A refresh can miss both markers or remove the first while the second is in flight.
      // Even a failed index PUT leaves a legacy marker that a retry could promote.
      if ((await moveRevision(env.DB, store, day)) === revision)
        count = await snapshotCount(env.DB, store, start);
    }
  } finally {
    if (count !== rows) {
      // The scheduler still needs to find this day after it leaves the lookback.
      if (count === null || count > rows)
        await requestArchiveRepair(env, store, day, count ?? rows);
      await env.DATA.delete([legacy, indexed]);
    }
  }
  if (count !== rows) throw new Error(`Archive changed during publication for ${store} ${day}`);
  // A move racing this export must remain scheduled for another pass.
  if (revision !== null)
    await env.DB.prepare(
      "DELETE FROM price_archive_move WHERE store = ?1 AND day = ?2 AND revision = ?3",
    )
      .bind(store, day, revision)
      .run();
  console.log({ event: "price_archive_done", store, day, parts, rows });
  return { parts, rows };
}
