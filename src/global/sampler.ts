import { DAY_MS, HOUR_MS, utcDay } from "../prices/engine";
import { acquireLease } from "../prices/lease";
import { readPlayers, steamFetch, type Fetch, type PlayerRead } from "./steam";

export const GLOBAL_SLOT = "global.slot";
export const GLOBAL_SAMPLE = "global.sample";

export const SLOT_MS = HOUR_MS / 2;
/** Valve allows 100,000 Web API calls a day per key; the rest is headroom for charts and retries. */
export const DAILY_CALL_CAP = 90_000;
export const TIER_SIZE = 1_000;
/**
 * An app is ranked only while its 24 h peak is this fresh. A daily-tier app is sampled about every
 * 24 h; an app whose reads keep failing drops out instead of holding an old peak.
 */
export const RANK_FRESH_MS = 26 * HOUR_MS;
export const TIER_INTERVAL_MS: Readonly<Record<number, number>> = { 1: SLOT_MS, 2: HOUR_MS, 3: DAY_MS };
/** Leftover budget per slot spent sweeping the catalog for Steam apps with players. */
export const MAX_DISCOVERY_PER_SLOT = 1_500;
/**
 * Apps per queue message. With 40 messages per consumer batch, an all-sample invocation uses
 * up to 4,800 Steam requests (redirects are disabled) and 160 D1 requests, counting each
 * D1 batch as one request. The paid Worker allows 10,000 subrequests and 1,000 D1 requests.
 */
export const SAMPLE_CHUNK = 120;
/** A sample message older than this (from its slot) is dropped unread. */
export const SAMPLE_EXPIRY_MS = 2 * HOUR_MS;
const CONCURRENCY = 6;
const RING_MS = DAY_MS;

export interface GlobalEnv {
  DB: D1Database;
  REFRESH_QUEUE: Queue;
  STEAM_WEB_API_KEY?: string;
}

export interface GlobalDeps {
  steamFetch: Fetch;
  now: () => number;
}

export const defaultGlobalDeps: GlobalDeps = { steamFetch, now: Date.now };

export interface SlotMessage {
  kind: typeof GLOBAL_SLOT;
  slot: number;
}

export interface SampleMessage {
  kind: typeof GLOBAL_SAMPLE;
  slot: number;
  /** Index within the slot; a chunk is claimed once, so redelivery never calls Steam again. */
  chunk: number;
  appids: number[];
  /** Catalog sweep: only apps that show players are added. */
  discover: boolean;
}

export interface Counters {
  /** Set when a delivery arrived after its hour and was dropped; never stored. */
  expired?: number;
  planned?: number;
  steam_calls?: number;
  sampled?: number;
  no_stats?: number;
  failures?: number;
  discovered?: number;
  chart_calls?: number;
  igdb_calls?: number;
  twitch_calls?: number;
  rows_written?: number;
}

const COUNTER_COLUMNS = [
  "planned", "steam_calls", "sampled", "no_stats", "failures", "discovered", "chart_calls", "igdb_calls", "twitch_calls", "rows_written",
] as const;

export function written(results: D1Result[]): number {
  return results.reduce((sum, result) => sum + (result.meta.rows_written ?? 0), 0);
}

/** Adds to the day's counters. The counter row's own write is counted in rows_written. */
export async function addCounters(db: D1Database, day: string, counters: Counters): Promise<void> {
  const values = COUNTER_COLUMNS.map((column) => (column === "rows_written" ? 1 : 0) + (counters[column] ?? 0));
  await db.prepare(`
    INSERT INTO global_day (day, ${COUNTER_COLUMNS.join(", ")}) VALUES (?, ${COUNTER_COLUMNS.map(() => "?").join(", ")})
    ON CONFLICT (day) DO UPDATE SET ${COUNTER_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(", ")}
  `).bind(day, ...values).run();
}

/** Queues this hour's two half-hour slots. The second waits in the queue, so one cron suffices. */
export function slotMessages(now: number): { body: SlotMessage; delaySeconds?: number }[] {
  const slot = Math.floor(now / SLOT_MS) * SLOT_MS;
  const next = slot + SLOT_MS;
  return [
    { body: { kind: GLOBAL_SLOT, slot } },
    { body: { kind: GLOBAL_SLOT, slot: next }, delaySeconds: Math.max(0, Math.ceil((next - now) / 1000)) },
  ];
}

