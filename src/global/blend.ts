/**
 * Our blended Global score. Each source ranks games on its own; a rank r in a pool of n becomes
 * 100 * (1 - ln r / ln(n + 1)), so #1 scores 100 and halving a rank always adds the same amount.
 * The score is the weighted sum of those source scores, with a missing source counted as 0. Only
 * the score, our rank by it and changes in both are served; no source number is ever output.
 *
 * Twitch is not an input: its terms bar selling insights derived from Twitch data.
 */
import type { D1Reader } from "../env";
import { HOUR_MS } from "../prices/engine";
import { acquireLease } from "../prices/scheduler";
import { RANK_FRESH_MS, written, type Counters } from "./sampler";

/** Weights of the source scores; they sum to 1, so the blended score runs from 0 to 100. */
export const BLEND_WEIGHTS = {
  steam_players: 0.55,
  igdb_playing: 0.15,
  igdb_want_to_play: 0.15,
  igdb_visits: 0.1,
  igdb_played: 0.05,
} as const;

export type BlendSource = keyof typeof BLEND_WEIGHTS;

/** Steam apps ranked by 24 h peak that enter the blend. */
export const STEAM_POOL = 2_000;
/** IGDB keeps its top 500 of each popularity type. */
export const IGDB_POOL = 500;
/** Subjects kept in each hourly snapshot. */
export const BLEND_SIZE = 1_000;
/** Snapshots are kept this long, enough for the 7-day change. */
export const BLEND_KEEP_MS = 8 * 24 * HOUR_MS;
/** An IGDB read older than this no longer counts, so a failing source fades out. */
const IGDB_FRESH_MS = 3 * 24 * HOUR_MS;
/** A snapshot this old is no longer served as current. */
const BLEND_FRESH_MS = 3 * HOUR_MS;
/** How far before the 24 h or 7 d mark a past snapshot may be when the exact hour is missing. */
const PRIOR_SLACK_MS = 3 * HOUR_MS;
const INSERT_CHUNK = 250;
/** A snapshot run takes seconds; a claim this long only keeps overlapping deliveries apart. */
const BLEND_CLAIM_MS = 5 * 60_000;

/** IGDB popularity types (see IGDB_POPULARITY_TYPES) to their blend source. */
const IGDB_SOURCE: Readonly<Record<number, BlendSource>> = {
  1: "igdb_visits", 2: "igdb_want_to_play", 3: "igdb_playing", 4: "igdb_played",
};

export function sourceScore(rank: number, pool: number): number {
  if (!(rank >= 1) || rank > pool) return 0;
  return 100 * (1 - Math.log(rank) / Math.log(pool + 1));
}

export interface SteamInput { appid: number; rank: number; game_id: string | null }
export interface IgdbInput { popularity_type: number; rank: number; game_id: string }

export interface BlendEntry {
  rank: number;
  subject: string;
  game_id: string | null;
  steam_appid: number | null;
  score: number;
}

