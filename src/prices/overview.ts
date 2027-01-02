import type { WorkerEnv } from "../env";
import { gogPilotWarmupDay } from "../stores/gog/pilot-window";
import { ESHOP_EXACT_CHECK_PREFIX } from "../stores/eshop/adapter";
import { ADAPTERS, DAY_MS, HOUR_MS } from "./engine";
import { canaryCadenceMs, type CanaryState } from "./listing";
import { OBSERVED_SALE_SOURCE, observedSaleWindows, type ObservedSaleRow } from "./observed-sale";
import { operatorSaleWindows, storeSaleWindows, type SaleWindow } from "./sale-calendar";

const iso = (epochMs: number | null | undefined): string | null =>
  epochMs === null || epochMs === undefined ? null : new Date(epochMs).toISOString();

interface CheckSummary {
  store: string;
  last_checked_at: number | null;
  last_success_at: number | null;
  earliest_success_at: number | null;
}

export const PRICE_HEALTH_TTL_MS = 60_000;
let cached: { at: number; value: Awaited<ReturnType<typeof priceHealth>> } | null = null;

/** Only a resolved summary is kept: a Worker must not await another request's I/O, so concurrent misses each read. */
export async function cachedPriceHealth(
  env: Pick<WorkerEnv, "DB" | "DATA" | "GOG_US_HOT_PILOT_DAY">,
  now: number,
) {
  if (cached !== null && now >= cached.at && now - cached.at < PRICE_HEALTH_TTL_MS) {
    return cached.value;
  }
  const value = await loadPriceHealth(
    env.DB,
    now,
    readPriceSnapshot(env.DATA, now),
    env.GOG_US_HOT_PILOT_DAY,
  );
  cached = { at: now, value };
  return value;
}

interface HealthRow {
  store: string;
  state: "ok" | "blocked";
  blocked_until: number | null;
}

const stores = Object.keys(ADAPTERS);
const signalOnly = JSON.stringify(
  Object.values(ADAPTERS)
    .filter((adapter) => adapter.mode === "listing" && adapter.listingIsSignalOnly === true)
    .map((adapter) => adapter.store),
);

const confirmedCurrentPrice = `EXISTS (
  SELECT 1 FROM json_each(checks.confirmed) AS confirmed
  CROSS JOIN price_current AS current
  WHERE confirmed.value > ?3 AND current.store = checks.store AND current.region = checks.region
    AND current.product_id = confirmed.key AND current.status = 'priced'
    AND NOT EXISTS (
      SELECT 1 FROM listing_signal AS signal
      WHERE signal.store = current.store AND signal.region = current.region
        AND signal.product_id = current.product_id
        AND (signal.read_at IS NULL OR signal.read_at - signal.read_offset < signal.signal_since)
    )
)`;
const regionalPriceCheck = `store <> 'eshop' OR substr(check_key, 1, length(?4)) <> ?4`;

export interface PriceSnapshot {
  at: number;
  observedAt?: number;
  stores: string[];
  checks?: CheckSummary[];
}

const LEGACY_FRESHNESS_KEY = "store-health/price-freshness.json";
// In-flight invocations on the previous deployment can only write the legacy object.
const FRESHNESS_KEY = "store-health/price-freshness-v2.json";