/**
 * Atomically reserves Steam calls against the UTC day's cap before any request is sent, so retries,
 * redelivery and chunks that run after midnight can never take a day past the cap.
 */
export async function reserveCalls(db: D1Database, day: string, calls: number, cap = DAILY_CALL_CAP): Promise<boolean> {
  const result = await reservation(db, day, calls, cap, "", []).run();
  return result.meta.changes > 0;
}

function reservation(db: D1Database, day: string, calls: number, cap: number, condition: string, values: unknown[]) {
  return db.prepare(`
    INSERT INTO global_day (day, steam_calls, rows_written) SELECT ?1, ?2, 1 WHERE ?2 <= ?3 ${condition}
    ON CONFLICT (day) DO UPDATE SET steam_calls = steam_calls + ?2, rows_written = rows_written + 1
    WHERE steam_calls + ?2 <= ?3
  `).bind(day, calls, cap, ...values);
}

/**
 * Claims a chunk and reserves its calls in one transaction. The reservation applies only for the
 * delivery whose token won the claim, so a failed attempt leaves nothing behind and a redelivery
 * after a successful claim reserves nothing.
 */
async function claimAndReserve(db: D1Database, body: SampleMessage, day: string): Promise<"claimed" | "duplicate" | "budget"> {
  const token = crypto.randomUUID();
  const [claim, reserved] = await db.batch([
    db.prepare("INSERT INTO global_chunk (slot, chunk, token) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(body.slot, body.chunk, token),
    reservation(db, day, body.appids.length, DAILY_CALL_CAP,
      "AND EXISTS (SELECT 1 FROM global_chunk WHERE slot = ?4 AND chunk = ?5 AND token = ?6)", [body.slot, body.chunk, token]),
  ]);
  if (claim.meta.changes === 0) return "duplicate";
  return reserved.meta.changes > 0 ? "claimed" : "budget";
}

export interface SlotOutcome {
  skipped?: "stale" | "duplicate";
  budget?: number;
  due?: number;
  discover?: number;
  messages?: number;
}

/** No slot spends more than twice an even share of the day, even when budget is left late in the day. */
export const MAX_SLOT_BUDGET = 2 * Math.ceil(DAILY_CALL_CAP / (DAY_MS / SLOT_MS));

/**
 * Plans one half-hour slot: the due tracked apps first (tier order), then catalog discovery, all
 * inside an even share of what is left of the day's call cap. Chunks are sent in one queue call
 * before the plan is recorded; a failed send frees the slot so the retry plans it again.
 */
export async function planSlot(env: GlobalEnv, body: SlotMessage, now: number): Promise<SlotOutcome> {
  const { slot } = body;
  if (!Number.isSafeInteger(slot) || slot % SLOT_MS !== 0) throw new Error("invalid_slot");
  if (now - slot >= SLOT_MS) return { skipped: "stale" };
  const lease = `global.slot:${slot}`;
  if (!(await acquireLease(env.DB, lease, now, 2 * HOUR_MS))) return { skipped: "duplicate" };
  let sent = false;
  try {
    return await plan(env, slot, now, () => { sent = true; });
  } catch (error) {
    // Nothing was queued: free the slot so the retry plans it again.
    if (!sent) await env.DB.prepare("UPDATE job_lease SET leased_until = 0 WHERE name = ?").bind(lease).run();
    throw error;
  }
}

async function plan(env: GlobalEnv, slot: number, now: number, markSent: () => void): Promise<SlotOutcome> {

  const day = utcDay(slot);
  const used = await env.DB.prepare("SELECT max(planned, steam_calls) AS used FROM global_day WHERE day = ?")
    .bind(day).first<number>("used") ?? 0;
  const dayEnd = Date.parse(`${day}T00:00:00Z`) + DAY_MS;
  const slotsLeft = Math.max(1, Math.ceil((dayEnd - slot) / SLOT_MS));
  const budget = Math.min(MAX_SLOT_BUDGET, Math.max(0, Math.floor((DAILY_CALL_CAP - used) / slotsLeft)));

  const { results: dueRows } = await env.DB.prepare(
    "SELECT appid FROM global_app WHERE due_at <= ? ORDER BY tier, due_at, appid LIMIT ?",
  ).bind(slot, budget).all<{ appid: number }>();
  const due = dueRows.map((row) => row.appid);

  const discoverLimit = Math.min(MAX_DISCOVERY_PER_SLOT, budget - due.length);
  let discover: number[] = [];
  const statements: D1PreparedStatement[] = [];
  if (discoverLimit > 0) {
    const cursor = await env.DB.prepare("SELECT cursor FROM global_sweep WHERE id = 1").first<string>("cursor") ?? "";
    const { results } = await env.DB.prepare(`
      SELECT external_id FROM game_external_ids AS ids
      WHERE provider = 'steam' AND external_id > ?
        AND NOT EXISTS (SELECT 1 FROM global_app WHERE appid = CAST(ids.external_id AS INTEGER))
      ORDER BY external_id LIMIT ?
    `).bind(cursor, discoverLimit).all<{ external_id: string }>();
    discover = results.map((row) => Number(row.external_id)).filter((id) => Number.isSafeInteger(id) && id > 0);
    const finished = results.length < discoverLimit;
    statements.push(env.DB.prepare(
      "UPDATE global_sweep SET cursor = ?, cycles = cycles + ? WHERE id = 1",
    ).bind(finished ? "" : results.at(-1)!.external_id, Number(finished)));
  }

  const messages: { body: SampleMessage }[] = [];
  for (const [appids, isDiscovery] of [[due, false], [discover, true]] as const) {
    for (let start = 0; start < appids.length; start += SAMPLE_CHUNK) {
      messages.push({ body: {
        kind: GLOBAL_SAMPLE, slot, chunk: messages.length, appids: appids.slice(start, start + SAMPLE_CHUNK), discover: isDiscovery,
      } });
    }
  }
  if (messages.length > 0) {
    // MAX_SLOT_BUDGET keeps a slot inside one sendBatch call (at most 100 messages).
    await env.REFRESH_QUEUE.sendBatch(messages);
    markSent();
  }
  const results = statements.length > 0 ? await env.DB.batch(statements) : [];
  await addCounters(env.DB, day, { planned: due.length + discover.length, rows_written: written(results) + 1 });
  return { budget, due: due.length, discover: discover.length, messages: messages.length };
}

type Observed = PlayerRead & { at: number };

/**
 * Reads players for each app with bounded concurrency. A block stops further calls, and so does
 * the end of the UTC day the calls were reserved on. Each read records when it was observed.
 */
async function readAll(appids: number[], fetcher: Fetch, now: () => number, dayEnd: number, key?: string): Promise<Map<number, Observed>> {
  const reads = new Map<number, Observed>();
  let next = 0;
  let blocked = false;
  async function worker(): Promise<void> {
    while (!blocked && next < appids.length && now() < dayEnd) {
      const appid = appids[next++];
      const read = await readPlayers(fetcher, appid, key);
      reads.set(appid, { ...read, at: now() });
      if (read.kind === "blocked") blocked = true;
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, appids.length) }, worker));
  return reads;
}