export function blend(steam: SteamInput[], igdb: IgdbInput[]): BlendEntry[] {
  const subjects = new Map<string, { game_id: string | null; steam_appid: number | null; steamScore: number; parts: Map<BlendSource, number> }>();
  const subject = (key: string, gameId: string | null) => {
    let entry = subjects.get(key);
    if (!entry) subjects.set(key, (entry = { game_id: gameId, steam_appid: null, steamScore: 0, parts: new Map() }));
    return entry;
  };
  const credit = (entry: { parts: Map<BlendSource, number> }, source: BlendSource, score: number) => {
    entry.parts.set(source, Math.max(entry.parts.get(source) ?? 0, score));
  };
  for (const app of steam) {
    const score = sourceScore(app.rank, STEAM_POOL);
    const entry = subject(app.game_id ? `game:${app.game_id}` : `steam:${app.appid}`, app.game_id);
    // A game with several Steam apps counts its best one, and that app is the one we name.
    if (entry.steam_appid === null || score > entry.steamScore) {
      entry.steam_appid = app.appid;
      entry.steamScore = score;
    }
    credit(entry, "steam_players", score);
  }
  for (const row of igdb) {
    const source = IGDB_SOURCE[row.popularity_type];
    if (source) credit(subject(`game:${row.game_id}`, row.game_id), source, sourceScore(row.rank, IGDB_POOL));
  }
  return [...subjects]
    .map(([key, entry]) => ({
      subject: key,
      game_id: entry.game_id,
      steam_appid: entry.steam_appid,
      score: Math.round(1000 * [...entry.parts].reduce((sum, [source, score]) => sum + BLEND_WEIGHTS[source] * score, 0)) / 1000,
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || (a.subject < b.subject ? -1 : 1))
    .slice(0, BLEND_SIZE)
    .map((entry, index) => ({ rank: index + 1, ...entry }));
}

export const hourOf = (now: number) => Math.floor(now / HOUR_MS) * HOUR_MS;

export function igdbBlendInputsStatement(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`
    SELECT p.popularity_type, p.rank, ids.game_id FROM global_igdb_popularity AS p
    -- Scan the bounded popularity pool and seek each mapping by its primary key.
    CROSS JOIN game_external_ids AS ids ON ids.provider = 'igdb' AND ids.external_id = CAST(p.igdb_id AS TEXT)
    -- The uncorrelated freshness lookup runs once. Keep legacy row timestamps during cutover.
    WHERE (p.updated_at >= ?1 OR p.popularity_type IN (
      SELECT popularity_type FROM global_igdb_popularity_freshness WHERE fetched_at >= ?1
    )) AND p.rank <= ?2
  `).bind(now - IGDB_FRESH_MS, IGDB_POOL);
}

/**
 * Writes the snapshot of the hour it runs in, once. A short claim keeps concurrent deliveries apart;
 * completion is a marker committed in the same transaction as the rows, so a run that dies before
 * committing leaves the hour open for the next delivery once the claim lapses.
 */
export async function snapshotBlend(db: D1Database, clock: () => number, at: number, counters: Counters): Promise<void> {
  const lease = `global.blend:${at}`;
  const done = `global.blend-done:${at}`;
  // An hour's snapshot holds only inputs read within that hour: a delivery that reaches it after the
  // hour has ended writes nothing, and that hour stays without a snapshot.
  const now = clock();
  if (hourOf(now) !== at) return;
  if (await db.prepare("SELECT 1 FROM job_lease WHERE name = ?").bind(done).first()) return;
  // Another delivery holds the hour and has not finished: fail so this message retries, and the
  // hour is written once that claim completes or lapses.
  if (!(await acquireLease(db, lease, now, BLEND_CLAIM_MS))) throw new Error("blend_in_progress");
  counters.rows_written = (counters.rows_written ?? 0) + 1;
  try {
    const [steam, igdb] = await db.batch<Record<string, unknown>>([
      db.prepare(`
        SELECT a.appid, ids.game_id FROM global_app AS a
        LEFT JOIN game_external_ids AS ids ON ids.provider = 'steam' AND ids.external_id = CAST(a.appid AS TEXT)
        WHERE a.peak_24h > 0 AND a.sampled_at >= ?1 ORDER BY a.peak_24h DESC, a.appid LIMIT ?2
      `).bind(now - RANK_FRESH_MS, STEAM_POOL),
      igdbBlendInputsStatement(db, now),
    ]);
    if (hourOf(clock()) !== at) {
      await db.prepare("DELETE FROM job_lease WHERE name = ?").bind(lease).run();
      return;
    }
    const entries = blend(
      (steam.results as { appid: number; game_id: string | null }[]).map((row, index) => ({ ...row, rank: index + 1 })),
      igdb.results as unknown as IgdbInput[],
    );
    // An hour with nothing to rank is still complete: its marker and comparison row are written.
    const statements = await snapshotWrites(db, at, entries, done);
    statements.push(db.prepare("INSERT OR IGNORE INTO job_lease (name, leased_until) VALUES (?, ?)").bind(done, at + HOUR_MS));
    counters.rows_written += written(await db.batch(statements));
  } catch (error) {
    await db.prepare("DELETE FROM job_lease WHERE name = ?").bind(lease).run();
    throw error;
  }
}

/**
 * The statements that write one hour's snapshot: its rows with their changes and the comparison
 * snapshots those changes used. With `done`, nothing is written once that marker exists.
 */
export async function snapshotWrites(db: D1Database, at: number, entries: BlendEntry[], done = ""): Promise<D1PreparedStatement[]> {
  const { at_24h, at_7d, changes } = await priorChanges(db, at, entries);
  const notDone = "NOT EXISTS (SELECT 1 FROM job_lease WHERE name = ?3)";
  const statements: D1PreparedStatement[] = [];
  for (let start = 0; start < entries.length; start += INSERT_CHUNK) {
    const rows = entries.slice(start, start + INSERT_CHUNK).map((entry, index) => {
      const change = changes[start + index];
      return [entry.rank, entry.subject, entry.game_id, entry.steam_appid, entry.score,
        change.rank_24h, change.score_24h, change.rank_7d, change.score_7d];
    });
    statements.push(db.prepare(`
      INSERT OR IGNORE INTO global_blend (at, rank, subject, game_id, steam_appid, score, rank_24h, score_24h, rank_7d, score_7d)
      SELECT ?1, value->>0, value->>1, value->>2, value->>3, value->>4, value->>5, value->>6, value->>7, value->>8
      FROM json_each(?2) WHERE ${notDone}
    `).bind(at, JSON.stringify(rows), done));
  }
  statements.push(db.prepare(`
    INSERT OR IGNORE INTO global_blend_meta (at, at_24h, at_7d) SELECT ?1, ?2, ?4 WHERE ${notDone}
  `).bind(at, at_24h, done, at_7d));
  return statements;
}

export interface BlendView {
  rank: number;
  game_id: string | null;
  steam_appid: number | null;
  score: number;
  rank_change_24h: number | null;
  rank_change_7d: number | null;
  score_change_24h: number | null;
  score_change_7d: number | null;
}

export interface Snapshots {
  at: number;
  at_24h: number | null;
  at_7d: number | null;
}

/** The snapshots nearest before 24 h and 7 days ahead of `at`, within PRIOR_SLACK_MS. */
async function comparisonAts(db: D1Reader, at: number): Promise<{ at_24h: number | null; at_7d: number | null }> {
  const before = (target: number) => db.prepare("SELECT max(at) AS at FROM global_blend WHERE at <= ?1 AND at >= ?2")
    .bind(target, target - PRIOR_SLACK_MS);
  const [day, week] = await db.batch<{ at: number | null }>([before(at - 24 * HOUR_MS), before(at - 7 * 24 * HOUR_MS)]);
  return { at_24h: day.results[0]?.at ?? null, at_7d: week.results[0]?.at ?? null };
}

/**
 * The latest fresh snapshot and the comparison snapshots its changes were measured against, as
 * committed with it. A snapshot written before those were stored (migration 0021) reports none,
 * rather than a rising list that claims a comparison; the next hourly snapshot carries them.
 */
export async function snapshots(db: D1Reader, now: number): Promise<Snapshots | null> {
  const latest = await db.prepare(`
    SELECT b.at, m.at_24h, m.at_7d FROM (SELECT max(at) AS at FROM global_blend) AS b
    LEFT JOIN global_blend_meta AS m ON m.at = b.at
  `).first<{ at: number | null; at_24h: number | null; at_7d: number | null }>();
  if (!latest || latest.at === null || latest.at < now - BLEND_FRESH_MS) return null;
  return { at: latest.at, at_24h: latest.at_24h, at_7d: latest.at_7d };
}

interface PriorChange { rank_24h: number | null; score_24h: number | null; rank_7d: number | null; score_7d: number | null }
interface PriorChanges { at_24h: number | null; at_7d: number | null; changes: PriorChange[] }

/**
 * Each new entry's earlier rank and score, worked out once when the snapshot is written so reads
 * never join history. An entry's earlier row is its best-ranked one under any identity it had then:
 * a catalog game counts its own ID, the bare Steam ID of each of its Steam apps (before they were
 * linked) and each store-created game the catalog merged into it; an unmapped Steam app counts only
 * itself. With no such row the rank is null and the score is that snapshot's lowest score (a lower
 * bound for a newcomer); with no comparison snapshot both are null.
 */
export async function priorChanges(db: D1Database, at: number, entries: BlendEntry[]): Promise<PriorChanges> {
  const { at_24h, at_7d } = await comparisonAts(db, at);
  if (entries.length === 0) return { at_24h, at_7d, changes: [] };
  const gameIds = [...new Set(entries.flatMap((entry) => entry.game_id ?? []))];
  const snapshotRows = (prior: number | null) => db.prepare("SELECT rank, subject, score FROM global_blend WHERE at = ?").bind(prior ?? -1);
  const [day, week, mappings] = await db.batch<Record<string, unknown>>([
    snapshotRows(at_24h),
    snapshotRows(at_7d),
    db.prepare(`
      SELECT game_id, external_id, store_game_id FROM game_external_ids INDEXED BY game_external_ids_game
      WHERE game_id IN (SELECT value FROM json_each(?1)) AND provider = 'steam'
    `).bind(JSON.stringify(gameIds)),
  ]);
  const aliases = new Map<string, string[]>();
  for (const row of mappings.results as { game_id: string; external_id: string; store_game_id: string | null }[]) {
    const list = aliases.get(row.game_id) ?? [];
    list.push(`steam:${row.external_id}`);
    if (row.store_game_id && row.store_game_id !== row.game_id) list.push(`game:${row.store_game_id}`);
    aliases.set(row.game_id, list);
  }
  const index = (rows: unknown[]) => {
    const bySubject = new Map<string, { rank: number; score: number }>();
    let floor: number | null = null;
    for (const row of rows as { rank: number; subject: string; score: number }[]) {
      bySubject.set(row.subject, row);
      if (floor === null || row.score < floor) floor = row.score;
    }
    return { bySubject, floor };
  };
  const windows = [index(day.results), index(week.results)];
  const changes = entries.map((entry) => {
    const identities = [entry.subject, ...(entry.game_id ? aliases.get(entry.game_id) ?? [] : [])];
    const [d, w] = windows.map(({ bySubject, floor }, i) => {
      if ((i === 0 ? at_24h : at_7d) === null) return { rank: null, score: null };
      let best: { rank: number; score: number } | undefined;
      for (const identity of identities) {
        const row = bySubject.get(identity);
        if (row && (!best || row.rank < best.rank)) best = row;
      }
      return best ? { rank: best.rank, score: best.score } : { rank: null, score: floor };
    });
    return { rank_24h: d.rank, score_24h: d.score, rank_7d: w.rank, score_7d: w.score };
  });
  return { at_24h, at_7d, changes };
}

type Window = "24h" | "7d";

const COLUMNS = "rank, game_id, steam_appid, score, rank_24h, score_24h, rank_7d, score_7d";

interface ChangeRow {
  rank: number; game_id: string | null; steam_appid: number | null; score: number;
  rank_24h: number | null; score_24h: number | null; rank_7d: number | null; score_7d: number | null;
}

const delta = (now: number, then: number | null) => then === null ? null : Math.round(100 * (now - then)) / 100;

function view(row: ChangeRow): BlendView {
  return {
    rank: row.rank,
    game_id: row.game_id,
    steam_appid: row.steam_appid,
    score: Math.round(100 * row.score) / 100,
    rank_change_24h: row.rank_24h === null ? null : row.rank_24h - row.rank,
    rank_change_7d: row.rank_7d === null ? null : row.rank_7d - row.rank,
    score_change_24h: delta(row.score, row.score_24h),
    score_change_7d: delta(row.score, row.score_7d),
  };
}

export async function blendOfGame(db: D1Reader, now: number, gameId: string): Promise<(BlendView & { as_of: string }) | null> {
  const row = await db.prepare(`
    SELECT at, ${COLUMNS} FROM global_blend
    WHERE subject = ?1 AND at = (SELECT max(at) FROM global_blend) AND at >= ?2
  `).bind(`game:${gameId}`, now - BLEND_FRESH_MS).first<ChangeRow & { at: number }>();
  return row ? { ...view(row), as_of: new Date(row.at).toISOString() } : null;
}

/** Ranks in a snapshot run 1..n without gaps, so a page starts by rank. */
export async function blendTop(db: D1Reader, s: Snapshots, limit: number, offset: number): Promise<BlendView[]> {
  const { results } = await db.prepare(`SELECT ${COLUMNS} FROM global_blend WHERE at = ?1 AND rank > ?2 ORDER BY rank LIMIT ?3`)
    .bind(s.at, offset, limit).all<ChangeRow>();
  return results.map(view);
}

/** Rising: the largest score gains over the window, then the better current rank. One pass over the snapshot. */
export async function blendRising(db: D1Reader, s: Snapshots, window: Window, limit: number): Promise<BlendView[]> {
  if ((window === "24h" ? s.at_24h : s.at_7d) === null) return [];
  const past = window === "24h" ? "score_24h" : "score_7d";
  // Matches the window's partial index (migration 0023) exactly, so a page reads about `limit` rows.
  const { results } = await db.prepare(`
    SELECT ${COLUMNS} FROM global_blend INDEXED BY global_blend_rising_${window}
    WHERE at = ?1 AND score > ${past} ORDER BY score - ${past} DESC, rank LIMIT ?2
  `).bind(s.at, limit).all<ChangeRow>();
  return results.map(view);
}
