import type { D1Reader } from "../env";
import { DAY_MS, HOUR_MS, utcDay } from "../prices/engine";
import { IGDB_POPULARITY_TYPES, RANK_SNAPSHOT } from "./hourly";
import { RANK_FRESH_MS } from "./sampler";
import type { Chart } from "./steam";

export interface Trend {
  /** Our score from -100 (collapsing) to 100 (surging): 24 h peak against the prior 7-day average. */
  score: number;
  label: "rising" | "steady" | "falling";
  change_7d_pct: number;
}

/** Days of history needed before a trend is published. */
export const MIN_TREND_DAYS = 3;
const TREND_THRESHOLD_PCT = 10;

export function trendOf(peak24h: number, priorDayPeaks: number[]): Trend | null {
  if (priorDayPeaks.length < MIN_TREND_DAYS) return null;
  const average = priorDayPeaks.reduce((sum, peak) => sum + peak, 0) / priorDayPeaks.length;
  // +1 keeps tiny games from swinging between extremes on a single player.
  const ratio = (peak24h + 1) / (average + 1);
  const change = Math.round((ratio - 1) * 1000) / 10;
  const score = Math.round((100 * (ratio * ratio - 1)) / (ratio * ratio + 1));
  const label = change >= TREND_THRESHOLD_PCT ? "rising" : change <= -TREND_THRESHOLD_PCT ? "falling" : "steady";
  return { score, label, change_7d_pct: change };
}

export interface AppRow {
  appid: number;
  players: number;
  peak_24h: number;
  day: string;
  day_peak: number;
  sampled_at: number;
  sample_count_24h?: number;
}

export interface RankedApp {
  rank: number;
  row: AppRow;
}

export interface SteamTrend {
  direction: Trend["label"] | null;
  sample_count_24h: number;
  observed_days_7d: number;
  sampled_at: string;
}

export interface AppDetail {
  rank: number;
  steam_appid: number;
  game_id: string | null;
  rank_change_1d: number | null;
  rank_change_7d: number | null;
  trend: Trend | null;
  steam_trend?: SteamTrend;
  sampled_at: string;
  /** Raw Steam numbers: display only, never sold. */
  players: { now: number; peak_24h: number; peak_7d: number; peak_30d: number };
}

const APP_COLUMNS = "appid, players, peak_24h, day, day_peak, sampled_at";
const SAMPLE_COUNT = "json_array_length(recent) AS sample_count_24h";

/** Ranked apps: a positive 24 h peak from a sample inside RANK_FRESH_MS. */
const RANKED = "peak_24h > 0 AND sampled_at >= ?";

export async function listRanked(db: D1Reader, limit: number, offset: number, now: number, coverage = false): Promise<RankedApp[]> {
  const { results } = await db.prepare(`
    SELECT ${APP_COLUMNS}${coverage ? `, ${SAMPLE_COUNT}` : ""} FROM global_app
    WHERE ${RANKED} ORDER BY peak_24h DESC, appid LIMIT ? OFFSET ?
  `).bind(now - RANK_FRESH_MS, limit, offset).all<AppRow>();
  return results.map((row, index) => ({ rank: offset + index + 1, row }));
}

/** The best-ranked of the given apps, with its live rank. */
export async function rankOfApps(db: D1Reader, appids: number[], now: number, coverage = false): Promise<RankedApp | null> {
  const fresh = now - RANK_FRESH_MS;
  // Find the best app by primary key, then walk only the rank-index ranges ahead of it.
  const best = await db.prepare(`
    WITH best AS (
      SELECT ${APP_COLUMNS}${coverage ? `, ${SAMPLE_COUNT}` : ""} FROM global_app
      WHERE appid IN (SELECT value FROM json_each(?)) AND ${RANKED}
      ORDER BY peak_24h DESC, appid LIMIT 1
    )
    SELECT best.*,
      1 + (SELECT count(*) FROM global_app WHERE peak_24h > best.peak_24h AND sampled_at >= ?2)
        + (SELECT count(*) FROM global_app WHERE peak_24h = best.peak_24h AND appid < best.appid AND sampled_at >= ?2) AS rank
    FROM best
  `).bind(JSON.stringify(appids), fresh).first<AppRow & { rank: number }>();
  if (!best) return null;
  const { rank, ...row } = best;
  return { rank, row };
}

const shiftDay = (day: string, days: number) => utcDay(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);

