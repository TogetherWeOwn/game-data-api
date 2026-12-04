import type { WorkerEnv } from "../env";
import { ADAPTERS, DAY_MS, HOUR_MS } from "./engine";
import { canaryCadenceMs, type CanaryState } from "./listing";
import { storeSaleWindows, type SaleWindow } from "./sale-calendar";

const iso = (epochMs: number | null | undefined): string | null =>
  epochMs === null || epochMs === undefined ? null : new Date(epochMs).toISOString();

interface CheckSummary {
  store: string;
  last_checked_at: number | null;
  last_success_at: number | null;
  earliest_success_at: number | null;
}

/**
 * GET /v1/health is public and uncached, and the price_check summary reads every refresh unit
 * (about 770 rows for Steam alone). Each isolate reuses one summary for this long, so polling
 * cannot multiply D1 reads.
 */
export const PRICE_HEALTH_TTL_MS = 60_000;
let cached: { at: number; value: Awaited<ReturnType<typeof priceHealth>> } | null = null;

/**
 * priceHealth reused by every request of this isolate for PRICE_HEALTH_TTL_MS. Only a resolved
 * summary is kept: a Worker must not await another request's I/O, so concurrent misses each read.
 */
export async function cachedPriceHealth(env: Pick<WorkerEnv, "DB" | "DATA">, now: number) {
  if (cached !== null && now >= cached.at && now - cached.at < PRICE_HEALTH_TTL_MS) {
    return cached.value;
  }
  const value = await loadPriceHealth(env.DB, now, readFreshness(env.DATA, now));
  cached = { at: now, value };
  return value;
}

interface HealthRow {
  store: string;
  state: "ok" | "blocked";
  blocked_until: number | null;
}

const stores = Object.values(ADAPTERS);
const signalOnly = JSON.stringify(stores.filter((adapter) =>
  adapter.mode === "listing" && adapter.listingIsSignalOnly === true,
).map((adapter) => adapter.store));
const storesWithChecks = JSON.stringify(stores.filter((adapter) =>
  adapter.mode !== "listing" || adapter.listingIsSignalOnly !== true,
).map((adapter) => adapter.store));

/**
 * A fresh price can be unchanged. Empty listing pages, unpriced offers and index-only
 * signals cannot satisfy freshness. Stop at the first qualifying confirmation per store.
 */
function storesWithFreshPrices(db: D1Database, cutoff: number): D1PreparedStatement {
  return db.prepare(
    `SELECT value AS store FROM json_each(?1) AS stores
     WHERE EXISTS (
       SELECT 1 FROM price_check AS checks
       WHERE checks.store = stores.value AND checks.last_success_at > ?3 AND checks.confirmed_count > 0
         AND EXISTS (
           SELECT 1 FROM json_each(checks.confirmed) AS confirmed
           CROSS JOIN price_current AS current
           WHERE confirmed.value > ?3 AND current.store = checks.store AND current.region = checks.region
             AND current.product_id = confirmed.key AND current.status = 'priced'
         )
     )
     UNION ALL
     SELECT value AS store FROM json_each(?2) AS stores
     WHERE EXISTS (
       SELECT 1 FROM listing_signal AS signal CROSS JOIN price_current AS current
       WHERE signal.store = stores.value AND signal.read_at > ?3
         AND current.store = signal.store AND current.region = signal.region
         AND current.product_id = signal.product_id AND current.status = 'priced'
     )`,
  ).bind(storesWithChecks, signalOnly, cutoff);
}

interface FreshnessSnapshot {
  at: number;
  stores: string[];
}

const FRESHNESS_KEY = "store-health/price-freshness.json";

async function observeFreshness(db: D1Database, at: number): Promise<FreshnessSnapshot> {
  const { results } = await storesWithFreshPrices(db, at - DAY_MS).all<{ store: string }>();
  return { at, stores: results.map(({ store }) => store) };
}

/** Once per cron, so public polling never expands per-product confirmation maps. */
export async function snapshotPriceFreshness(env: Pick<WorkerEnv, "DB" | "DATA">, at: number): Promise<void> {
  const snapshot = await observeFreshness(env.DB, at);
  await env.DATA.put(FRESHNESS_KEY, JSON.stringify(snapshot));
}

