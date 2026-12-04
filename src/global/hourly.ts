import { IgdbClient, type IgdbCredentials } from "../catalog/igdb";
import { DAY_MS, HOUR_MS, utcDay } from "../prices/engine";
import { acquireLease } from "../prices/scheduler";
import { BLEND_KEEP_MS, hourOf, snapshotBlend } from "./blend";
import { addCounters, RANK_FRESH_MS, reserveCalls, TIER_SIZE, written, type Counters, type GlobalDeps, type GlobalEnv } from "./sampler";
import { CHARTS, readChart, type Chart } from "./steam";
import { readTwitch } from "./twitch";

export const GLOBAL_HOURLY = "global.hourly";

/** IGDB's own popularity types: 1 visits, 2 want to play, 3 playing, 4 played. */
export const IGDB_POPULARITY_TYPES: Readonly<Record<number, string>> = {
  1: "visits", 2: "want_to_play", 3: "playing", 4: "played",
};
const IGDB_TOP = 500;
/** Our top ranks kept per day for rank change. */
export const RANK_SNAPSHOT = 2 * TIER_SIZE;
/** Charts and IGDB are read at most once a day (cached 24 h). */
const SOURCE_LEASE_MS = 20 * HOUR_MS;
/** A failed source read is retried no sooner than this, so a down source is read at most 4 times a day. */
const SOURCE_RETRY_MS = 6 * HOUR_MS;
/** Charts may top up the sampler's cap to this, still under Valve's 100,000 a day. */
const CHART_CALL_CAP = 95_000;
/** The Global source rules allow reading a store chart once or twice a day. */
const CHART_ATTEMPTS_PER_DAY = 2;
/** The catalog refresh's lease length; the popularity read holds the same lock for far less. */
const IGDB_LOCK_MS = 180_000;
/** job_lease row holding the start time of the last committed Twitch read (never pruned). */
const TWITCH_LAST_READ = "global.twitch-last-read";

/** Twitch rows not refreshed for this long are dropped, so the site never shows stale live viewers. */
const TWITCH_KEEP_MS = DAY_MS;
const KEEP_DAYS = { appDay: 35, rankDay: 35, chart: 400, counters: 90 };

export interface HourlyEnv extends GlobalEnv, IgdbCredentials {}

export interface HourlyDeps extends GlobalDeps {
  igdbFetch: typeof fetch;
}

function daysBefore(day: string, days: number): string {
  return utcDay(Date.parse(`${day}T00:00:00Z`) - days * DAY_MS);
}

/** Shortens a source's lease after a failed read; the last good snapshot stays in place. */
async function retryLater(db: D1Database, name: string, now: number): Promise<void> {
  await db.prepare("UPDATE job_lease SET leased_until = ? WHERE name = ?").bind(now + SOURCE_RETRY_MS, name).run();
}

/** job_lease row holding the latest clock hour whose retier committed (never pruned). */
const RETIER_LAST = "global.retier-last";

/**
 * Re-ranks tracked apps once per hour, never for an hour older than the latest one done. The scan
 * is skipped outright once this hour or a later one is recorded (a constant condition SQLite checks
 * before reading global_app), and the hour is recorded in the same transaction, so neither an
 * overlapping delivery nor a late one from an earlier hour can commit tiers over a newer pass.
 */
async function retierOnce(db: D1Database, now: number, hour: number): Promise<number> {
  const results = await db.batch([
    retierStatement(db, now, hour),
    db.prepare(`
      INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)
      ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until WHERE leased_until < excluded.leased_until
    `).bind(RETIER_LAST, hour),
    // The per-hour gate older Workers check, so one still running during a deploy skips this hour.
    db.prepare("INSERT OR IGNORE INTO job_lease (name, leased_until) VALUES (?, ?)").bind(`global.retier:${hour}`, hour + HOUR_MS),
  ]);
  return written(results);
}

/**
 * Re-ranks tracked apps into tiers by 24 h peak. Only apps whose tier changes are written; a
 * promoted app becomes due at once so it is sampled at its new rate from the next slot. With
 * `hour`, nothing is read once that hour or a later one has retiered.
 */
