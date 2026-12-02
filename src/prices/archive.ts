import type { WorkerEnv } from "../env";
import { DAY_MS, utcDay } from "./engine";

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

/**
 * Exports one UTC day of price changes to R2 as NDJSON parts of at most PAGE rows
 * (history/<store>/YYYY/MM/DD/part-NNNNN.ndjson), then the completion marker. Memory stays one
 * page; a re-run rewrites the same keys. D1 stays the source of truth. There is deliberately no
 * index on observed_at: it would double the rows written per change, and this keyset scan is
 * reads only.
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
