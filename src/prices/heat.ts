import { RANK_FRESH_MS } from "../global/sampler";
import { EXAMPLE_GAME, STEAM_WINTER_SALE_2026 } from "../public-api";
import { BUCKETS, HOUR_MS, bucketCheckKey, bucketOf } from "./engine";
import type { PriceRefreshMessage } from "./types";

export const STEAM_DAILY_HOURS = 24;
const HOT_HOURS = 4;
const WARM_HOURS = 12;
export const HOT_PRODUCTS = 500;
export const WARM_PRODUCTS = 5_000;
const SALE_LOOKAHEAD_MS = 48 * HOUR_MS;
// Spread the extra reads over two independent queue jobs per region and hour. These bucket IDs
// follow the legacy range, so old messages and confirmations still use their original keys.
const EXTRA_SHARDS = 2;
export const STEAM_OPENING_BUCKET = BUCKETS + STEAM_DAILY_HOURS * EXTRA_SHARDS;
export const STEAM_OPENING_SLOT = Date.parse(STEAM_WINTER_SALE_2026.startsAt) + 7 * 60_000;
export const STEAM_OPENING_APP_IDS: readonly string[] = [EXAMPLE_GAME.steamAppId, "620"];
export const STEAM_OPENING_MARKETS: readonly string[] = ["us", "gb"];
/** Opening checks must confirm by 18:30 UTC; a retry is only worth sending if it can finish by then. */
export const STEAM_OPENING_DEADLINE = STEAM_OPENING_SLOT + 23 * 60_000;
const OPENING_RETRY_LATEST = STEAM_OPENING_DEADLINE - 3 * 60_000;

/**
 * When an opening read was blocked or skipped for back-off, the delay (seconds) that lands one retry
 * just after the back-off ends, or null when that retry could not finish before the deadline.
 */
export function steamOpeningRetryDelay(blockedUntil: number | null, now: number, jitterMs: number): number | null {
  const at = Math.max(blockedUntil ?? now, now) + jitterMs;
  return at <= OPENING_RETRY_LATEST ? Math.max(1, Math.ceil((at - now) / 1000)) : null;
}

export function isSteamOpeningRefresh(message: PriceRefreshMessage): boolean {
  return message.store === "steam" && message.bucket === STEAM_OPENING_BUCKET && message.scheduledAt === STEAM_OPENING_SLOT
    && STEAM_OPENING_MARKETS.includes(message.region) && Array.isArray(message.productIds)
    && message.productIds.length > 0 && message.productIds.length <= STEAM_OPENING_APP_IDS.length
    && new Set(message.productIds).size === message.productIds.length
    && message.productIds.every((id) => STEAM_OPENING_APP_IDS.includes(id));
}

function extraBucket(productId: string, hour: number): number {
  return BUCKETS + hour * EXTRA_SHARDS + Math.floor(bucketOf(productId) / STEAM_DAILY_HOURS) % EXTRA_SHARDS;
}

/** Stable across promotions and demotions: old confirmations can age out in the normal way. */
export function steamCheckKeys(productId: string): string[] {
  const bucket = bucketOf(productId);
  const keys = [bucketCheckKey(bucket)];
  for (let offset = HOT_HOURS; offset < STEAM_DAILY_HOURS; offset += HOT_HOURS) {
    keys.push(bucketCheckKey(extraBucket(productId, (bucket + offset) % STEAM_DAILY_HOURS)));
  }
  if (STEAM_OPENING_APP_IDS.includes(productId)) keys.push(bucketCheckKey(STEAM_OPENING_BUCKET));
  keys.push(bucketCheckKey(openingHotBucket(productId)), bucketCheckKey(openingWarmBucket(productId)));
  return keys;
}

// Sale opening reads (src/prices/opening.ts) use their own range after the HOT/WARM extras and the
// example opening check (STEAM_OPENING_BUCKET). HOT apps go in the first slot after a confirmed
// store-wide start, WARM apps in one of the next five. A second hash keeps shards even.
export const OPENING_WARM_SLOTS = 5;
export const OPENING_HOT_SHARDS = 8;
export const OPENING_WARM_SHARDS = 12;
export const OPENING_FIRST_BUCKET = STEAM_OPENING_BUCKET + 1;
export const OPENING_BUCKETS = OPENING_HOT_SHARDS + OPENING_WARM_SLOTS * OPENING_WARM_SHARDS;

