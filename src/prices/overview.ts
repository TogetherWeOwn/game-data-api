import type { WorkerEnv } from "../env";
import { gogPilotWarmupDay } from "../stores/gog/pilot-window";
import { ESHOP_EXACT_CHECK_PREFIX } from "../stores/eshop/adapter";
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

/** Keep public polling from repeatedly reading the R2 snapshot and live store state. */
export const PRICE_HEALTH_TTL_MS = 60_000;
let cached: { at: number; value: Awaited<ReturnType<typeof priceHealth>> } | null = null;

/**
 * priceHealth reused by every request of this isolate for PRICE_HEALTH_TTL_MS. Only a resolved
 * summary is kept: a Worker must not await another request's I/O, so concurrent misses each read.
 */
export async function cachedPriceHealth(env: Pick<WorkerEnv, "DB" | "DATA" | "GOG_US_HOT_PILOT_DAY">, now: number) {
  if (cached !== null && now >= cached.at && now - cached.at < PRICE_HEALTH_TTL_MS) {
    return cached.value;
  }
  const value = await loadPriceHealth(env.DB, now, readPriceSnapshot(env.DATA, now), env.GOG_US_HOT_PILOT_DAY);
  cached = { at: now, value };
  return value;
}

interface HealthRow {
  store: string;
  state: "ok" | "blocked";
  blocked_until: number | null;
}

const stores = JSON.stringify(Object.keys(ADAPTERS));
const signalOnly = JSON.stringify(Object.values(ADAPTERS).filter((adapter) =>
  adapter.mode === "listing" && adapter.listingIsSignalOnly === true,
).map((adapter) => adapter.store));

/**
 * Count a direct product read or a check that confirmed a current price. A signal listing
 * records a confirmation only when it matches the signal already validated by a product read.
 */
function storesWithFreshPrices(db: D1Database, cutoff: number): D1PreparedStatement {
  return db.prepare(
    `SELECT value AS store FROM json_each(?1) AS stores
     WHERE (stores.value IN (SELECT value FROM json_each(?2)) AND EXISTS (
       SELECT 1 FROM listing_signal AS signal CROSS JOIN price_current AS current
       WHERE signal.store = stores.value AND signal.read_at > ?3
         AND current.store = signal.store AND current.region = signal.region
         AND current.product_id = signal.product_id AND current.status = 'priced'
     )) OR EXISTS (
       SELECT 1 FROM price_check AS checks
       WHERE checks.store = stores.value AND checks.last_success_at > ?3 AND checks.confirmed_count > 0
         AND EXISTS (
           SELECT 1 FROM json_each(checks.confirmed) AS confirmed
           CROSS JOIN price_current AS current
           WHERE confirmed.value > ?3 AND current.store = checks.store AND current.region = checks.region
             AND current.product_id = confirmed.key AND current.status = 'priced'
         )
     )`,
  ).bind(stores, signalOnly, cutoff);
}

interface PriceSnapshot {
  at: number;
  stores: string[];
  // Snapshots written before the check summary was added still carry freshness.
  checks?: CheckSummary[];
}

const FRESHNESS_KEY = "store-health/price-freshness.json";

async function observePrices(db: D1Database, at: number): Promise<PriceSnapshot> {
  const [fresh, checks] = await db.batch<{ store: string } | CheckSummary>([
    storesWithFreshPrices(db, at - DAY_MS),
    db.prepare(`SELECT store, MAX(checked_at) AS last_checked_at, MAX(last_success_at) AS last_success_at,
                  MIN(last_success_at) AS earliest_success_at FROM price_check
                WHERE store <> 'eshop' OR substr(check_key, 1, length(?1)) <> ?1
                GROUP BY store`).bind(ESHOP_EXACT_CHECK_PREFIX),
  ]);
  return { at, stores: fresh.results.map(({ store }) => store), checks: checks.results as CheckSummary[] };
}

/** Once per cron, so public polling never scans refresh units or their confirmation maps. */
export async function snapshotPriceFreshness(env: Pick<WorkerEnv, "DB" | "DATA">, at: number): Promise<void> {
  const snapshot = await observePrices(env.DB, at);
  await env.DATA.put(FRESHNESS_KEY, JSON.stringify(snapshot));
}

async function readPriceSnapshot(data: R2Bucket, now: number): Promise<PriceSnapshot | null> {
  try {
    const snapshot = await (await data.get(FRESHNESS_KEY))?.json<PriceSnapshot>();
    return snapshot === undefined || snapshot.at > now ? null : snapshot;
  } catch {
    return null;
  }
}

/** The operator view can compute price freshness on demand. */
export function priceHealth(env: Pick<WorkerEnv, "DB" | "GOG_US_HOT_PILOT_DAY">, now: number) {
  return loadPriceHealth(env.DB, now, observePrices(env.DB, now), env.GOG_US_HOT_PILOT_DAY);
}

/** Forecasts the two sale boundaries using the current ship gate and the dispatch cadence. */
function canarySchedule(sales: readonly SaleWindow[], gateOpen: boolean, now: number, pilotWarmup: boolean) {
  const sale = sales[0];
  return {
    cadence_hours: canaryCadenceMs(gateOpen, pilotWarmup || (sale !== undefined && sale.starts_at <= now)) / HOUR_MS,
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
 * the live canary and its ship gate (6 passing runs in a row), and block back-off. Public
 * requests use the hourly refresh summary and read the small canary, health and calendar tables in D1.
 */
async function loadPriceHealth(db: D1Database, now: number, snapshot: Promise<PriceSnapshot | null>, pilotDay?: string) {
  const [[canaries, health, sales], observation] = await Promise.all([
    db.batch([
      db.prepare("SELECT * FROM store_canary"),
      db.prepare("SELECT store, state, blocked_until FROM store_health"),
      storeSaleWindows(db, now),
    ]),
    snapshot,
  ]);
  const checkBy = new Map(observation?.checks?.map((row) => [row.store, row]));
  const canaryBy = new Map((canaries.results as CanaryState[]).map((row) => [row.store, row]));
  const healthBy = new Map((health.results as HealthRow[]).map((row) => [row.store, row]));
  const recent = observation !== null && now - observation.at < 2 * HOUR_MS ? observation : null;
  const freshStores = new Set(recent?.stores);

  return Object.fromEntries(
    Object.values(ADAPTERS).map((adapter) => {
      const check = checkBy.get(adapter.store);
      const canary = canaryBy.get(adapter.store);
      const block = healthBy.get(adapter.store);
      const blocked = block?.state === "blocked" && (block.blocked_until ?? 0) > now;
      // Earlier refreshes still count if a late canary failure clears an already-open gate.
      const enabledAt = canary?.enabled_at ?? check?.earliest_success_at;
      let freshness: "pending" | "fresh" | "unknown" | "warming" | "stale" = "pending";
      if (freshStores.has(adapter.store)) freshness = "fresh";
      else if (enabledAt != null) {
        freshness = recent === null ? "unknown" : recent.at - enabledAt < DAY_MS ? "warming" : "stale";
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
                  ...canarySchedule((sales.results as SaleWindow[]).filter(({ store }) => store === adapter.store),
                    canary?.enabled_at != null, now, adapter.store === "gog" && gogPilotWarmupDay(pilotDay, now) !== null),
                },
        },
      ] as const;
    }),
  );
}