export function retierStatement(db: D1Database, now: number, hour = Number.MAX_SAFE_INTEGER): D1PreparedStatement {
  return db.prepare(`
    UPDATE global_app SET tier = ranked.tier,
      due_at = CASE WHEN ranked.tier < global_app.tier THEN min(global_app.due_at, ?1) ELSE global_app.due_at END
    FROM (
      SELECT appid, CASE
        WHEN NOT ranked THEN 3
        WHEN row_number() OVER (ORDER BY ranked DESC, peak_24h DESC, appid) <= ?2 THEN 1
        WHEN row_number() OVER (ORDER BY ranked DESC, peak_24h DESC, appid) <= ?3 THEN 2
        ELSE 3 END AS tier
      FROM (
        SELECT appid, peak_24h, peak_24h > 0 AND sampled_at >= ?4 AS ranked FROM global_app
        -- Once this hour or a later one has retiered, LIMIT 0 ends the scan before any app row is read.
        -- The per-hour gate older Workers recorded counts too.
        LIMIT CASE WHEN EXISTS (SELECT 1 FROM job_lease WHERE name = ?6 AND leased_until >= ?5)
          OR EXISTS (SELECT 1 FROM job_lease WHERE name = 'global.retier:' || CAST(?5 AS INTEGER)) THEN 0 ELSE -1 END
      )
    ) AS ranked
    WHERE global_app.appid = ranked.appid AND global_app.tier <> ranked.tier
  `).bind(now, TIER_SIZE, 2 * TIER_SIZE, now - RANK_FRESH_MS, hour, RETIER_LAST);
}

async function refreshChart(env: HourlyEnv, chart: Chart, deps: HourlyDeps, counters: Counters): Promise<void> {
  const lease = `global.chart:${chart}`;
  const now = deps.now();
  // One UTC day for the attempt, the reservation and the call, checked again just before the call.
  const day = utcDay(now);
  if (!(await acquireLease(env.DB, lease, now, SOURCE_LEASE_MS))) return;
  counters.rows_written = (counters.rows_written ?? 0) + 1;
  // At most CHART_ATTEMPTS_PER_DAY reads of a chart per UTC day, failed ones included.
  const attempts = await env.DB.prepare(`
    INSERT INTO job_lease (name, leased_until) SELECT ?1 || n, ?2 FROM (SELECT 1 AS n UNION ALL SELECT 2)
    WHERE n <= ?3 AND NOT EXISTS (SELECT 1 FROM job_lease WHERE name = ?1 || n)
    ORDER BY n LIMIT 1
  `).bind(`global.chart-attempt:${chart}:${day}:`, now, CHART_ATTEMPTS_PER_DAY).run();
  if (attempts.meta.changes === 0) return;
  counters.rows_written += 1;
  try {
    if (!(await reserveCalls(env.DB, day, 1, CHART_CALL_CAP))) throw new Error("steam_call_cap");
    // The call must land on the day its attempt and reservation were counted on.
    if (utcDay(deps.now()) !== day) throw new Error("day_rollover");
    counters.chart_calls = (counters.chart_calls ?? 0) + 1;
    const page = await readChart(deps.steamFetch, chart, env.STEAM_WEB_API_KEY?.trim() || undefined);
    const rows = JSON.stringify(page.entries);
    const results = await env.DB.batch([
      // A position Steam no longer lists for this period is removed with the new snapshot.
      env.DB.prepare(`
        DELETE FROM global_chart WHERE chart = ?1 AND period = ?2 AND rank NOT IN (SELECT value->>'rank' FROM json_each(?3))
      `).bind(chart, page.period, rows),
      env.DB.prepare(`
        INSERT INTO global_chart (chart, period, rank, appid, last_week_rank, fetched_at)
        SELECT ?1, ?2, value->>'rank', value->>'appid', value->>'last_week_rank', ?3 FROM json_each(?4) WHERE true
        ON CONFLICT (chart, period, rank) DO UPDATE SET appid = excluded.appid, last_week_rank = excluded.last_week_rank,
          fetched_at = excluded.fetched_at
        WHERE appid <> excluded.appid OR last_week_rank IS NOT excluded.last_week_rank
      `).bind(chart, page.period, now, rows),
      // Charted apps are sampled from the next slot; the most played chart starts on the fast tier.
      env.DB.prepare(`
        INSERT INTO global_app (appid, tier, due_at) SELECT value->>'appid', ?1, ?2 FROM json_each(?3) WHERE true
        ON CONFLICT (appid) DO NOTHING
      `).bind(chart === "steam-most-played" ? 1 : 3, now, rows),
    ]);
    counters.rows_written += written(results);
  } catch (error) {
    await retryLater(env.DB, lease, now);
    throw error;
  }
}

/**
 * IGDB popularity shares the catalog refresh's lock, so this environment never has more than one
 * IGDB request a second in flight across both jobs. A busy lock just waits for the next hour.
 */
