import type { D1Reader, WorkerEnv } from "../env";
import { DAY_MS, HOUR_MS } from "../prices/engine";
import { acquireLease } from "../prices/lease";
import { OPENING_WINDOW_MS } from "../prices/opening";
import { mappingRows, priceRows, rankRows } from "./data";

export const EXPORT_KINDS = ["prices", "ranks", "mappings"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];
export const EXPORT_JOB = "bulk.export";
export const SNAPSHOT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const NDJSON = "application/x-ndjson";

const EXPORTS = "exports/v1";
const BUILD_LEASE = 16 * 60_000; // Longer than the queue consumer's 15-minute invocation.
const ENQUEUE_LEASE = 60_000;
const PART_BYTES = 8 * 1024 * 1024; // R2 requires at least 5 MiB for each non-final part.

export function isExportKind(value: unknown): value is ExportKind {
  return EXPORT_KINDS.some((kind) => value === kind);
}

export const snapshotKey = (kind: ExportKind, id: string) => `${EXPORTS}/files/${kind}/${id}.ndjson`;
const latestKey = (kind: ExportKind) => `${EXPORTS}/latest/${kind}`;

/** Price and mapping exports are refreshed on demand once they are this old. */
const REFRESH_AGE = 20 * HOUR_MS;
/**
 * While a confirmed Steam sale opens, prices change with the hourly opening reads, the first of which
 * land minutes after the start. A snapshot older than the floor is rebuilt on demand but still served
 * until the replacement is ready. The first half hour has a short floor so a build that ran before
 * any opening drop landed is replaced within minutes. One hour is the cadence of the reads, so a
 * shorter floor after that would rebuild without new data. A build reads about 250,000 D1 rows at
 * 10,000 tracked apps in six regions and takes about a second on local D1, far inside the build lease
 * (test/exports-sale-opening-replay.test.ts).
 */
export const SALE_START_WINDOW_MS = 30 * 60_000;
export const SALE_START_REFRESH_AGE = 10 * 60_000;
export const SALE_OPENING_REFRESH_AGE = HOUR_MS;
/** After the opening window and until this long after the start, the floor is SALE_RAMP_REFRESH_AGE. */
export const SALE_RAMP_END_MS = 48 * HOUR_MS;
export const SALE_RAMP_REFRESH_AGE = 4 * HOUR_MS;

/**
 * Start of the confirmed store-wide Steam sale that is open now, or null. The same rows set the
 * store's canary cadence and the sale calendar; a cancelled, unconfirmed or regional row does not count.
 */
export async function openSteamSaleStart(db: D1Reader, now: number): Promise<number | null> {
  const event = await db.prepare(`SELECT starts_at FROM price_sale_event
    WHERE store = 'steam' AND source_url IS NOT NULL AND region IS NULL AND cancelled_at IS NULL
      AND starts_at <= ?1 AND ?1 < ends_at ORDER BY starts_at DESC LIMIT 1`).bind(now).first<{ starts_at: number }>();
  return event?.starts_at ?? null;
}

/** The snapshot to serve for a dataset, or null when none may be served. */
export async function latestExport(bucket: R2Bucket, kind: ExportKind, now: number, db: D1Reader) {
  const latest = await bucket.head(latestKey(kind));
  const meta = latest?.customMetadata;
  if (!meta || !SNAPSHOT_ID.test(meta.id)) return null;
  const asOf = Number(meta.asOf);
  // Ranks are rebuilt on demand each hour. Reuse an up-to-three-hour-old source
  // snapshot if the sampling job hasn't produced a newer one yet.
  const maxAge = kind === "ranks" ? 3 * HOUR_MS : DAY_MS;
  if (now - asOf >= maxAge) return null;
  let refreshAge = REFRESH_AGE;
  if (kind === "prices") {
    const opened = await openSteamSaleStart(db, now);
    if (opened !== null) {
      // A snapshot taken before the sale opened has none of its drops. Treat it as missing so the
      // caller prepares a new one instead of handing the old file out.
      if (asOf < opened) return null;
      const since = now - opened;
      refreshAge = since < SALE_START_WINDOW_MS ? SALE_START_REFRESH_AGE
        : since < OPENING_WINDOW_MS ? SALE_OPENING_REFRESH_AGE
        : since < SALE_RAMP_END_MS ? SALE_RAMP_REFRESH_AGE : REFRESH_AGE;
    }
  }
  const refresh = kind === "ranks" ? now - latest.uploaded.getTime() >= HOUR_MS : now - asOf >= refreshAge;
  return { id: meta.id, asOf, rows: Number(meta.rows), bytes: Number(meta.bytes), refresh };
}

