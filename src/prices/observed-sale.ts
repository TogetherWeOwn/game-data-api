import { isD1BusyError } from "../d1-errors";
import type { D1Reader } from "../env";
import { ADAPTERS, DAY_MS, HOUR_MS } from "./engine";

export const OBSERVED_SALE_SOURCE = "observed_discount_share";
export const SAMPLE_EVERY_MS = 30 * 60_000;
export const HALF_HOUR_SAMPLE_MINUTE = 35;
export const BASELINE_MS = 7 * DAY_MS;
export const MIN_BASELINE_SPAN_MS = 3 * DAY_MS;
export const MIN_BASELINE_SAMPLES = 12;
export const OPEN_RISE = 0.1;
export const CLOSE_RISE = 0.05;
export const MIN_PRICED = 20;
export const MIN_EXTRA_DISCOUNTED = 5;
export const MAX_WINDOW_MS = 28 * DAY_MS;
const KEEP_MS = BASELINE_MS + DAY_MS;
export const STORE_READ_PAUSE_MS = 250;
export const PACE_AFTER_ROWS = 1_000;
/** The window D1 measures load over: the coverage scan starts this long after a heavy sale-window read. */
export const D1_LOAD_WINDOW_MS = 10_000;
/**
 * D1 measures load over a rolling ten-second window, so a read it turned away as overloaded is
 * retried after this wait, at most OVERLOAD_RETRIES times.
 */
export const OVERLOAD_RETRY_WAIT_MS = 10_000;
export const OVERLOAD_RETRIES = 2;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function retryOverloaded<T>(
  read: () => Promise<T>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<T> {
  for (let retried = 0; ; retried += 1) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (retried >= OVERLOAD_RETRIES || !isD1BusyError(error)) throw error;
      await sleep(waitMs);
    }
  }
}

interface Sample {
  store: string;
  sampled_at: number;
  priced: number;
  discounted: number;
  elevated: number;
  in_window: number;
}

export interface ObservedSaleRow {
  store: string;
  opened_at: number;
  closed_at: number | null;
  baseline_share: number;
  opened_share: number;
  closed_share: number | null;
}

const defaultRegions = Object.values(ADAPTERS)
  .filter((adapter) => adapter.canary !== undefined && adapter.regions.length > 0)
  .map((adapter) => [adapter.store, adapter.regions[0].code] as const);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function baselineShare(samples: readonly Sample[], now: number): number | null {
  const usable = samples.filter(
    (sample) =>
      sample.in_window === 0 && sample.sampled_at >= now - BASELINE_MS && sample.sampled_at < now,
  );
  if (usable.length < MIN_BASELINE_SAMPLES) return null;
  if (Math.min(...usable.map((sample) => sample.sampled_at)) > now - MIN_BASELINE_SPAN_MS)
    return null;
  return median(usable.map((sample) => sample.discounted / sample.priced));
}

export function isElevated(priced: number, discounted: number, baseline: number): boolean {
  return (
    discounted / priced >= baseline + OPEN_RISE &&
    discounted - baseline * priced >= MIN_EXTRA_DISCOUNTED
  );
}

export interface ObservationSummary {
  sampled: number;
  opened: string[];
  closed: string[];
  d1_rows_read: number;
  d1_rows_written: number;
}

interface StoreCounts {
  priced: number;
  discounted: number;
}

const RECONFIRMED_DISCOUNTED = `WITH confirmed AS (
    SELECT p.key AS product_id FROM active_price_check AS checks, json_each(checks.confirmed) AS p
    WHERE checks.store = ?1 AND checks.region = ?2 AND checks.last_success_at > ?3 AND p.value > ?3
    UNION
    SELECT product_id FROM listing_signal WHERE store = ?1 AND region = ?2 AND read_at > ?3
  )
  SELECT COUNT(*) AS reconfirmed FROM price_current AS current JOIN confirmed USING (product_id)
  WHERE current.store = ?1 AND current.region = ?2 AND current.status = 'priced' AND current.discount_percent > 0
    AND current.changed_at <= ?3`;

export function elevatedSince(samples: readonly Sample[], now: number): number | null {
  let since: number | null = null;
  let after = now;
  for (const sample of [...samples]
    .filter(({ sampled_at }) => sampled_at < now)
    .sort((a, b) => b.sampled_at - a.sampled_at)) {
    if (sample.elevated !== 1 || after - sample.sampled_at > SAMPLE_EVERY_MS + HOUR_MS / 4) break;
    since = sample.sampled_at;
    after = sample.sampled_at;
  }
  return since;
}

