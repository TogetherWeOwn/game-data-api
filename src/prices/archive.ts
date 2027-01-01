import type { WorkerEnv } from "../env";
import { DAY_MS, HOUR_MS, sha256Hex, utcDay } from "./engine";
import type { FetchStep, SourceRoute } from "./types";

const PAGE = 5_000;
const COMPLETED_PREFIX = "history/_complete/";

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

const JSON_METADATA = { httpMetadata: { contentType: "application/json" } };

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
  bucket: R2Bucket,
  store: string,
  day: string,
): Promise<string | null> {
  const marker = await bucket.get(legacyArchiveMarkerKey(store, day));
  if (marker === null) return null;
  const body = await marker.text();
  await bucket.put(archiveMarkerKey(store, day), body, JSON_METADATA);
  return body;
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

// Snapshots are append-only. A later insert can sort anywhere in the day, even at
// an already exported timestamp. Never replace a larger archive from a shorter D1 history.
export async function checkArchiveCoverage(
  env: WorkerEnv,
  store: string,
  day: string,
  operation: "refresh" | "archive",
): Promise<ArchiveTotals | null> {
  const indexed = archiveMarkerKey(store, day);
  const legacy = legacyArchiveMarkerKey(store, day);
  const published = await env.DATA.get(indexed);
  if (!published && operation === "archive") {
    // Interrupted between the two marker PUTs. Finish publication without rereading D1.
    const body = await promoteArchiveMarker(env.DATA, store, day);
    if (body === null) return null;
    const { parts, rows } = JSON.parse(body) as ArchiveTotals;
    return { parts, rows };
  }
  const marker = published ?? (await env.DATA.get(legacy));
  if (!marker) return null;
  const { parts, rows } = await marker.json<ArchiveTotals>();
  const start = Date.parse(`${day}T00:00:00Z`);
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM game_price_snapshot WHERE store = ?1 AND observed_at >= ?2 AND observed_at < ?3",
  )
    .bind(store, start, start + DAY_MS)
    .first<number>("n");
  if (count !== null && count > rows) {
    // Neither the scheduler nor a retry may promote the stale marker. Keep all parts.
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

  const prefix = archivePrefix(store, day);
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
        `${prefix}part-${String(parts).padStart(5, "0")}.ndjson`,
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
  await env.DB.prepare(STORED_CHANGES_SQL).bind(day, store, JSON.stringify(changes)).run();
  const marker = JSON.stringify({ store, day, parts, rows });
  await env.DATA.put(legacyArchiveMarkerKey(store, day), marker, JSON_METADATA);
  await env.DATA.put(archiveMarkerKey(store, day), marker, JSON_METADATA);
  console.log({ event: "price_archive_done", store, day, parts, rows });
  return { parts, rows };
}