export async function enqueueExport(env: WorkerEnv, kind: ExportKind, now: number) {
  const lease = `bulk.export.enqueue:${kind}`;
  const active = await env.DB.prepare("SELECT 1 FROM job_lease WHERE name IN (?1, ?2) AND leased_until > ?3 LIMIT 1")
    .bind(lease, `bulk.export.build:${kind}`, now).first();
  if (active || !(await acquireLease(env.DB, lease, now, ENQUEUE_LEASE))) return;
  try {
    await env.REFRESH_QUEUE.send({ kind: EXPORT_JOB, dataset: kind });
  } catch (error) {
    await env.DB.prepare("DELETE FROM job_lease WHERE name = ?1 AND leased_until = ?2").bind(lease, now + ENQUEUE_LEASE).run();
    throw error;
  }
}

/** Buffer only one fixed-size part. The final key becomes readable only after a complete upload. */
async function writeRows(bucket: R2Bucket, key: string, rows: AsyncIterable<object> | Iterable<object>) {
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(PART_BYTES);
  const httpMetadata = { contentType: NDJSON };
  let used = 0;
  let count = 0;
  let bytes = 0;
  let upload: R2MultipartUpload | undefined;
  const parts: R2UploadedPart[] = [];
  try {
    for await (const row of rows) {
      const line = encoder.encode(JSON.stringify(row) + "\n");
      if (line.length > buffer.length) throw new Error("export_row_too_large");
      if (used + line.length > buffer.length) {
        const remaining = buffer.length - used;
        buffer.set(line.subarray(0, remaining), used);
        upload ??= await bucket.createMultipartUpload(key, { httpMetadata });
        parts.push(await upload.uploadPart(parts.length + 1, buffer));
        buffer.set(line.subarray(remaining));
        used = line.length - remaining;
      } else {
        buffer.set(line, used);
        used += line.length;
      }
      bytes += line.length;
      count++;
    }
    const last = buffer.subarray(0, used);
    if (upload) {
      parts.push(await upload.uploadPart(parts.length + 1, last));
      await upload.complete(parts);
    } else {
      await bucket.put(key, last, { httpMetadata });
    }
  } catch (error) {
    await upload?.abort().catch(() => undefined);
    throw error;
  }
  return { rows: count, bytes };
}

export async function buildExport(env: WorkerEnv, kind: unknown, now: number) {
  if (!isExportKind(kind)) return { result: "invalid_dataset" };
  const lease = `bulk.export.build:${kind}`;
  if (!(await acquireLease(env.DB, lease, now, BUILD_LEASE))) return { result: "already_building" };
  try {
    const latest = await latestExport(env.DATA, kind, now, env.DB);
    if (latest && !latest.refresh) return { result: "already_ready" };
    const rank = kind === "ranks" ? await rankRows(env.DB, now) : null;
    if (kind === "ranks" && !rank) return { result: "no_new_ranks" };
    if (rank && rank.asOf === latest?.asOf) {
      await publishLatest(env.DATA, kind, latest);
      return { result: "no_new_ranks" };
    }
    const usage = { d1_rows_read: 0 };
    const rows = rank?.rows ?? (kind === "prices" ? priceRows(env.DB, now, usage) : mappingRows(env.DB));
    const id = crypto.randomUUID();
    const counts = await writeRows(env.DATA, snapshotKey(kind, id), rows);
    await publishLatest(env.DATA, kind, { id, asOf: rank?.asOf ?? now, ...counts });
    return { result: "published", dataset: kind, ...counts, ...(kind === "prices" ? usage : {}) };
  } finally {
    await env.DB.prepare("DELETE FROM job_lease WHERE name = ?1 AND leased_until = ?2").bind(lease, now + BUILD_LEASE).run();
  }
}

async function publishLatest(bucket: R2Bucket, kind: ExportKind, { id, asOf, rows, bytes }: {
  id: string; asOf: number; rows: number; bytes: number;
}) {
  await bucket.put(latestKey(kind), "", {
    customMetadata: { id, asOf: String(asOf), rows: String(rows), bytes: String(bytes) },
  });
}