export async function observePrices(db: D1Database, at: number) {
  const { results, meta } = await db
    .prepare(
      `WITH units AS (
       SELECT store, region, check_key, checked_at, last_success_at,
              (${regionalPriceCheck}) AS in_summary
       FROM active_price_check
     ), summary AS (
       SELECT store,
              MAX(checked_at) FILTER (WHERE in_summary) AS last_checked_at,
              MAX(last_success_at) FILTER (WHERE in_summary) AS last_success_at,
              MIN(last_success_at) FILTER (WHERE in_summary) AS earliest_success_at,
              MAX(json_array(printf('%020d', last_success_at), region, check_key))
                FILTER (WHERE last_success_at > ?3) AS recent_key
       FROM units GROUP BY store
     ), observations AS (
       SELECT * FROM summary
       UNION ALL
       SELECT value, NULL, NULL, NULL, NULL FROM json_each(?2)
       WHERE value NOT IN (SELECT store FROM summary)
     )
     SELECT store, last_checked_at, last_success_at, earliest_success_at,
            CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) AS observed_at,
            CASE
              WHEN store NOT IN (SELECT value FROM json_each(?1)) THEN 0
              WHEN recent_key IS NOT NULL AND EXISTS (
                SELECT 1 FROM active_price_check AS checks
                WHERE checks.store = observations.store AND checks.region = json_extract(recent_key, '$[1]')
                  AND checks.check_key = json_extract(recent_key, '$[2]')
                  AND checks.confirmed_count > 0 AND ${confirmedCurrentPrice}
              ) THEN 1
              WHEN store IN (SELECT value FROM json_each(?2)) AND EXISTS (
                SELECT 1 FROM listing_signal AS signal CROSS JOIN price_current AS current
                WHERE signal.store = observations.store AND signal.read_at - signal.read_offset > ?3
                  AND signal.read_at - signal.read_offset >= signal.signal_since
                  AND current.store = signal.store AND current.region = signal.region
                  AND current.product_id = signal.product_id AND current.status = 'priced'
              ) THEN 1
              WHEN recent_key IS NULL THEN 0
              ELSE EXISTS (
                SELECT 1 FROM active_price_check AS checks
                WHERE checks.store = observations.store AND checks.last_success_at > ?3 AND checks.confirmed_count > 0
                  AND ${confirmedCurrentPrice}
              )
            END AS fresh
     FROM observations
     ORDER BY store`,
    )
    .bind(JSON.stringify(stores), signalOnly, at - DAY_MS, ESHOP_EXACT_CHECK_PREFIX)
    .all<CheckSummary & { fresh: number; observed_at: number }>();
  const fresh = new Set<string>();
  const checks: CheckSummary[] = [];
  let observedAt: number | undefined;
  for (const { fresh: hasPrice, observed_at, ...check } of results) {
    observedAt ??= observed_at;
    if (hasPrice) fresh.add(check.store);
    if (check.last_checked_at !== null) checks.push(check);
  }
  const snapshot = {
    at,
    observedAt,
    stores: stores.filter((store) => fresh.has(store)),
    checks,
  };
  return { snapshot, meta };
}

export async function regionsWithoutFreshPrices(
  db: D1Database,
  store: string,
  regions: string[],
  now: number,
): Promise<string[]> {
  const adapter = ADAPTERS[store];
  const signalOnly = adapter?.mode === "listing" && adapter.listingIsSignalOnly === true;
  const { results } = await db
    .prepare(`
    SELECT region.value AS region
    FROM json_each(?2) AS region
    WHERE NOT EXISTS (
      SELECT 1 FROM price_check AS checks
      WHERE checks.store = ?1 AND checks.region = region.value
        AND (${regionalPriceCheck})
        AND checks.last_success_at > ?3 AND checks.confirmed_count > 0 AND ${confirmedCurrentPrice}
    ) AND NOT (?5 AND EXISTS (
      SELECT 1 FROM listing_signal AS signal CROSS JOIN price_current AS current
      WHERE signal.store = ?1 AND signal.region = region.value AND signal.read_at - signal.read_offset > ?3
        AND signal.read_at - signal.read_offset >= signal.signal_since
        AND current.store = signal.store AND current.region = signal.region
        AND current.product_id = signal.product_id AND current.status = 'priced'
    ))
  `)
    .bind(
      store,
      JSON.stringify(regions),
      now - DAY_MS,
      ESHOP_EXACT_CHECK_PREFIX,
      Number(signalOnly),
    )
    .all<{ region: string }>();
  return results.map(({ region }) => region);
}