function dayHistory(db: D1Reader, appids: string, since: string) {
  return db.prepare(`
    SELECT appid, day, peak FROM global_app_day WHERE appid IN (SELECT value FROM json_each(?1)) AND day >= ?2
  `).bind(appids, since);
}

type DayPeak = { appid: number; day: string; peak: number };

function peaksByApp(rows: DayPeak[]) {
  const days = new Map<number, Map<string, number>>();
  for (const { appid, day, peak } of rows) {
    let byDay = days.get(appid);
    if (!byDay) days.set(appid, (byDay = new Map()));
    byDay.set(day, peak);
  }
  return days;
}

type TrendApp = Pick<AppRow, "appid" | "day" | "day_peak" | "peak_24h" | "sampled_at">;
type SampledApp = TrendApp & { sample_count_24h: number };

function peaksFor(row: TrendApp, days: Map<number, Map<string, number>>, today: string) {
  const byDay = new Map(days.get(row.appid));
  // The app row holds the latest sampled day until the first sample of its next day.
  if (row.day) byDay.set(row.day, Math.max(byDay.get(row.day) ?? 0, row.day_peak));
  return (from: number, to: number) => {
    const start = shiftDay(today, from);
    const end = shiftDay(today, to);
    return [...byDay].filter(([day]) => day >= start && day <= end).map(([, peak]) => peak);
  };
}

function steamTrend(row: SampledApp, trend: Trend | null, days: number): SteamTrend {
  return {
    direction: trend?.label ?? null,
    sample_count_24h: row.sample_count_24h,
    observed_days_7d: days,
    sampled_at: new Date(row.sampled_at).toISOString(),
  };
}

/** Enrich one page of blended entries with the latest eligible samples for their named Steam apps. */
export async function steamTrends(db: D1Reader, appids: (number | null)[], now: number): Promise<Map<number, SteamTrend>> {
  const ids = [...new Set(appids.filter((id) => id !== null))];
  if (ids.length === 0) return new Map();
  const encoded = JSON.stringify(ids);
  const today = utcDay(now);
  const [apps, history] = await db.batch<Record<string, unknown>>([
    db.prepare(`
      SELECT appid, day, day_peak, peak_24h, sampled_at, ${SAMPLE_COUNT}
      FROM global_app WHERE appid IN (SELECT value FROM json_each(?1)) AND ${RANKED}
    `).bind(encoded, now - RANK_FRESH_MS),
    dayHistory(db, encoded, shiftDay(today, -7)),
  ]);
  const days = peaksByApp(history.results as DayPeak[]);
  return new Map((apps.results as SampledApp[]).map((row) => {
    const baseline = peaksFor(row, days, today)(-7, -1);
    return [row.appid, steamTrend(row, trendOf(row.peak_24h, baseline), baseline.length)];
  }));
}

/** Adds trends, rank changes and catalog mappings. Only the display view needs 30 days of peaks. */
export async function details(db: D1Reader, ranked: RankedApp[], now: number, display: boolean): Promise<AppDetail[]> {
  if (ranked.length === 0) return [];
  const today = utcDay(now);
  const appids = JSON.stringify(ranked.map(({ row }) => row.appid));
  const [history, ranks, games] = await db.batch<Record<string, unknown>>([
    dayHistory(db, appids, shiftDay(today, display ? -30 : -7)),
    db.prepare(`
      SELECT appid, day, rank FROM global_rank_day WHERE day IN (?1, ?2) AND appid IN (SELECT value FROM json_each(?3))
    `).bind(shiftDay(today, -1), shiftDay(today, -7), appids),
    db.prepare(`
      SELECT external_id, game_id FROM game_external_ids
      WHERE provider = 'steam' AND external_id IN (SELECT CAST(value AS TEXT) FROM json_each(?1))
    `).bind(appids),
  ]);
  const days = peaksByApp(history.results as DayPeak[]);
  const pastRanks = new Map<string, number>();
  for (const { appid, day, rank } of ranks.results as { appid: number; day: string; rank: number }[]) {
    pastRanks.set(`${appid}:${day}`, rank);
  }
  const gameIds = new Map((games.results as { external_id: string; game_id: string }[])
    .map(({ external_id, game_id }) => [Number(external_id), game_id]));

  return ranked.map(({ rank, row }) => {
    const within = peaksFor(row, days, today);
    const baseline = within(-7, -1);
    const trend = trendOf(row.peak_24h, baseline);
    const sampleCount = row.sample_count_24h;
    const change = (days: number) => {
      const past = pastRanks.get(`${row.appid}:${shiftDay(today, -days)}`);
      return past === undefined ? null : past - rank;
    };
    return {
      rank,
      steam_appid: row.appid,
      game_id: gameIds.get(row.appid) ?? null,
      rank_change_1d: change(1),
      rank_change_7d: change(7),
      trend,
      ...(sampleCount !== undefined ? {
        steam_trend: steamTrend({ ...row, sample_count_24h: sampleCount }, trend, baseline.length),
      } : {}),
      sampled_at: new Date(row.sampled_at).toISOString(),
      players: {
        now: row.players,
        peak_24h: row.peak_24h,
        peak_7d: Math.max(row.peak_24h, ...within(-6, 0)),
        peak_30d: Math.max(row.peak_24h, ...within(-29, 0)),
      },
    };
  });
}

