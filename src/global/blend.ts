/**
 * Our blended Global score. Each source ranks games on its own; a rank r in a pool of n becomes
 * 100 * (1 - ln r / ln(n + 1)), so #1 scores 100 and halving a rank always adds the same amount.
 * The score is the weighted sum of those source scores, with a missing source counted as 0. Only
 * the score, our rank by it and changes in both are served; no source number is ever output.
 *
 * Twitch is not an input: its terms bar selling insights derived from Twitch data.
 */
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

/**
 * Writes the snapshot of the hour it runs in, once. A short claim keeps concurrent deliveries apart;
 * completion is a marker committed in the same transaction as the rows, so a run that dies before
 * committing leaves the hour open for the next delivery once the claim lapses.
 */
export async function snapshotBlend(db: D1Database, now: number, at: number, counters: Counters): Promise<void> {
  const lease = `global.blend:${at}`;
  const done = `global.blend-done:${at}`;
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
      db.prepare(`
        SELECT p.popularity_type, p.rank, ids.game_id FROM global_igdb_popularity AS p
        JOIN game_external_ids AS ids ON ids.provider = 'igdb' AND ids.external_id = CAST(p.igdb_id AS TEXT)
        WHERE p.updated_at >= ?1 AND p.rank <= ?2
      `).bind(now - IGDB_FRESH_MS, IGDB_POOL),
    ]);
    const entries = blend(
      (steam.results as { appid: number; game_id: string | null }[]).map((row, index) => ({ ...row, rank: index + 1 })),
      igdb.results as unknown as IgdbInput[],
    );
    // An hour with nothing to rank is still complete; only its marker is written.
    const statements: D1PreparedStatement[] = [];
    for (let start = 0; start < entries.length; start += INSERT_CHUNK) {
      const rows = entries.slice(start, start + INSERT_CHUNK)
        .map((entry) => [entry.rank, entry.subject, entry.game_id, entry.steam_appid, entry.score]);
      statements.push(db.prepare(`
        INSERT OR IGNORE INTO global_blend (at, rank, subject, game_id, steam_appid, score)
        SELECT ?1, value->>0, value->>1, value->>2, value->>3, value->>4 FROM json_each(?2)
        WHERE NOT EXISTS (SELECT 1 FROM job_lease WHERE name = ?3)
      `).bind(at, JSON.stringify(rows), done));
    }
    statements.push(db.prepare("INSERT OR IGNORE INTO job_lease (name, leased_until) VALUES (?, ?)").bind(done, at + HOUR_MS));
    counters.rows_written += written(await db.batch(statements));
  } catch (error) {
    await db.prepare("DELETE FROM job_lease WHERE name = ?").bind(lease).run();
    throw error;
  }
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

/** The latest fresh snapshot and the ones nearest before 24 h and 7 days earlier. */
export async function snapshots(db: D1Database, now: number): Promise<Snapshots | null> {
  const at = await db.prepare("SELECT max(at) AS at FROM global_blend").first<number | null>("at");
  if (at === null || at < now - BLEND_FRESH_MS) return null;
  const before = (target: number) => db.prepare("SELECT max(at) AS at FROM global_blend WHERE at <= ?1 AND at >= ?2")
    .bind(target, target - PRIOR_SLACK_MS);
  const [day, week] = await db.batch<{ at: number | null }>([before(at - 24 * HOUR_MS), before(at - 7 * 24 * HOUR_MS)]);
  return { at, at_24h: day.results[0]?.at ?? null, at_7d: week.results[0]?.at ?? null };
}

/**
 * Current snapshot rows with their changes. A subject outside an earlier top list has no rank
 * change, and its score change is measured from that list's lowest score: a lower bound.
 */
/**
 * The best-ranked earlier row of a subject under any identity it had then. A catalog game counts
 * its own ID, the bare Steam ID of each of its Steam apps (before they were linked) and each
 * store-created game the catalog merged into it; an unmapped Steam app counts only itself. Rank
 * and score are then read from that one row.
 */
