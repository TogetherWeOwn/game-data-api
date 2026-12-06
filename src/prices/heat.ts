import { alertLimitSql, currentAlertKey } from "../alerts/limits";
import { RANK_FRESH_MS } from "../global/sampler";
import { EXAMPLE_GAME, STEAM_WINTER_SALE_2026 } from "../public-api";
import { BUCKETS, HOUR_MS, bucketCheckKey, bucketOf } from "./engine";
import { STEAM_REGIONS } from "./steam";
import type { PriceRefreshMessage } from "./types";

export const STEAM_DAILY_HOURS = 24;
export const HOT_HOURS = 4;
export const WARM_HOURS = 12;
export const HOT_PRODUCTS = 500;
export const WARM_PRODUCTS = 5_000;
export const SALE_LOOKAHEAD_MS = 48 * HOUR_MS;
/**
 * Apps with a verified price-alert rule are checked on the HOT cadence so a paid webhook fires within
 * hours of the store change. The newest rules win when either cap is reached; the rest keep their
 * normal cadence. Extra reads per region and hour: at most WATCHED_PER_HOUR apps, so up to four more
 * storefront calls (a few more when a shard rounds up).
 */
export const WATCHED_PER_HOUR = 400;
/** Rules read per hour, newest first, which bounds the catalog lookups behind them. */
export const WATCH_RULE_SCAN = 4_000;
const MAX_MERGE_HOPS = 32;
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
/** Warm opening slots start this many hours after the start (hour 0 is the HOT slot). */
export const OPENING_WARM_FIRST_SLOT = 1;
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

const WATCHED_SQL = `WITH RECURSIVE scoped(game_id, region, created_at) AS MATERIALIZED (
       SELECT alert.game_id, alert.region, alert.created_at
       FROM price_alerts alert
       JOIN api_keys k ON k.id = alert.key_id JOIN accounts a ON a.id = k.account_id
       WHERE alert.verified_at IS NOT NULL AND alert.game_id <> '' AND alert.store IN ('', 'steam')
         AND alert.region || ':' || alert.currency IN (SELECT value FROM json_each(?1))
         AND ${currentAlertKey("?2")} AND (${alertLimitSql("deliveriesPerDay")}) > 0
       ORDER BY alert.created_at DESC, alert.id LIMIT ?3
     ), chain(root, id, hops) AS (
       SELECT game_id, game_id, 0 FROM scoped GROUP BY game_id
       UNION ALL
       SELECT chain.root, g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
       WHERE g.merged_into IS NOT NULL AND chain.hops < ${MAX_MERGE_HOPS}
     ), members(root, id, hops) AS (
       SELECT chain.root, chain.id, 0 FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
       UNION ALL
       SELECT members.root, g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id
       WHERE members.hops < ${MAX_MERGE_HOPS}
     )
     SELECT ext.external_id AS product_id, scoped.region, MAX(scoped.created_at) AS newest
     FROM scoped JOIN members ON members.root = scoped.game_id
     JOIN game_external_ids ext ON ext.game_id = members.id AND ext.provider = 'steam'
     GROUP BY ext.external_id, scoped.region`;

/**
 * Steam apps a current paid key watches, per region, with the creation time of the newest rule that
 * covers them. A rule on a game covers every Steam app of its merged games. A store-wide Steam rule is
 * left out: it matches the whole catalog and would take the cap from the apps people picked.
 */