export interface ChartPosition {
  chart: Chart;
  period: string;
  rank: number;
  last_week_rank: number | null;
}

/** Each chart's latest position for the apps within the last two weeks. */
export async function chartPositions(db: D1Reader, appids: number[], now: number): Promise<ChartPosition[]> {
  const { results } = await db.prepare(`
    SELECT chart, period, min(rank) AS rank, last_week_rank FROM global_chart AS c
    WHERE appid IN (SELECT value FROM json_each(?1)) AND period >= ?2
      AND period = (SELECT max(period) FROM global_chart WHERE chart = c.chart)
    GROUP BY chart ORDER BY chart
  `).bind(JSON.stringify(appids), utcDay(now - 14 * DAY_MS)).all<ChartPosition>();
  return results;
}

export interface IgdbPopularity {
  type: string;
  rank: number;
  value: number;
}

export async function igdbPopularity(db: D1Reader, igdbIds: number[]): Promise<IgdbPopularity[]> {
  const { results } = await db.prepare(`
    SELECT popularity_type, min(rank) AS rank, value FROM global_igdb_popularity
    WHERE igdb_id IN (SELECT value FROM json_each(?)) GROUP BY popularity_type ORDER BY popularity_type
  `).bind(JSON.stringify(igdbIds)).all<{ popularity_type: number; rank: number; value: number }>();
  return results.flatMap(({ popularity_type, rank, value }) => {
    const type = IGDB_POPULARITY_TYPES[popularity_type];
    return type ? [{ type, rank, value }] : [];
  });
}

export interface TwitchViewers {
  rank: number;
  live_viewers: number;
  live_channels: number;
  updated_at: string;
}

/** Twitch's top-categories position and live viewers for the game: display only, never sold. */
/** Live viewers older than this are not shown: the hourly read has failed for a while. */
export const TWITCH_FRESH_MS = 3 * HOUR_MS;

export async function twitchViewers(db: D1Reader, igdbIds: number[], now: number): Promise<TwitchViewers | null> {
  const row = await db.prepare(`
    SELECT rank, viewers, channels, updated_at FROM global_twitch
    WHERE igdb_id IN (SELECT value FROM json_each(?1)) AND updated_at >= ?2 ORDER BY rank LIMIT 1
  `).bind(JSON.stringify(igdbIds), now - TWITCH_FRESH_MS).first<{ rank: number; viewers: number; channels: number; updated_at: number }>();
  return row ? {
    rank: row.rank, live_viewers: row.viewers, live_channels: row.channels, updated_at: new Date(row.updated_at).toISOString(),
  } : null;
}

export async function globalStatus(db: D1Database) {
  const [days, tiers, sweep, blend, twitch] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT * FROM global_day ORDER BY day DESC LIMIT 8"),
    db.prepare(`
      SELECT tier, count(*) AS apps, sum(peak_24h > 0) AS with_players, min(sampled_at) AS oldest_sample
      FROM global_app GROUP BY tier ORDER BY tier
    `),
    db.prepare("SELECT cursor, cycles FROM global_sweep WHERE id = 1"),
    db.prepare(`
      SELECT at, count(*) AS entries FROM global_blend WHERE at = (SELECT max(at) FROM global_blend) GROUP BY at
    `),
    // Operational only: when Twitch was last read, never what it returned.
    db.prepare("SELECT max(updated_at) AS updated_at FROM global_twitch"),
  ]);
  return {
    days: days.results,
    tiers: tiers.results,
    sweep: sweep.results[0] ?? null,
    blend: blend.results[0] ?? null,
    twitch: twitch.results[0] ?? null,
    rank_snapshot_size: RANK_SNAPSHOT,
  };
}
