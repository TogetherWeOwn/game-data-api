import type { WorkerEnv } from "../env";
import { DAY_MS, sha256Hex, utcDay } from "./engine";
import type { FetchStep, SourceRoute } from "./types";

const PAGE = 5_000;

interface SnapshotRow {
  product_id: string;
  region: string;
  observed_at: number;
  [column: string]: unknown;
}

export function archivePrefix(store: string, day: string): string {
  return `history/${store}/${day.replaceAll("-", "/")}/`;
}

/** Written last: its presence means the day is fully archived. */
export function archiveMarkerKey(store: string, day: string): string {
  return `${archivePrefix(store, day)}_complete.json`;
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
  if (!skipHead && await bucket.head(key)) return;
  await ensureSource?.();
  const result = await bucket.put(key, JSON.stringify({ ...confirmation, productIds }), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (result !== null) console.log({ event: "price_heartbeat", store, region, products: productIds.length });
}

/**
 * Exports one UTC day of price changes to R2 as NDJSON parts of at most PAGE rows
 * (history/<store>/YYYY/MM/DD/part-NNNNN.ndjson), then the completion marker. Memory stays one
 * page; a re-run rewrites the same keys. Confirmation records have their own prefix and can
 * arrive independently of the changes export. D1 is the source of truth for changes. This
 * read-only keyset scan avoids an observed_at index, which would double writes per change.
 */
export async function archiveDay(env: WorkerEnv, store: string, day: string): Promise<{ parts: number; rows: number }> {
  const start = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(start) || utcDay(start) !== day) {
    throw new Error(`Invalid archive day ${day}`);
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
  await env.DATA.put(archiveMarkerKey(store, day), JSON.stringify({ store, day, parts, rows }), {
    httpMetadata: { contentType: "application/json" },
  });
  console.log({ event: "price_archive_done", store, day, parts, rows });
  return { parts, rows };
}