type Ring = [minute: number, players: number][];

function parseRing(text: string): Ring {
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is [number, number] =>
      Array.isArray(entry) && entry.length === 2 && Number.isSafeInteger(entry[0]) && Number.isSafeInteger(entry[1]));
  } catch {
    return [];
  }
}

export interface SampleState {
  recent: string;
  peak_24h: number;
  day: string;
  day_peak: number;
}

/** Folds one sample into an app's 24 h ring, 24 h peak and running UTC-day peak. */
export function foldSample(previous: SampleState | null, players: number, at: number): SampleState & { flush: { day: string; peak: number } | null } {
  const minute = Math.floor(at / 60_000);
  const since = Math.floor((at - RING_MS) / 60_000);
  const ring = parseRing(previous?.recent ?? "[]").filter(([entry]) => entry > since && entry < minute);
  ring.push([minute, players]);
  const day = utcDay(at);
  const sameDay = previous?.day === day;
  return {
    recent: JSON.stringify(ring.slice(-64)),
    peak_24h: Math.max(...ring.map(([, count]) => count)),
    day,
    day_peak: sameDay ? Math.max(previous.day_peak, players) : players,
    flush: previous && previous.day !== "" && !sameDay ? { day: previous.day, peak: previous.day_peak } : null,
  };
}

