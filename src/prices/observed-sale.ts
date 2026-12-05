import type { D1Reader } from "../env";
import { ADAPTERS, DAY_MS, HOUR_MS } from "./engine";

/**
 * Observed store-wide sale windows: every half hour, the share of each canary store's priced
 * products in its default region that are discounted, against that store's trailing 7-day
 * baseline. A window opens when two consecutive samples sit OPEN_RISE above the baseline and
 * closes when the share falls back within CLOSE_RISE of the baseline it opened on. While a
 * window is open the store's canary runs hourly (dueListingWork). Kept apart from
 * price_sale_event, which stays the Steamworks calendar.
 */
export const OBSERVED_SALE_SOURCE = "observed_discount_share";
export const SAMPLE_EVERY_MS = 30 * 60_000;
/** The five-minute cron's slot that adds the half-hour sample to the hourly cron's (minute 7). */
export const HALF_HOUR_SAMPLE_MINUTE = 35;
export const BASELINE_MS = 7 * DAY_MS;
/** A new store, or one back from a long outage, has no baseline until it has 3 days of samples. */
export const MIN_BASELINE_SPAN_MS = 3 * DAY_MS;
export const MIN_BASELINE_SAMPLES = 12;
/** Share points above the baseline that count as a store-wide sale. */
export const OPEN_RISE = 0.1;
export const CLOSE_RISE = 0.05;
/** Too few priced products or extra discounts to tell a sale from noise. */
export const MIN_PRICED = 20;
export const MIN_EXTRA_DISCOUNTED = 5;
/** A share that never falls back stops driving the canary after the longest seasonal sale. */
export const MAX_WINDOW_MS = 28 * DAY_MS;
const KEEP_MS = BASELINE_MS + DAY_MS;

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

/** Default region of every store with a canary: the one the window is measured in. */
const defaultRegions = Object.values(ADAPTERS)
  .filter((adapter) => adapter.canary !== undefined && adapter.regions.length > 0)
  .map((adapter) => [adapter.store, adapter.regions[0].code] as const);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The median share of the samples taken outside any window over the trailing 7 days, or null
 * while the store has fewer than MIN_BASELINE_SAMPLES spanning MIN_BASELINE_SPAN_MS.
 */
export function baselineShare(samples: readonly Sample[], now: number): number | null {
  const usable = samples.filter((sample) =>
    sample.in_window === 0 && sample.sampled_at >= now - BASELINE_MS && sample.sampled_at < now);
  if (usable.length < MIN_BASELINE_SAMPLES) return null;
  if (Math.min(...usable.map((sample) => sample.sampled_at)) > now - MIN_BASELINE_SPAN_MS) return null;
  return median(usable.map((sample) => sample.discounted / sample.priced));
}

export function isElevated(priced: number, discounted: number, baseline: number): boolean {
  return discounted / priced >= baseline + OPEN_RISE && discounted - baseline * priced >= MIN_EXTRA_DISCOUNTED;
}

export interface ObservationSummary {
  sampled: number;
  opened: string[];
  closed: string[];
  d1_rows_read: number;
  d1_rows_written: number;
}

/**
 * Takes one sample per canary store and opens or closes its window. The half-hour sample
 * (`confirmOnly`) reads prices only for stores with an elevated last sample or an open window, so
 * a rise is confirmed or a window closed within 30 minutes without scanning every store twice an
 * hour. Idempotent per `now`: a retried cron finds its own sample and window and changes nothing.
 */