export async function snapshotPriceFreshness(env: Pick<WorkerEnv, "DB" | "DATA">, at: number) {
  const { snapshot, meta } = await observePrices(env.DB, at);
  const usage = await writePriceFreshness(env.DATA, snapshot);
  return { snapshot, d1_rows_read: meta.rows_read, d1_rows_written: meta.rows_written, ...usage };
}

export async function writePriceFreshness(
  data: R2Bucket,
  snapshot: PriceSnapshot,
  signal?: AbortSignal,
) {
  // An older write can finish after the next tick. The ETag condition fences the write itself.
  // Within a tick, order by when D1 ran the observation, including after an ETag conflict.
  // After the deadline, let in-flight R2 operations settle without starting more.
  const body = JSON.stringify(snapshot);
  for (let reads = 1; reads <= 3; reads += 1) {
    signal?.throwIfAborted();
    const current = await data.get(FRESHNESS_KEY);
    signal?.throwIfAborted();
    const previous = await current?.json<PriceSnapshot>();
    signal?.throwIfAborted();
    if (current !== null && !Number.isSafeInteger(previous?.at)) {
      throw new Error("R2 price freshness object has no valid scheduled timestamp");
    }
    if (
      previous != null &&
      (previous.at > snapshot.at ||
        (previous.at === snapshot.at &&
          (previous.observedAt ?? -Infinity) >= (snapshot.observedAt ?? -Infinity)))
    ) {
      return { r2_gets: reads, r2_puts: 0 };
    }
    const onlyIf = new Headers(
      current === null ? { "If-None-Match": "*" } : { "If-Match": current.httpEtag },
    );
    const written = await data.put(FRESHNESS_KEY, body, { onlyIf });
    if (written !== null) return { r2_gets: reads, r2_puts: 1 };
  }
  throw new Error("R2 price freshness write encountered repeated concurrent updates");
}

export function priceFreshness(
  snapshot: PriceSnapshot | null,
  now: number,
  store: string,
  enabledAt: number | null | undefined,
) {
  const recent = snapshot !== null && now - snapshot.at < 2 * HOUR_MS ? snapshot : null;
  if (recent?.stores.includes(store)) return "fresh";
  const since =
    enabledAt ?? snapshot?.checks?.find((row) => row.store === store)?.earliest_success_at;
  if (since == null) return "pending";
  if (recent === null) return "unknown";
  return recent.at - since < DAY_MS ? "warming" : "stale";
}

async function readPriceSnapshot(data: R2Bucket, now: number): Promise<PriceSnapshot | null> {
  try {
    const current = (await data.get(FRESHNESS_KEY)) ?? (await data.get(LEGACY_FRESHNESS_KEY));
    const snapshot = await current?.json<PriceSnapshot>();
    return snapshot === undefined || snapshot.at > now ? null : snapshot;
  } catch {
    return null;
  }
}

export function priceHealth(env: Pick<WorkerEnv, "DB" | "GOG_US_HOT_PILOT_DAY">, now: number) {
  return loadPriceHealth(
    env.DB,
    now,
    observePrices(env.DB, now).then(({ snapshot }) => snapshot),
    env.GOG_US_HOT_PILOT_DAY,
  );
}

const share = (value: number | null) => (value === null ? null : Math.round(value * 1000) / 1000);