async function refreshIgdb(env: HourlyEnv, deps: HourlyDeps, counters: Counters): Promise<void> {
  const client = IgdbClient.fromEnv(env, deps.igdbFetch);
  if (!client) return;
  const owner = crypto.randomUUID();
  const locked = await env.DB.prepare(`
    UPDATE catalog_refresh_lock SET owner = ?, expires_at = ? WHERE id = 1 AND expires_at <= ? RETURNING owner
  `).bind(owner, deps.now() + IGDB_LOCK_MS, deps.now()).first<string>("owner");
  if (!locked) return;
  try {
    await readIgdb(env, client, deps, counters);
  } finally {
    await client.waitForNextRequest();
    await env.DB.prepare("UPDATE catalog_refresh_lock SET owner = NULL, expires_at = 0 WHERE id = 1 AND owner = ?")
      .bind(owner).run();
  }
}

async function readIgdb(env: HourlyEnv, client: IgdbClient, deps: HourlyDeps, counters: Counters): Promise<void> {
  const now = deps.now();
  if (!(await acquireLease(env.DB, "global.igdb", now, SOURCE_LEASE_MS))) return;
  counters.rows_written = (counters.rows_written ?? 0) + 1;
  try {
    for (const type of Object.keys(IGDB_POPULARITY_TYPES).map(Number)) {
      counters.igdb_calls = (counters.igdb_calls ?? 0) + 1;
      const entries = await client.popularity(type, IGDB_TOP);
      const rows = JSON.stringify(entries.map((entry, index) => ({ ...entry, rank: index + 1 })));
      const results = await env.DB.batch([
        env.DB.prepare(`
          DELETE FROM global_igdb_popularity WHERE popularity_type = ?1
            AND igdb_id NOT IN (SELECT value->>'igdb_id' FROM json_each(?2))
        `).bind(type, rows),
        env.DB.prepare(`
          -- Every row of a successful read is stamped, so the blend's freshness check sees the read.
          INSERT INTO global_igdb_popularity (igdb_id, popularity_type, value, rank, updated_at)
          SELECT value->>'igdb_id', ?1, value->>'value', value->>'rank', ?2 FROM json_each(?3) WHERE true
          ON CONFLICT (igdb_id, popularity_type) DO UPDATE SET value = excluded.value, rank = excluded.rank,
            updated_at = excluded.updated_at
        `).bind(type, now, rows),
      ]);
      counters.rows_written += written(results);
    }
  } catch (error) {
    await retryLater(env.DB, "global.igdb", now);
    throw error;
  }
}

/**
 * Twitch live viewers for the entitled display view only. Helix has its own rate limit, so this
 * read does not take the IGDB lock; its own client paces it at one request a second.
 */
async function refreshTwitch(env: HourlyEnv, deps: HourlyDeps, hour: number, counters: Counters): Promise<void> {
  let calls = 0;
  let hourPassed = false;
  // Counts the requests that actually reach Helix, retries included, and stops before the first one
  // if this delivery's hour has ended meanwhile (token and pacing waits come first). The shared
  // fetch helper wraps what this throws, so the flag is what marks the skip.
  const counted = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.twitch.tv/")) {
      if (calls === 0 && hourOf(deps.now()) !== hour) {
        hourPassed = true;
        throw new Error("twitch_hour_passed");
      }
      calls++;
    }
    // Called unbound: Workers' own fetch rejects any other `this`.
    const fetcher = deps.igdbFetch;
    return fetcher(input, init);
  }) as typeof fetch;
  const client = IgdbClient.fromEnv(env, counted);
  if (!client) return;
  const now = deps.now();
  // At most one Twitch read per clock hour, failed reads included; a failure waits for the next hour.
  if (!(await acquireLease(env.DB, `global.twitch:${hour}`, now, 2 * HOUR_MS))) return;
  counters.rows_written = (counters.rows_written ?? 0) + 1;
  try {
    let result;
    try {
      result = await readTwitch(client);
    } catch (error) {
      // A skip, not a failure: the next hour's own message reads Twitch instead.
      if (hourPassed) return;
      throw error;
    }
    const rows = JSON.stringify(result);
    // A read never replaces one that started later, empty reads included: the start of the last
    // committed read is kept in the same transaction and fences both writes.
    const newer = `EXISTS (SELECT 1 FROM job_lease WHERE name = '${TWITCH_LAST_READ}' AND leased_until > ?2)`;
    const results = await env.DB.batch([
      env.DB.prepare(`
        DELETE FROM global_twitch WHERE twitch_game_id NOT IN (SELECT value->>'twitch_game_id' FROM json_each(?1)) AND NOT ${newer}
      `).bind(rows, now),
      env.DB.prepare(`
        INSERT INTO global_twitch (twitch_game_id, igdb_id, rank, viewers, channels, updated_at)
        SELECT value->>'twitch_game_id', value->>'igdb_id', value->>'rank', value->>'viewers', value->>'channels', ?2
        FROM json_each(?1) WHERE NOT ${newer}
        ON CONFLICT (twitch_game_id) DO UPDATE SET igdb_id = excluded.igdb_id, rank = excluded.rank,
          viewers = excluded.viewers, channels = excluded.channels, updated_at = excluded.updated_at
      `).bind(rows, now),
      env.DB.prepare(`
        INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)
        ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until WHERE leased_until < excluded.leased_until
      `).bind(TWITCH_LAST_READ, now),
    ]);
    counters.rows_written += written(results);
  } finally {
    counters.twitch_calls = (counters.twitch_calls ?? 0) + calls;
  }
}