export async function observeSaleWindows(
  db: D1Reader,
  now: number,
  {
    confirmOnly = false,
    pauseMs = STORE_READ_PAUSE_MS,
    retryWaitMs = OVERLOAD_RETRY_WAIT_MS,
    signal,
  }: { confirmOnly?: boolean; pauseMs?: number; retryWaitMs?: number; signal?: AbortSignal } = {},
): Promise<ObservationSummary> {
  const [recent, open] = await retryOverloaded(
    () =>
      db.batch([
        db
          .prepare(`SELECT store, sampled_at, priced, discounted, elevated, in_window FROM store_discount_sample
      WHERE sampled_at >= ?1`)
          .bind(now - BASELINE_MS),
        db.prepare("SELECT * FROM store_observed_sale WHERE closed_at IS NULL"),
      ]),
    retryWaitMs,
    signal,
  );
  const samplesBy = new Map<string, Sample[]>();
  for (const sample of recent.results as Sample[]) {
    const samples = samplesBy.get(sample.store);
    if (samples === undefined) samplesBy.set(sample.store, [sample]);
    else samples.push(sample);
  }
  const openBy = new Map((open.results as ObservedSaleRow[]).map((row) => [row.store, row]));
  const latest = (store: string) =>
    samplesBy.get(store)?.reduce((a, b) => (b.sampled_at > a.sampled_at ? b : a));
  const summary: ObservationSummary = {
    sampled: 0,
    opened: [],
    closed: [],
    d1_rows_read: 0,
    d1_rows_written: 0,
  };
  const reads: D1Result[] = [recent, open];
  const writes: D1PreparedStatement[] = [];
  const close = (window: ObservedSaleRow, share: number) => {
    writes.push(
      db
        .prepare(`UPDATE store_observed_sale SET closed_at = ?3, closed_share = ?4
      WHERE store = ?1 AND opened_at = ?2 AND closed_at IS NULL`)
        .bind(window.store, window.opened_at, now, share),
    );
    summary.closed.push(window.store);
  };
  let lastRead = 0;
  for (const [store, region] of defaultRegions) {
    const window = openBy.get(store);
    if (window !== undefined && now < window.opened_at) continue;
    if (confirmOnly && window === undefined && latest(store)?.elevated !== 1) continue;
    const samples = samplesBy.get(store) ?? [];
    if (samples.some((sample) => sample.sampled_at >= now)) continue;
    if (lastRead >= PACE_AFTER_ROWS) await sleep(pauseMs);
    const result = await retryOverloaded(
      () =>
        db
          .prepare(`SELECT COUNT(*) AS priced, COUNT(*) FILTER (WHERE discount_percent > 0) AS discounted
      FROM price_current WHERE store = ?1 AND region = ?2 AND status = 'priced'`)
          .bind(store, region)
          .all<StoreCounts>(),
      retryWaitMs,
      signal,
    );
    reads.push(result);
    lastRead = result.meta.rows_read ?? 0;
    const { priced, discounted } = result.results[0];
    if (priced < MIN_PRICED) {
      if (window !== undefined) close(window, priced > 0 ? discounted / priced : 0);
      continue;
    }
    const share = discounted / priced;
    let elevated = false;
    let inWindow = false;
    if (window !== undefined) {
      elevated = isElevated(priced, discounted, window.baseline_share);
      if (share < window.baseline_share + CLOSE_RISE || now - window.opened_at >= MAX_WINDOW_MS) {
        close(window, share);
        inWindow = share >= window.baseline_share + CLOSE_RISE;
      } else {
        inWindow = true;
      }
    } else {
      const baseline = baselineShare(samples, now);
      elevated = baseline !== null && isElevated(priced, discounted, baseline);
      const since = elevatedSince(samples, now);
      let reconfirmed = 0;
      if (baseline !== null && elevated && since !== null) {
        const confirmed = await retryOverloaded(
          () =>
            db
              .prepare(RECONFIRMED_DISCOUNTED)
              .bind(store, region, since)
              .all<{ reconfirmed: number }>(),
          retryWaitMs,
          signal,
        );
        reads.push(confirmed);
        lastRead += confirmed.meta.rows_read ?? 0;
        reconfirmed = confirmed.results[0].reconfirmed;
      }
      if (baseline !== null && since !== null && isElevated(priced, reconfirmed, baseline)) {
        writes.push(
          db
            .prepare(`INSERT INTO store_observed_sale (store, opened_at, baseline_share, opened_share)
          VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING`)
            .bind(store, now, baseline, share),
        );
        summary.opened.push(store);
        inWindow = true;
      }
    }
    writes.push(
      db
        .prepare(`INSERT INTO store_discount_sample (store, sampled_at, priced, discounted, elevated, in_window)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING`)
        .bind(store, now, priced, discounted, elevated ? 1 : 0, inWindow ? 1 : 0),
    );
    summary.sampled += 1;
  }
  writes.push(
    db.prepare("DELETE FROM store_discount_sample WHERE sampled_at < ?1").bind(now - KEEP_MS),
  );
  signal?.throwIfAborted();
  const results = await db.batch(writes);
  for (const { meta } of [...reads, ...results]) {
    summary.d1_rows_read += meta.rows_read ?? 0;
    summary.d1_rows_written += meta.rows_written ?? 0;
  }
  return summary;
}

export function observedSaleWindows(db: D1Reader, now: number): D1PreparedStatement {
  return db
    .prepare(`SELECT store, opened_at, closed_at, baseline_share, opened_share, closed_share
    FROM store_observed_sale WHERE closed_at IS NULL OR closed_at > ?1 ORDER BY opened_at`)
    .bind(now - BASELINE_MS);
}

export function isHalfHourSample(scheduledTime: number): boolean {
  return Math.floor((scheduledTime % HOUR_MS) / 60_000) === HALF_HOUR_SAMPLE_MINUTE;
}

export async function isObservedSaleOpen(db: D1Reader, store: string): Promise<boolean> {
  return (
    (await db
      .prepare("SELECT 1 FROM store_observed_sale WHERE store = ?1 AND closed_at IS NULL")
      .bind(store)
      .first()) !== null
  );
}