function canarySchedule(
  sales: readonly SaleWindow[],
  operatorSales: readonly SaleWindow[],
  observed: ObservedSaleRow | undefined,
  gateOpen: boolean,
  now: number,
  pilotWarmup: boolean,
) {
  const sale = sales[0];
  const operatorSale = operatorSales[0];
  const started = (window: SaleWindow | undefined) =>
    window !== undefined && window.starts_at <= now;
  const observedOpen = observed !== undefined && observed.closed_at === null;
  return {
    cadence_hours:
      canaryCadenceMs(
        gateOpen,
        pilotWarmup || observedOpen || started(sale) || started(operatorSale),
      ) / HOUR_MS,
    observed_sale_window:
      observed === undefined
        ? null
        : {
            source: OBSERVED_SALE_SOURCE,
            state: observedOpen ? "open" : "closed",
            opened_at: iso(observed.opened_at),
            closed_at: iso(observed.closed_at),
            baseline_share: share(observed.baseline_share),
            opened_share: share(observed.opened_share),
            closed_share: share(observed.closed_share),
          },
    operator_sale_window:
      operatorSale === undefined
        ? null
        : {
            source: "operator",
            starts_at: iso(operatorSale.starts_at),
            ends_at: iso(operatorSale.ends_at),
          },
    sale_window:
      sale === undefined
        ? null
        : {
            source: "steamworks_calendar",
            starts_at: iso(sale.starts_at),
            ends_at: iso(sale.ends_at),
            during_hours: canaryCadenceMs(gateOpen, true) / HOUR_MS,
            after_hours:
              canaryCadenceMs(
                gateOpen,
                [...sales, ...operatorSales].some(
                  (next) => next.starts_at <= sale.ends_at && next.ends_at > sale.ends_at,
                ),
              ) / HOUR_MS,
          },
  };
}

async function loadPriceHealth(
  db: D1Database,
  now: number,
  snapshot: Promise<PriceSnapshot | null>,
  pilotDay?: string,
) {
  const [[canaries, health, sales, operatorSales, observedRows], observation] = await Promise.all([
    db.batch([
      db.prepare("SELECT * FROM store_canary"),
      db.prepare("SELECT store, state, blocked_until FROM store_health"),
      storeSaleWindows(db, now),
      operatorSaleWindows(db, now),
      observedSaleWindows(db, now),
    ]),
    snapshot,
  ]);
  const checkBy = new Map(observation?.checks?.map((row) => [row.store, row]));
  const canaryBy = new Map((canaries.results as CanaryState[]).map((row) => [row.store, row]));
  const healthBy = new Map((health.results as HealthRow[]).map((row) => [row.store, row]));
  const observedBy = new Map(
    (observedRows.results as ObservedSaleRow[]).map((row) => [row.store, row]),
  );
  return Object.fromEntries(
    Object.values(ADAPTERS).map((adapter) => {
      const check = checkBy.get(adapter.store);
      const canary = canaryBy.get(adapter.store);
      const block = healthBy.get(adapter.store);
      const blocked = block?.state === "blocked" && (block.blocked_until ?? 0) > now;
      return [
        adapter.store,
        {
          route: adapter.route,
          fetch_step: adapter.fetchStep,
          state: blocked ? "blocked" : "ok",
          ...(blocked ? { blocked_until: iso(block?.blocked_until) } : {}),
          last_checked_at: iso(check?.last_checked_at),
          last_success_at: iso(check?.last_success_at),
          price_freshness: priceFreshness(observation, now, adapter.store, canary?.enabled_at),
          canary:
            adapter.canary === undefined
              ? null
              : {
                  status:
                    canary === undefined
                      ? "pending"
                      : canary.streak_started_at !== null
                        ? "passing"
                        : "failing",
                  last_run_at: iso(canary?.last_run_at),
                  last_pass_at: iso(canary?.last_pass_at),
                  streak_started_at: iso(canary?.streak_started_at),
                  streak_runs: canary?.streak_runs ?? 0,
                  gate_opened_at: iso(canary?.enabled_at),
                  ...canarySchedule(
                    (sales.results as SaleWindow[]).filter(({ store }) => store === adapter.store),
                    (operatorSales.results as SaleWindow[]).filter(
                      ({ store }) => store === adapter.store,
                    ),
                    observedBy.get(adapter.store),
                    canary?.enabled_at != null,
                    now,
                    adapter.store === "gog" && gogPilotWarmupDay(pilotDay, now) !== null,
                  ),
                },
        },
      ] as const;
    }),
  );
}