/**
 * The day's rank snapshot, once. Its claim is committed with its rows, so a failed write leaves the
 * day open for the retry; once claimed, LIMIT 0 ends the scan before any app row is read.
 */
/** Longest an older Worker's queue run could still write after taking its two-day day lease. */
const LEGACY_WRITE_MS = 15 * 60_000;

async function snapshotRanks(env: HourlyEnv, day: string, now: number, counters: Counters): Promise<void> {
  // Not the older Workers' `global.ranks:<day>` lease, which was taken before the write.
  const claim = `global.ranks-done:${day}`;
  const legacy = `global.ranks:${day}`;
  const legacyLive = now + 2 * DAY_MS - LEGACY_WRITE_MS;
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT OR IGNORE INTO global_rank_day (day, appid, rank)
      SELECT ?1, appid, row_number() OVER (ORDER BY peak_24h DESC, appid) FROM (
        SELECT appid, peak_24h FROM global_app WHERE peak_24h > 0 AND sampled_at >= ?3 ORDER BY peak_24h DESC, appid
        -- A day that already has rows (an older Worker's committed snapshot) is never added to, and
        -- an older Worker's lease taken within LEGACY_WRITE_MS may still be about to write: the
        -- next hour looks again.
        LIMIT CASE WHEN EXISTS (SELECT 1 FROM job_lease WHERE name = ?4)
          OR EXISTS (SELECT 1 FROM global_rank_day WHERE day = ?1)
          OR EXISTS (SELECT 1 FROM job_lease WHERE name = ?5 AND leased_until > ?6) THEN 0 ELSE ?2 END
      )
    `).bind(day, RANK_SNAPSHOT, now - RANK_FRESH_MS, claim, legacy, legacyLive),
    // The day is done once it has a snapshot, or when no older Worker may still be writing it.
    env.DB.prepare(`
      INSERT OR IGNORE INTO job_lease (name, leased_until) SELECT ?1, ?2
      WHERE EXISTS (SELECT 1 FROM global_rank_day WHERE day = ?3)
        OR NOT EXISTS (SELECT 1 FROM job_lease WHERE name = ?4 AND leased_until > ?5)
    `).bind(claim, now + 2 * DAY_MS, day, legacy, legacyLive),
  ]);
  counters.rows_written = (counters.rows_written ?? 0) + written(results);
}

/**
 * The day's pruning, once; its claim is committed with the deletes, so a failure leaves it open.
 * A claimed day is skipped before any delete runs: the deletes' own guard only keeps overlapping
 * deliveries apart, and SQLite would still walk retained history to evaluate it.
 */
async function prune(env: HourlyEnv, day: string, now: number, counters: Counters): Promise<void> {
  const claim = `global.prune-done:${day}`;
  if (await env.DB.prepare("SELECT 1 FROM job_lease WHERE name = ?").bind(claim).first()) return;
  const unclaimed = "NOT EXISTS (SELECT 1 FROM job_lease WHERE name = ?2)";
  const remove = (sql: string, bound: string | number) => env.DB.prepare(`${sql} AND ${unclaimed}`).bind(bound, claim);
  const results = await env.DB.batch([
    remove("DELETE FROM global_app_day WHERE day < ?1", daysBefore(day, KEEP_DAYS.appDay)),
    remove("DELETE FROM global_rank_day WHERE day < ?1", daysBefore(day, KEEP_DAYS.rankDay)),
    remove("DELETE FROM global_chart WHERE period < ?1", daysBefore(day, KEEP_DAYS.chart)),
    remove("DELETE FROM global_day WHERE day < ?1", daysBefore(day, KEEP_DAYS.counters)),
    remove("DELETE FROM global_blend WHERE at < ?1", now - BLEND_KEEP_MS),
    remove("DELETE FROM global_blend_meta WHERE at < ?1", now - BLEND_KEEP_MS),
    remove("DELETE FROM global_twitch WHERE updated_at < ?1", now - TWITCH_KEEP_MS),
    // Sample messages expire 2 h after their slot, so a day of claims is plenty.
    remove("DELETE FROM global_chunk WHERE slot < ?1", now - DAY_MS),
    // Old day leases of this job family are no longer needed.
    remove(
      "DELETE FROM job_lease WHERE (name LIKE 'global.slot:%' OR name LIKE 'global.chart-attempt:%' OR name LIKE 'global.ranks:%' OR name LIKE 'global.prune:%' OR name LIKE 'global.ranks-done:%' OR name LIKE 'global.prune-done:%' OR name LIKE 'global.blend:%' OR name LIKE 'global.blend-done:%' OR name LIKE 'global.twitch:%' OR name LIKE 'global.hourly-done:%' OR name LIKE 'global.retier:%') AND leased_until < ?1",
      now - DAY_MS,
    ),
    env.DB.prepare("INSERT OR IGNORE INTO job_lease (name, leased_until) VALUES (?, ?)").bind(claim, now + 2 * DAY_MS),
  ]);
  counters.rows_written = (counters.rows_written ?? 0) + written(results);
}

const HOURLY_STEPS = [...CHARTS, "igdb", "twitch", "retier", "ranks", "blend", "prune"] as const;

export interface HourlyMessage {
  kind: typeof GLOBAL_HOURLY;
  /** The start of the clock hour the cron queued this message for. */
  hour?: number;
}

/**
 * Hourly upkeep: tiers, the daily chart and IGDB reads, the hourly Twitch read, the daily rank
 * snapshot, the hourly blended snapshot and pruning, for the clock hour the message was queued for.
 * A delivery outside that hour, or without an exact hour, is dropped: the next hour's own message
 * does its work.
 * Every step runs even when another fails; a failure is rethrown so the message retries. Each
 * step that succeeds records itself for the hour, so a retry or a replayed delivery in the same
 * hour runs only the steps still unfinished.
 */
export async function runHourly(env: HourlyEnv, deps: HourlyDeps, message: Partial<HourlyMessage> = {}): Promise<Counters> {
  const now = deps.now();
  // Only the cron's own message for the current clock hour runs. Anything else (a late delivery,
  // an off-hour or malformed hour, a message queued before the hour was carried) is dropped before
  // any D1 work; the next cron's message does the hour's upkeep.
  const hour = hourOf(now);
  if (message.hour !== hour) return { expired: 1 };
  const day = utcDay(now);
  const counters: Counters = {};
  const errors: string[] = [];
  const marker = (name: string) => `global.hourly-done:${hour}:${name}`;
  const { results: finished } = await env.DB.prepare("SELECT name FROM job_lease WHERE name IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(HOURLY_STEPS.map(marker))).all<{ name: string }>();
  const done = new Set(finished.map((row) => row.name));
  const step = async (name: (typeof HOURLY_STEPS)[number], work: () => Promise<void>) => {
    const markerName = marker(name);
    if (done.has(markerName)) return;
    // Once the hour has ended, the rest is left to the next hour's own message.
    if (hourOf(deps.now()) !== hour) return;
    try {
      await work();
      await env.DB.prepare("INSERT OR IGNORE INTO job_lease (name, leased_until) VALUES (?, ?)").bind(markerName, hour + HOUR_MS).run();
      counters.rows_written = (counters.rows_written ?? 0) + 1;
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  for (const chart of CHARTS) await step(chart, () => refreshChart(env, chart, deps, counters));
  await step("igdb", () => refreshIgdb(env, deps, counters));
  await step("twitch", () => refreshTwitch(env, deps, hour, counters));
  await step("retier", async () => {
    counters.rows_written = (counters.rows_written ?? 0) + await retierOnce(env.DB, deps.now(), hour);
  });
  await step("ranks", () => snapshotRanks(env, day, deps.now(), counters));
  // The blend reads its inputs at its own clock, into the hour this message is for.
  await step("blend", () => snapshotBlend(env.DB, deps.now, hour, counters));
  await step("prune", () => prune(env, day, deps.now(), counters));
  await addCounters(env.DB, day, counters);
  if (errors.length > 0) throw new Error(errors.join("; "));
  return counters;
}