/** 0 to OPENING_WARM_SLOTS - 1: the warm opening slot, counted from the second hour. */
export function openingWarmSlot(productId: string): number {
  return bucketOf(productId) % OPENING_WARM_SLOTS;
}

export function openingHotBucket(productId: string): number {
  return OPENING_FIRST_BUCKET + bucketOf(`opening:${productId}`) % OPENING_HOT_SHARDS;
}

export function openingWarmBucket(productId: string): number {
  return OPENING_FIRST_BUCKET + OPENING_HOT_SHARDS + openingWarmSlot(productId) * OPENING_WARM_SHARDS
    + bucketOf(`opening:${productId}`) % OPENING_WARM_SHARDS;
}

/** Popularity within the tracked catalog. Fill gaps in recent player data with Steam's own order. */
export function steamPopularity(productIds: readonly string[], ranked: readonly string[]): Map<string, number> {
  const tracked = new Set(productIds);
  const order = new Set([...ranked.filter((id) => tracked.has(id)), ...productIds]);
  return new Map([...order].map((id, rank) => [id, rank + 1]));
}

export async function dueSteamHeatMessages(
  db: D1Database,
  productIds: readonly string[],
  regions: readonly string[],
  now: number,
): Promise<{ messages: PriceRefreshMessage[]; hotDue: number; warmDue: number; rowsRead: number }> {
  const hour = Math.floor(now / HOUR_MS) % STEAM_DAILY_HOURS;
  const candidates = productIds.filter((id) => {
    const offset = (hour - bucketOf(id) % STEAM_DAILY_HOURS + STEAM_DAILY_HOURS) % STEAM_DAILY_HOURS;
    return offset > 0 && offset % HOT_HOURS === 0;
  });
  if (candidates.length === 0) return { messages: [], hotDue: 0, warmDue: 0, rowsRead: 0 };

  const [ranked, discounted] = await db.batch<{ product_id: string }>([
    db.prepare(
      `SELECT CAST(appid AS TEXT) AS product_id FROM global_app
       WHERE peak_24h > 0 AND sampled_at > ?1 ORDER BY peak_24h DESC, appid LIMIT ?2`,
    ).bind(now - RANK_FRESH_MS, WARM_PRODUCTS),
    db.prepare(
      `SELECT id.value AS product_id FROM json_each(?1) AS id
       WHERE EXISTS (
         SELECT 1 FROM price_current AS price
         WHERE price.store = 'steam' AND price.product_id = id.value AND price.status = 'priced'
           AND (price.discount_percent > 0 OR price.sale_ends_at > ?2 AND price.sale_ends_at <= ?3)
       )`,
    ).bind(JSON.stringify(candidates), now, now + SALE_LOOKAHEAD_MS),
  ]);
  const popularity = steamPopularity(productIds, ranked.results.map((row) => row.product_id));
  const sales = new Set(discounted.results.map((row) => row.product_id));
  const buckets = new Map<number, string[]>();
  let hotDue = 0;
  let warmDue = 0;
  for (const id of candidates) {
    const rank = popularity.get(id) ?? Infinity;
    if (rank <= HOT_PRODUCTS || sales.has(id)) {
      hotDue += 1;
    } else if (rank <= WARM_PRODUCTS && (hour - bucketOf(id)) % WARM_HOURS === 0) {
      warmDue += 1;
    } else {
      continue;
    }
    const bucket = extraBucket(id, hour);
    const group = buckets.get(bucket) ?? [];
    group.push(id);
    buckets.set(bucket, group);
  }
  const messages = [...buckets].flatMap(([bucket, ids]) => regions.map((region): PriceRefreshMessage => ({
    kind: "price.refresh", store: "steam", region, bucket, productIds: ids, scheduledAt: now,
  })));
  return { messages, hotDue, warmDue, rowsRead: (ranked.meta.rows_read ?? 0) + (discounted.meta.rows_read ?? 0) };
}