export async function observeSaleWindows(
  db: D1Reader, now: number, { confirmOnly = false } = {},
): Promise<ObservationSummary> {
  const [recent, open] = await db.batch([
    db.prepare(`SELECT store, sampled_at, priced, discounted, elevated, in_window FROM store_discount_sample
      WHERE sampled_at >= ?1 AND sampled_at <= ?2`).bind(now - BASELINE_MS, now),
    db.prepare("SELECT * FROM store_observed_sale WHERE closed_at IS NULL"),
  ]);
  const samplesBy = new Map<string, Sample[]>();
  for (const sample of recent.results as Sample[]) {
    const samples = samplesBy.get(sample.store);
    if (samples === undefined) samplesBy.set(sample.store, [sample]);
    else samples.push(sample);
  }
  const openBy = new Map((open.results as ObservedSaleRow[]).map((row) => [row.store, row]));
  const latest = (store: string) => samplesBy.get(store)?.reduce((a, b) => (b.sampled_at > a.sampled_at ? b : a));
  const pairs = defaultRegions.filter(([store]) => !confirmOnly || openBy.has(store) || latest(store)?.elevated === 1);
  const reads: D1Result[] = [recent, open];
  let counts: { store: string; priced: number; discounted: number }[] = [];
  if (pairs.length > 0) {
    // The PK leads with store, so this reads each listed store's rows once.
    const result = await db.prepare(`SELECT current.store, COUNT(*) AS priced,
        COUNT(*) FILTER (WHERE current.discount_percent > 0) AS discounted
      FROM json_each(?1) AS pair
      JOIN price_current AS current
        ON current.store = json_extract(pair.value, '$[0]') AND current.region = json_extract(pair.value, '$[1]')
      WHERE current.status = 'priced'
      GROUP BY current.store`).bind(JSON.stringify(pairs)).all<{ store: string; priced: number; discounted: number }>();
    reads.push(result);
    counts = result.results;
  }
  const summary: ObservationSummary = { sampled: 0, opened: [], closed: [], d1_rows_read: 0, d1_rows_written: 0 };
  const writes: D1PreparedStatement[] = [];
  for (const { store, priced, discounted } of counts) {
    const samples = samplesBy.get(store) ?? [];
    if (priced < MIN_PRICED || samples.some((sample) => sample.sampled_at === now)) continue;
    const share = discounted / priced;
    const window = openBy.get(store);
    let elevated = false;
    let inWindow = false;
    if (window !== undefined) {
      elevated = isElevated(priced, discounted, window.baseline_share);
      if (share < window.baseline_share + CLOSE_RISE || now - window.opened_at >= MAX_WINDOW_MS) {
        writes.push(db.prepare(`UPDATE store_observed_sale SET closed_at = ?3, closed_share = ?4
          WHERE store = ?1 AND opened_at = ?2 AND closed_at IS NULL`).bind(store, window.opened_at, now, share));
        summary.closed.push(store);
        // An expired window's share is still raised, so it stays out of the next baseline.
        inWindow = share >= window.baseline_share + CLOSE_RISE;
      } else {
        inWindow = true;
      }
    } else {
      const baseline = baselineShare(samples, now);
      elevated = baseline !== null && isElevated(priced, discounted, baseline);
      // One elevated sample is a single sweep or partial refresh until the next sample agrees.
      const previous = samples
        .filter((sample) => sample.sampled_at < now && sample.sampled_at >= now - SAMPLE_EVERY_MS - HOUR_MS / 4)
        .sort((a, b) => b.sampled_at - a.sampled_at)[0];
      if (baseline !== null && elevated && previous?.elevated === 1) {
        writes.push(db.prepare(`INSERT INTO store_observed_sale (store, opened_at, baseline_share, opened_share)
          VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING`).bind(store, now, baseline, share));
        summary.opened.push(store);
        inWindow = true;
      }
    }
    writes.push(db.prepare(`INSERT INTO store_discount_sample (store, sampled_at, priced, discounted, elevated, in_window)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING`)
      .bind(store, now, priced, discounted, elevated ? 1 : 0, inWindow ? 1 : 0));
    summary.sampled += 1;
  }
  writes.push(db.prepare("DELETE FROM store_discount_sample WHERE sampled_at < ?1").bind(now - KEEP_MS));
  const results = await db.batch(writes);
  for (const { meta } of [...reads, ...results]) {
    summary.d1_rows_read += meta.rows_read ?? 0;
    summary.d1_rows_written += meta.rows_written ?? 0;
  }
  return summary;
}

/** Open windows, and windows closed within the last 7 days, for health. */
export function observedSaleWindows(db: D1Reader, now: number): D1PreparedStatement {
  return db.prepare(`SELECT store, opened_at, closed_at, baseline_share, opened_share, closed_share
    FROM store_observed_sale WHERE closed_at IS NULL OR closed_at > ?1 ORDER BY opened_at`).bind(now - BASELINE_MS);
}

export function isHalfHourSample(scheduledTime: number): boolean {
  return Math.floor((scheduledTime % HOUR_MS) / 60_000) === HALF_HOUR_SAMPLE_MINUTE;
}

export async function isObservedSaleOpen(db: D1Reader, store: string): Promise<boolean> {
  return await db.prepare("SELECT 1 FROM store_observed_sale WHERE store = ?1 AND closed_at IS NULL")
    .bind(store).first() !== null;
}
