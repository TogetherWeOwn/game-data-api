import { RANK_FRESH_MS } from "../global/sampler";
import { bucketCheckKey, HOUR_MS } from "./engine";
import {
  HOT_PRODUCTS,
  OPENING_WARM_FIRST_SLOT,
  OPENING_BUCKETS,
  OPENING_FIRST_BUCKET,
  OPENING_HOT_SHARDS,
  OPENING_WARM_SHARDS,
  openingHotBucket,
  openingWarmBucket,
  openingWarmSlot,
  steamPopularity,
  WARM_PRODUCTS,
} from "./heat";
import { acquireLease } from "./lease";
import type { PriceRefreshMessage } from "./types";

/**
 * Unfinished opening buckets are queued again on later ticks for this long. After that the
 * normal 4/12/24 h schedule has read every app at least once since the start.
 */
export const OPENING_WINDOW_MS = 12 * HOUR_MS;

export interface OpeningPlan {
  messages: PriceRefreshMessage[];
  /** Hours since the confirmed start, counted from 0; null outside an opening window. */
  slot: number | null;
  /** App and region checks queued this tick. */
  hotChecks: number;
  warmChecks: number;
  /** Unfinished bucket and region pairs left for a later tick by the per-tick limit. */
  deferred: number;
  rowsRead: number;
}

const emptyPlan = (slot: number | null): OpeningPlan => ({ messages: [], slot, hotChecks: 0, warmChecks: 0, deferred: 0, rowsRead: 0 });

/**
 * Extra reads after a confirmed store-wide Steam sale starts: the HOT apps from the first tick, the
 * WARM apps in one of the next five. A bucket and region is done once it has a successful read since
 * the start, so a slot lost to back-off, failed upstream reads or a missed tick is queued again.
 * A moved event starts over and a cancelled one stops. A repeated delivery of the same tick queues nothing.
 */
export async function dueSteamOpeningMessages(
  db: D1Database,
  productIds: readonly string[],
  regions: readonly string[],
  now: number,
): Promise<OpeningPlan> {
  const event = await db.prepare(
    `SELECT id, starts_at FROM price_sale_event
     WHERE store = 'steam' AND source_url IS NOT NULL AND region IS NULL AND cancelled_at IS NULL
       AND starts_at > ?1 - ?2 AND starts_at <= ?1 AND ?1 < ends_at
     ORDER BY starts_at DESC, id LIMIT 1`,
  ).bind(now, OPENING_WINDOW_MS).first<{ id: string; starts_at: number }>();
  if (event === null) return emptyPlan(null);
  const slot = Math.floor((now - event.starts_at) / HOUR_MS);
  if (!await acquireLease(db, `steam-opening:${event.id}:${event.starts_at}:${slot}`, now, OPENING_WINDOW_MS)) {
    return emptyPlan(slot);
  }

  const keys = Array.from({ length: OPENING_BUCKETS }, (_, index) => bucketCheckKey(OPENING_FIRST_BUCKET + index));
  const [ranked, done] = await db.batch<{ product_id: string; region: string; check_key: string }>([
    db.prepare(
      `SELECT CAST(appid AS TEXT) AS product_id FROM global_app
       WHERE peak_24h > 0 AND sampled_at > ?1 ORDER BY peak_24h DESC, appid LIMIT ?2`,
    ).bind(now - RANK_FRESH_MS, WARM_PRODUCTS),
    db.prepare(
      `SELECT region, check_key FROM price_check
       WHERE store = 'steam' AND region IN (SELECT value FROM json_each(?1))
         AND check_key IN (SELECT value FROM json_each(?2)) AND last_success_at >= ?3`,
    ).bind(JSON.stringify(regions), JSON.stringify(keys), event.starts_at),
  ]);
  const finished = new Set(done.results.map((row) => `${row.region}|${row.check_key}`));
  const popularity = steamPopularity(productIds, ranked.results.map((row) => row.product_id));
  const buckets = new Map<number, string[]>();
  for (const id of productIds) {
    const rank = popularity.get(id) ?? Infinity;
    const bucket = rank <= HOT_PRODUCTS ? openingHotBucket(id)
      : rank <= WARM_PRODUCTS && slot >= OPENING_WARM_FIRST_SLOT + openingWarmSlot(id) ? openingWarmBucket(id)
      : null;
    if (bucket === null) continue;
    const group = buckets.get(bucket) ?? [];
    group.push(id);
    buckets.set(bucket, group);
  }

  // Lower buckets first: HOT, then WARM in slot order.
  const plan: OpeningPlan = { ...emptyPlan(slot), rowsRead: (ranked.meta.rows_read ?? 0) + (done.meta.rows_read ?? 0) };
  // Catching up after back-off or failures never queues more than one regular WARM slot per region.
  const queued = new Map<string, number>();
  for (const [bucket, ids] of [...buckets].sort(([a], [b]) => a - b)) {
    for (const region of regions) {
      if (finished.has(`${region}|${bucketCheckKey(bucket)}`)) continue;
      const count = queued.get(region) ?? 0;
      if (count >= OPENING_WARM_SHARDS) {
        plan.deferred += 1;
        continue;
      }
      queued.set(region, count + 1);
      plan.messages.push({ kind: "price.refresh", store: "steam", region, bucket, productIds: ids, scheduledAt: now });
      if (bucket < OPENING_FIRST_BUCKET + OPENING_HOT_SHARDS) plan.hotChecks += ids.length;
      else plan.warmChecks += ids.length;
    }
  }
  return plan;
}