async function watchedSteamApps(
  db: D1Database,
  candidates: ReadonlySet<string>,
  regions: readonly string[],
  now: number,
): Promise<{ byRegion: Map<string, Map<string, number>>; rowsRead: number }> {
  const byRegion = new Map<string, Map<string, number>>();
  // A rule fires only on its region's own currency, so one in another currency never needs a read.
  const scopes = STEAM_REGIONS.filter((region) => regions.includes(region.code)).map((region) => `${region.code}:${region.currency}`);
  let result: D1Result<{ product_id: string; region: string; newest: number }>;
  try {
    result = await db.prepare(WATCHED_SQL)
    .bind(JSON.stringify(scopes), new Date(now).toISOString(), WATCH_RULE_SCAN).all<{ product_id: string; region: string; newest: number }>();
  } catch (error) {
    // The HOT and WARM plan does not depend on alert data: a failed rule read only skips the watched apps.
    console.error({ event: "price_watched_read_failed", error: String(error) });
    return { byRegion, rowsRead: 0 };
  }
  for (const row of result.results) {
    if (!candidates.has(row.product_id)) continue;
    const apps = byRegion.get(row.region) ?? new Map<string, number>();
    apps.set(row.product_id, row.newest);
    byRegion.set(row.region, apps);
  }
  return { byRegion, rowsRead: result.meta.rows_read ?? 0 };
}

export async function dueSteamHeatMessages(
  db: D1Database,
  productIds: readonly string[],
  regions: readonly string[],
  now: number,
): Promise<{
  messages: PriceRefreshMessage[]; hotDue: number; warmDue: number; watchedDue: number; watchedSkipped: number;
  rowsRead: number;
}> {
  const hour = Math.floor(now / HOUR_MS) % STEAM_DAILY_HOURS;
  const candidates = productIds.filter((id) => {
    const offset = (hour - bucketOf(id) % STEAM_DAILY_HOURS + STEAM_DAILY_HOURS) % STEAM_DAILY_HOURS;
    return offset > 0 && offset % HOT_HOURS === 0;
  });
  if (candidates.length === 0) return { messages: [], hotDue: 0, warmDue: 0, watchedDue: 0, watchedSkipped: 0, rowsRead: 0 };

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
  const watched = await watchedSteamApps(db, new Set(candidates), regions, now);
  // Per region, the apps due this hour. HOT and WARM are the same in every region; watched apps are not.
  const due = new Map<string, Map<number, string[]>>(regions.map((region) => [region, new Map()]));
  const add = (region: string, id: string) => {
    const bucket = extraBucket(id, hour);
    const buckets = due.get(region);
    const group = buckets?.get(bucket) ?? [];
    group.push(id);
    buckets?.set(bucket, group);
  };
  let hotDue = 0;
  let warmDue = 0;
  const common: string[] = [];
  for (const id of candidates) {
    const rank = popularity.get(id) ?? Infinity;
    if (rank <= HOT_PRODUCTS || sales.has(id)) {
      hotDue += 1;
    } else if (rank <= WARM_PRODUCTS && (hour - bucketOf(id)) % WARM_HOURS === 0) {
      warmDue += 1;
    } else {
      continue;
    }
    common.push(id);
  }
  const commonSet = new Set(common);
  let watchedDue = 0;
  let watchedSkipped = 0;
  for (const region of regions) {
    for (const id of common) add(region, id);
    const extras = [...(watched.byRegion.get(region) ?? [])].filter(([id]) => !commonSet.has(id))
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    for (const [id] of extras.slice(0, WATCHED_PER_HOUR)) add(region, id);
    watchedDue += Math.min(extras.length, WATCHED_PER_HOUR);
    watchedSkipped += Math.max(0, extras.length - WATCHED_PER_HOUR);
  }
  const bucketIds = [...new Set(regions.flatMap((region) => [...(due.get(region)?.keys() ?? [])]))].sort((a, b) => a - b);
  const messages = bucketIds.flatMap((bucket) => regions.flatMap((region): PriceRefreshMessage[] => {
    const ids = due.get(region)?.get(bucket);
    return ids ? [{ kind: "price.refresh", store: "steam", region, bucket, productIds: ids, scheduledAt: now }] : [];
  }));
  return {
    messages, hotDue, warmDue, watchedDue, watchedSkipped,
    rowsRead: (ranked.meta.rows_read ?? 0) + (discounted.meta.rows_read ?? 0) + watched.rowsRead,
  };
}