const priorRank = (at: string) => `CASE WHEN c.game_id IS NULL
  THEN (SELECT rank FROM global_blend WHERE subject = c.subject AND at = ${at})
  ELSE (
    SELECT min(h.rank) FROM global_blend AS h WHERE h.at = ${at} AND h.subject IN (
      SELECT c.subject
      UNION ALL SELECT 'steam:' || ids.external_id FROM game_external_ids AS ids WHERE ids.game_id = c.game_id AND ids.provider = 'steam'
      UNION ALL SELECT 'game:' || ids.store_game_id FROM game_external_ids AS ids
        WHERE ids.game_id = c.game_id AND ids.provider = 'steam' AND ids.store_game_id IS NOT NULL
    )
  ) END`;

type Window = "24h" | "7d";

/** Columns and joins for one window's change, or nulls when that window is not asked for. */
function windowChange(window: Window, wanted: boolean): { columns: string; joins: string } {
  const [p, at, suffix] = window === "24h" ? ["p1", "?2", "24h"] : ["p7", "?3", "7d"];
  if (!wanted) return { columns: `NULL AS rank_${suffix}, NULL AS score_${suffix}`, joins: "" };
  return {
    columns: `${p}.rank AS rank_${suffix},
      coalesce(${p}.score, (SELECT score FROM global_blend WHERE at = ${at} ORDER BY rank DESC LIMIT 1)) AS score_${suffix}`,
    joins: `
    LEFT JOIN global_blend AS ${p} ON ${p}.at = ${at} AND ${p}.rank = ${priorRank(at)}`,
  };
}

function withChanges(where: string, windows: readonly Window[] = ["24h", "7d"]): string {
  const day = windowChange("24h", windows.includes("24h"));
  const week = windowChange("7d", windows.includes("7d"));
  return `
    SELECT c.rank, c.subject, c.game_id, c.steam_appid, c.score, ${day.columns}, ${week.columns}
    FROM global_blend AS c ${day.joins} ${week.joins}
    WHERE c.at = ?1 ${where}`;
}

interface ChangeRow {
  rank: number; subject: string; game_id: string | null; steam_appid: number | null; score: number;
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

const bindings = (s: Snapshots) => [s.at, s.at_24h ?? -1, s.at_7d ?? -1] as const;

export async function blendOfGame(db: D1Database, s: Snapshots, gameId: string): Promise<BlendView | null> {
  const { results } = await db.prepare(withChanges("AND c.subject = ?4")).bind(...bindings(s), `game:${gameId}`).all<ChangeRow>();
  return results[0] ? view(results[0]) : null;
}

export async function blendTop(db: D1Database, s: Snapshots, limit: number, offset: number): Promise<BlendView[]> {
  // Ranks in a snapshot run 1..n without gaps, so the page starts by rank: no skipped rows are joined.
  const { results } = await db.prepare(`${withChanges("AND c.rank > ?5")} ORDER BY c.rank LIMIT ?4`)
    .bind(...bindings(s), limit, offset).all<ChangeRow>();
  return results.map(view);
}

/** Rising: the largest score gains over the window, then the better current rank. */
/**
 * Rising: the largest score gains over the window, then the better current rank. Candidates are
 * ranked on that window alone; both windows' changes are then read for the chosen rows only.
 */
export async function blendRising(db: D1Database, s: Snapshots, window: Window, limit: number): Promise<BlendView[]> {
  const past = window === "24h" ? "score_24h" : "score_7d";
  if ((window === "24h" ? s.at_24h : s.at_7d) === null) return [];
  const { results: chosen } = await db.prepare(`
    SELECT subject FROM (${withChanges("", [window])}) WHERE score > ${past} ORDER BY score - ${past} DESC, rank LIMIT ?4
  `).bind(...bindings(s), limit).all<{ subject: string }>();
  if (chosen.length === 0) return [];
  const { results } = await db.prepare(withChanges("AND c.subject IN (SELECT value FROM json_each(?4))"))
    .bind(...bindings(s), JSON.stringify(chosen.map((row) => row.subject))).all<ChangeRow>();
  const order = new Map(chosen.map((row, index) => [row.subject, index]));
  return results.sort((a, b) => order.get(a.subject)! - order.get(b.subject)!).map(view);
}