async function readFreshness(data: R2Bucket, now: number): Promise<FreshnessSnapshot | null> {
  try {
    const snapshot = await (await data.get(FRESHNESS_KEY))?.json<FreshnessSnapshot>();
    return snapshot === undefined || snapshot.at > now || now - snapshot.at >= 2 * HOUR_MS ? null : snapshot;
  } catch {
    return null;
  }
}

/** The operator view can compute price freshness on demand. */
export function priceHealth(env: Pick<WorkerEnv, "DB">, now: number) {
  return loadPriceHealth(env.DB, now, observeFreshness(env.DB, now));
}

/** Forecasts the two sale boundaries using the current ship gate and the dispatch cadence. */
function canarySchedule(sales: readonly SaleWindow[], gateOpen: boolean, now: number) {
  const sale = sales[0];
  return {
    cadence_hours: canaryCadenceMs(gateOpen, sale !== undefined && sale.starts_at <= now) / HOUR_MS,
    sale_window: sale === undefined ? null : {
      starts_at: iso(sale.starts_at),
      ends_at: iso(sale.ends_at),
      during_hours: canaryCadenceMs(gateOpen, true) / HOUR_MS,
      after_hours: canaryCadenceMs(gateOpen, sales.some((next) =>
        next.starts_at <= sale.ends_at && next.ends_at > sale.ends_at)) / HOUR_MS,
    },
  };
}

/**
 * Public price-route health for GET /v1/health, per store: when a refresh unit last succeeded,
 * the live canary and its ship gate (6 passing runs in a row), and block back-off. Times and states only, no prices
 * or failure text. Reads price_check (one row per store, region and refresh unit) and the
 * one-row-per-store canary and health tables; GET /v1/health goes through cachedPriceHealth.
 */
async function loadPriceHealth(db: D1Database, now: number, snapshot: Promise<FreshnessSnapshot | null>) {
  const [[checks, canaries, health, sales], observation] = await Promise.all([
    db.batch([
      db.prepare(
        `SELECT store, MAX(checked_at) AS last_checked_at, MAX(last_success_at) AS last_success_at,
           MIN(last_success_at) AS earliest_success_at FROM price_check GROUP BY store`,
      ),
      db.prepare("SELECT * FROM store_canary"),
      db.prepare("SELECT store, state, blocked_until FROM store_health"),
      storeSaleWindows(db, now),
    ]),
    snapshot,
  ]);
  const checkBy = new Map((checks.results as CheckSummary[]).map((row) => [row.store, row]));
  const canaryBy = new Map((canaries.results as CanaryState[]).map((row) => [row.store, row]));
  const healthBy = new Map((health.results as HealthRow[]).map((row) => [row.store, row]));
  const freshStores = new Set(observation?.stores);

  return Object.fromEntries(
    Object.values(ADAPTERS).map((adapter) => {
      const check = checkBy.get(adapter.store);
      const canary = canaryBy.get(adapter.store);
      const block = healthBy.get(adapter.store);
      const blocked = block?.state === "blocked" && (block.blocked_until ?? 0) > now;
      // Earlier refreshes still count if a late canary failure clears an already-open gate.
      const enabledAt = canary?.enabled_at ?? check?.earliest_success_at;
      let freshness = "pending";
      if (freshStores.has(adapter.store)) freshness = "fresh";
      else if (enabledAt != null) {
        freshness = observation === null ? "unknown" : observation.at - enabledAt < DAY_MS ? "warming" : "stale";
      }
      return [
        adapter.store,
        {
          route: adapter.route,
          fetch_step: adapter.fetchStep,
          state: blocked ? "blocked" : "ok",
          ...(blocked ? { blocked_until: iso(block?.blocked_until) } : {}),
          last_checked_at: iso(check?.last_checked_at),
          last_success_at: iso(check?.last_success_at),
          price_freshness: freshness,
          canary:
            adapter.canary === undefined
              ? null
              : {
                  status: canary === undefined ? "pending" : canary.streak_started_at !== null ? "passing" : "failing",
                  last_run_at: iso(canary?.last_run_at),
                  last_pass_at: iso(canary?.last_pass_at),
                  streak_started_at: iso(canary?.streak_started_at),
                  streak_runs: canary?.streak_runs ?? 0,
                  gate_opened_at: iso(canary?.enabled_at),
                  ...canarySchedule((sales.results as SaleWindow[]).filter(({ store }) => store === adapter.store), canary?.enabled_at != null, now),
                },
        },
      ] as const;
    }),
  );
}
