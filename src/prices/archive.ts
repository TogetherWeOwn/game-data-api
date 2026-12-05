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

/** Only completion markers live here, ordered by day so one listing covers all stores. */
export function archiveMarkerKey(store: string, day: string): string {
  return `${COMPLETED_PREFIX}${day}/${store}.json`;
}

export async function listArchiveMarkers(bucket: R2Bucket, oldestDay: string): Promise<Set<string>> {
  const keys = new Set<string>();
  let page = await bucket.list({ prefix: COMPLETED_PREFIX, startAfter: `${COMPLETED_PREFIX}${oldestDay}/` });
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
const CONFIRMATION_TTL_MS = 4 * HOUR_MS;
const MAX_CONFIRMED_KEYS = 4_096;
// Confirmation objects are write-once. Keep only resolved proof in the isolate, scoped to DATA.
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

/** Reuse durable proof from the old layout, including an export interrupted between marker writes. */
export async function promoteArchiveMarker(bucket: R2Bucket, store: string, day: string): Promise<string | null> {
  const marker = await bucket.get(legacyArchiveMarkerKey(store, day));
  if (marker === null) return null;
  const body = await marker.text();
  await bucket.put(archiveMarkerKey(store, day), body, JSON_METADATA);
  return body;
}

export async function checkArchiveMarker(
  bucket: R2Bucket, store: string, day: string, markers: ReadonlySet<string> | null,
): Promise<"indexed" | "legacy" | "missing"> {
  const key = archiveMarkerKey(store, day);
  if (markers?.has(key)) return "indexed";
  if (await bucket.head(legacyArchiveMarkerKey(store, day))) return "legacy";
  // Without a LIST, the individual markers still prove completion.
  return markers === null && await bucket.head(key) ? "indexed" : "missing";
}

interface DailyConfirmation {
  store: string;
  region: string;
  checkKey: string;
  fetchedAt: number;
  productIds: readonly string[];
  sourceRoute: SourceRoute;
  fetchStep: FetchStep;
  apiSellable: boolean;
  sourceRef: string;
  notModifiedReads: number;
}

/** One compact history record per validated product set in a refresh unit each UTC day. */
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
  if (!skipHead && await bucket.head(key)) {
    if (cacheable) rememberConfirmation(bucket, key);
    return;
  }
  await ensureSource?.();
  const result = await bucket.put(key, JSON.stringify({ ...confirmation, productIds }), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  // A null conditional PUT means another writer already published this key.
  if (cacheable) rememberConfirmation(bucket, key);
  if (result !== null) console.log({ event: "price_heartbeat", store, region, products: productIds.length });
}

/**
 * Exports one UTC day of price changes to R2 as NDJSON parts of at most PAGE rows
 * (history/<store>/YYYY/MM/DD/part-NNNNN.ndjson), then the completion marker. Memory stays one
 * page; a re-run rewrites the same keys. Confirmation records have their own prefix and can
 * arrive independently of the changes export. D1 is the source of truth for changes. This
 * read-only keyset scan avoids an observed_at index, which would double writes per change.
 */
export async function archiveDay(env: WorkerEnv, store: string, day: string): Promise<ArchiveTotals> {
  const start = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(start) || utcDay(start) !== day) {
    throw new Error(`Invalid archive day ${day}`);
  }
  const completed = await promoteArchiveMarker(env.DATA, store, day);
  if (completed !== null) {
    const { parts, rows } = JSON.parse(completed) as ArchiveTotals;
    return { parts, rows };
  }

  const prefix = archivePrefix(store, day);
  let cursor: [string, string, number] = ["", "", 0];
  let parts = 0;
  let rows = 0;
  for (;;) {
    const page = await env.DB
      .prepare(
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
        `${page.results.map((row) => JSON.stringify(row)).join("\n")}\n`,
        { httpMetadata: { contentType: "application/x-ndjson" } },
      );
      parts += 1;
      rows += page.results.length;
    }
    if (page.results.length < PAGE) {
      break;
    }
    const last = page.results[page.results.length - 1];
    cursor = [last.product_id, last.region, last.observed_at];
  }
  const marker = JSON.stringify({ store, day, parts, rows });
  // Both markers follow the last successful part write. The legacy key also serves older Workers.
  await env.DATA.put(legacyArchiveMarkerKey(store, day), marker, JSON_METADATA);
  await env.DATA.put(archiveMarkerKey(store, day), marker, JSON_METADATA);
  console.log({ event: "price_archive_done", store, day, parts, rows });
  return { parts, rows };
}