interface AppRow extends SampleState {
  appid: number;
  sampled_at: number;
}

export interface SampleOutcome {
  skipped?: "duplicate" | "budget" | "expired";
  calls: number;
  sampled: number;
  noStats: number;
  failures: number;
  discovered: number;
  blocked: boolean;
}

function validMessage(body: SampleMessage): boolean {
  const { appids } = body;
  return Number.isSafeInteger(body.slot) && Number.isSafeInteger(body.chunk) && body.chunk >= 0 &&
    Array.isArray(appids) && appids.length <= SAMPLE_CHUNK && appids.every((id) => Number.isSafeInteger(id) && id > 0);
}

/** The next due time from the tier the app has when the write lands, so a promotion is never undone. */
const DUE_BY_TIER = `CASE global_app.tier WHEN 1 THEN ${TIER_INTERVAL_MS[1]} WHEN 2 THEN ${TIER_INTERVAL_MS[2]} ELSE ${TIER_INTERVAL_MS[3]} END`;

export async function sampleChunk(env: GlobalEnv, body: SampleMessage, deps: GlobalDeps): Promise<SampleOutcome> {
  if (!validMessage(body)) throw new Error("invalid_sample_message");
  const db = env.DB;
  const outcome: SampleOutcome = { calls: 0, sampled: 0, noStats: 0, failures: 0, discovered: 0, blocked: false };
  const start = deps.now();
  // Samples this old are worth nothing; dropping them also bounds how long claims must be kept.
  if (start - body.slot > SAMPLE_EXPIRY_MS) return { ...outcome, skipped: "expired" };
  const callDay = utcDay(start);
  const claim = await claimAndReserve(db, body, callDay);
  if (claim === "duplicate") return { ...outcome, skipped: "duplicate" };
  if (claim === "budget") {
    console.warn({ event: "global_budget_exhausted", day: callDay, slot: body.slot, chunk: body.chunk });
    await addCounters(db, callDay, { rows_written: 1 });
    return { ...outcome, skipped: "budget" };
  }

  const dayEnd = Date.parse(`${callDay}T00:00:00Z`) + DAY_MS;
  const reads = await readAll(body.appids, deps.steamFetch, deps.now, dayEnd, env.STEAM_WEB_API_KEY?.trim() || undefined);
  outcome.calls = reads.size;
  const now = deps.now();
  const day = utcDay(now);

  const { results: rows } = await db.prepare(`
    SELECT appid, sampled_at, recent, peak_24h, day, day_peak FROM global_app
    WHERE appid IN (SELECT value FROM json_each(?))
  `).bind(JSON.stringify(body.appids)).all<AppRow>();
  const tracked = new Map(rows.map((row) => [row.appid, row]));

  type Update = { appid: number; players: number; recent: string; peak_24h: number; day: string; day_peak: number; at: number; prev?: number };
  const added: Update[] = [];
  const failed: { appid: number; at: number }[] = [];
  const flushed: { appid: number; day: string; peak: number }[] = [];
  // peak_24h is set only when it changes, so the rank index is not rewritten on every sample.
  const updated: Update[] = [];
  const peaked: Update[] = [];

  for (const [appid, read] of reads) {
    if (read.kind === "blocked") {
      outcome.blocked = true;
      continue;
    }
    if (read.kind === "none") outcome.noStats++;
    if (read.kind === "failed") outcome.failures++;
    const row = tracked.get(appid);
    if (!row) {
      // Discovery, or an app dropped since planning: add it only when it shows players.
      if (read.kind === "players" && read.players > 0) {
        const { recent, peak_24h, day: sampleDay, day_peak } = foldSample(null, read.players, read.at);
        added.push({ appid, players: read.players, recent, peak_24h, day: sampleDay, day_peak, at: read.at });
        outcome.discovered++;
        outcome.sampled++;
      }
      continue;
    }
    if (read.kind === "failed") {
      failed.push({ appid, at: read.at });
      continue;
    }
    // An app Steam keeps no stats for reads as zero players and stays on the daily tier.
    const players = read.kind === "players" ? read.players : 0;
    // An observation older than the stored sample (a delayed chunk) is dropped.
    if (read.at <= row.sampled_at) continue;
    const { flush, ...state } = foldSample(row, players, read.at);
    if (flush) flushed.push({ appid, ...flush });
    (state.peak_24h === row.peak_24h ? updated : peaked).push({ appid, players, ...state, at: read.at, prev: row.sampled_at });
    if (read.kind === "players") outcome.sampled++;
  }

  // One bulk statement per kind keeps a chunk to a handful of D1 queries. A fold writes only if the
  // row still holds the sample it was folded from (compare-and-swap on sampled_at), so a chunk never
  // overwrites another chunk's sample, ring or peaks with state computed from an older row; reads
  // older than the stored sample were dropped above. The next due time counts from the observation's slot and
  // the tier the app has when the write lands, so neither a delayed chunk nor a promotion is undone.
  const statements: D1PreparedStatement[] = [];
  const update = (list: Update[], peak: boolean) => db.prepare(`
    UPDATE global_app SET players = v.value->>'players', sampled_at = v.value->>'at',
      due_at = (v.value->>'at') / ${SLOT_MS} * ${SLOT_MS} + ${DUE_BY_TIER},
      recent = v.value->>'recent', day = v.value->>'day', day_peak = v.value->>'day_peak', failures = 0
      ${peak ? ", peak_24h = v.value->>'peak_24h'" : ""}
    FROM json_each(?1) AS v WHERE global_app.appid = v.value->>'appid' AND global_app.sampled_at = v.value->>'prev'
  `).bind(JSON.stringify(list));
  if (flushed.length > 0) {
    statements.push(db.prepare(`
      INSERT INTO global_app_day (appid, day, peak)
      SELECT value->>'appid', value->>'day', value->>'peak' FROM json_each(?) WHERE true
      ON CONFLICT (appid, day) DO UPDATE SET peak = excluded.peak WHERE excluded.peak > peak
    `).bind(JSON.stringify(flushed)));
  }
  if (updated.length > 0) statements.push(update(updated, false));
  if (peaked.length > 0) statements.push(update(peaked, true));
  if (failed.length > 0) {
    // Failed reads retry after 1 h, 2 h, ... and never later than the tier's own interval. A failure
    // never pulls due_at back or touches a row sampled after it.
    statements.push(db.prepare(`
      UPDATE global_app SET failures = failures + 1, due_at = max(due_at,
        (v.value->>'at') / ${SLOT_MS} * ${SLOT_MS} + min(${DUE_BY_TIER}, ${HOUR_MS} * (failures + 1)))
      FROM json_each(?1) AS v WHERE global_app.appid = v.value->>'appid' AND global_app.sampled_at < v.value->>'at'
    `).bind(JSON.stringify(failed)));
  }
  if (added.length > 0) {
    statements.push(db.prepare(`
      INSERT INTO global_app (appid, tier, players, sampled_at, due_at, recent, peak_24h, day, day_peak)
      SELECT value->>'appid', 3, value->>'players', value->>'at', (value->>'at') / ${SLOT_MS} * ${SLOT_MS} + ${TIER_INTERVAL_MS[3]},
        value->>'recent', value->>'peak_24h', value->>'day', value->>'day_peak'
      FROM json_each(?1) WHERE true ON CONFLICT (appid) DO NOTHING
    `).bind(JSON.stringify(added)));
  }

  const results = statements.length > 0 ? await db.batch(statements) : [];
  await addCounters(db, day, {
    sampled: outcome.sampled,
    no_stats: outcome.noStats,
    failures: outcome.failures,
    discovered: outcome.discovered,
    // The chunk claim.
    rows_written: written(results) + 1,
  });
  if (outcome.blocked) console.warn({ event: "global_steam_blocked", slot: body.slot, calls: outcome.calls });
  return outcome;
}
