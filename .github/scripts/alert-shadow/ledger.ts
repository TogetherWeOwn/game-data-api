// Price-alert shadow proof: the isolated shadow verification with its verdicts kept in the reference database, written
// ahead of each pass, and one pass at a time per attempt. run.mjs copies it into test/ of the candidate tree. A prototype, not Worker code.
import { env } from "cloudflare:workers";
import { type WorkerEnv } from "../src/env";
import { adapterFor } from "../src/prices/engine";
import { steamCheckKeys } from "../src/prices/heat";
import { type ApplyInput, applyOffers } from "../src/prices/refresh";
import type { StoreAdapter } from "../src/prices/types";

type Row = Record<string, unknown>;
// The candidate's CAPTURE_ROWS (src/prices/capture.ts). Once MAX(seq) reaches it the capture stops for good, so MAX(seq)
// stops moving while readings go uncaptured, and no pass can cover them.
const CAPTURE_ROWS = 20_000;

// The live capture in one statement: every reading all or none, and MAX(seq) and COUNT(*) of exactly these rows.
export const captured = async (live: D1Database) =>
  (await live.prepare("SELECT * FROM price_input_capture ORDER BY seq").all<Row>()).results;

// The capture rows grouped by reading. Every reading must hold parts 0 to n - 1 once each, n from its part 0 (a private
// reading has only part 0), so a missing or repeated part stops the pass before anything is applied.
function readingsOf(rows: Row[]) {
  const readings = new Map<string, Row[]>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.store,
      row.region,
      row.check_key,
      row.fetched_at,
      row.body_hash,
    ]);
    readings.set(key, [...(readings.get(key) ?? []), row]);
  }
  for (const [key, parts] of readings) {
    parts.sort((a, b) => (a.part as number) - (b.part as number));
    const head = parts.find((p) => p.part === 0);
    const total = head
      ? ((JSON.parse(head.reading as string) as { parts?: number }).parts ?? 1)
      : undefined;
    if (parts.length !== total || parts.some((p, i) => p.part !== i))
      throw new Error(
        `incomplete capture: reading ${key} has parts [${parts.map((p) => p.part)}] of ${total ?? "unknown"}`,
      );
  }
  return readings;
}

// A replay target: an isolated database with R2 reads passed through and writes kept, and a queue that only records.
// Nothing it holds reaches the live database, the live queue or live R2, so it cannot send or authorize an alert.
export function target(db: D1Database, sent: unknown[] = []) {
  const kept = new Map<string, string>();
  const data = {
    head: async (key: string) => (kept.has(key) ? ({ key } as R2Object) : env.DATA.head(key)),
    get: async (key: string) => env.DATA.get(key),
    put: async (key: string, value: string) => {
      kept.set(key, String(value));
      return { key } as R2Object;
    },
  } as unknown as R2Bucket;
  const queue = {
    send: async (m: unknown) => {
      sent.push(m);
    },
    sendBatch: async (ms: unknown[]) => {
      sent.push(...ms);
    },
  } as unknown as Queue;
  return { env: { ...env, DB: db, DATA: data, PRICE_ALERT_QUEUE: queue } as WorkerEnv, kept, sent };
}
export type Target = ReturnType<typeof target>;
// A faulty candidate rewrites, skips or fails on a reading. null skips it.
export type Fault = (
  input: ApplyInput,
  adapter: StoreAdapter,
  newest: Map<string, number>,
) => ApplyInput | null;

// Replays every committed public reading, in capture order, that the target has not applied yet. A reading counts as
// applied when the target holds its capture row, which the reading's own batch writes, so a pass that overlaps
// another, restarts or reruns applies each reading once and in order.
export async function replay(live: D1Database, to: Target, fault?: Fault, rows?: Row[]) {
  const results = rows ?? (await captured(live));
  const readings = readingsOf(results);
  // The drop trigger raises a drop only for a matching live subscription. The target gets the rules alone, under one
  // synthetic key: no endpoint, secret, key or account of a customer.
  const rules = (
    await live
      .prepare(`SELECT a.game_id, a.store, a.region, a.currency, a.drop_percent, a.target_minor, a.created_at, a.verified_at
    FROM price_alerts a JOIN api_keys k ON k.id = a.key_id JOIN accounts account ON account.id = k.account_id
    WHERE a.verified_at IS NOT NULL AND k.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      AND account.status = 'active' AND account.plan IN ('starter', 'pro', 'business') ORDER BY a.id`)
      .all<Row>()
  ).results;
  const db = to.env.DB;
  await db.batch([
    db.prepare(
      "INSERT INTO accounts (id, name, plan, created_at, updated_at) VALUES ('acct_shadow', 'shadow', 'starter', '', '') ON CONFLICT DO NOTHING",
    ),
    db
      .prepare(`INSERT INTO api_keys (id, account_id, key_hash, last4, status, created_at) VALUES ('shadowkey0000000', 'acct_shadow', ?, '0000', 'active', '')
      ON CONFLICT DO NOTHING`)
      .bind("0".repeat(64)),
    db.prepare("DELETE FROM price_alerts"),
    ...rules.map((r, i) =>
      db
        .prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
      drop_percent, target_minor, created_at, verified_at) VALUES (?, 'shadowkey0000000', '', '', '', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          `rule-${i}`,
          r.game_id,
          r.store,
          r.region,
          r.currency,
          r.drop_percent,
          r.target_minor,
          r.created_at,
          r.verified_at,
        ),
    ),
  ]);
  await copyCatalog(live, db, results);
  const newest = new Map<string, number>();
  let applied = 0;
  for (const parts of readings.values()) {
    const head = parts.find((p) => p.part === 0)!;
    const reading = JSON.parse(head.reading as string);
    if (reading.private) continue;
    const offers = parts.flatMap((p) => JSON.parse(p.reading as string).offers);
    const base = adapterFor(head.store as string)!;
    const adapter = {
      ...base,
      route: reading.route,
      ...(base.priceFetchStep
        ? { priceFetchStep: reading.fetchStep }
        : { fetchStep: reading.fetchStep }),
    } as StoreAdapter;
    const rule = reading.crossCheckKeys as
      | "steam"
      | { all: string[] }
      | { byId: Record<string, string[]> }
      | undefined;
    const crossCheckKeys =
      rule === undefined
        ? undefined
        : rule === "steam"
          ? (id: string) => steamCheckKeys(id).filter((k) => k !== head.check_key)
          : "all" in rule
            ? () => rule.all
            : (id: string) => rule.byId[id] ?? [];
    let input: ApplyInput | null = {
      region: head.region as string,
      checkKey: head.check_key as string,
      offers,
      unconfirmedIds: reading.unconfirmedIds,
      confirmedIds: reading.confirmedIds,
      recordCheck: reading.recordCheck,
      pageReadAt: reading.pageReadAt,
      pageProductUuid: reading.pageProductUuid,
      confirmedSignalKeys: reading.confirmedSignalKeys,
      conditionalArchive: reading.conditionalArchive,
      observationFetchStep: reading.observationFetchStep,
      notModifiedReads: reading.notModifiedReads,
      ...(crossCheckKeys && { crossCheckKeys }),
      rawResponses: [],
      bodyHash: head.body_hash as string,
      fetchedAt: head.fetched_at as number,
    };
    // No requireOpenGate: a capture commits only with the batch it records, so its gate was open. The isolated
    // databases hold no canary state, and the gate is the store's health, not the price logic under test.
    input = fault ? fault(input, adapter, newest) : input;
    for (const o of offers)
      newest.set(o.productId, Math.max(newest.get(o.productId) ?? 0, head.fetched_at as number));
    if (input === null) continue;
    const done =
      await to.env.DB.prepare(`SELECT 1 FROM price_input_capture WHERE store = ? AND region = ? AND check_key = ?
      AND fetched_at = ? AND body_hash = ? AND part = 0`)
        .bind(head.store, input.region, input.checkKey, input.fetchedAt, input.bodyHash)
        .first();
    if (done) continue;
    await applyOffers(to.env, adapter, input);
    applied += 1;
  }
  return {
    readings: readings.size,
    applied,
    seq: Math.max(0, ...results.map((r) => r.seq as number)),
    rows: results.length,
  };
}

// The drop trigger resolves a product to its game through the catalog, and a drop records the game and the product's
// slug. So each target gets the public catalog rows of the captured products: their store mappings, their games and the
// games merged with them, and their slugs. No customer data. A restored target already holds rows from an earlier pass,
// so a row the mirror has since changed (a new slug) is updated, not kept.
async function copyCatalog(live: D1Database, db: D1Database, captures: Row[]) {
  const products = [
    ...new Set(
      captures.flatMap((c) =>
        (JSON.parse(c.reading as string).offers ?? []).map((o: { productId: string }) =>
          JSON.stringify([c.store, o.productId]),
        ),
      ),
    ),
  ].map((k) => JSON.parse(k) as [string, string]);
  const rows: [string, Row][] = [];
  const games = new Set<string>();
  for (const [store, product] of products) {
    for (const r of (
      await live
        .prepare("SELECT * FROM game_external_ids WHERE provider = ? AND external_id = ?")
        .bind(store, product)
        .all<Row>()
    ).results) {
      rows.push(["game_external_ids", r]);
      games.add(r.game_id as string);
    }
    for (const r of (
      await live
        .prepare("SELECT * FROM store_product_slug WHERE store = ? AND product_id = ?")
        .bind(store, product)
        .all<Row>()
    ).results)
      rows.push(["store_product_slug", r]);
  }
  const seen = new Set<string>();
  for (let frontier = [...games], hops = 0; frontier.length && hops <= 32; hops += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      if (seen.has(id)) continue;
      seen.add(id);
      for (const g of (
        await live
          .prepare("SELECT * FROM games WHERE id = ? OR merged_into = ?")
          .bind(id, id)
          .all<Row>()
      ).results) {
        if (!rows.some(([t, r]) => t === "games" && r.id === g.id)) rows.push(["games", g]);
        for (const other of [g.id, g.merged_into])
          if (typeof other === "string" && !seen.has(other)) next.push(other);
      }
    }
    frontier = next;
  }
  if (rows.length === 0) return;
  await db.batch([
    db.prepare("PRAGMA defer_foreign_keys = on"),
    ...rows
      .sort(([a], [b]) => (a === "games" ? -1 : b === "games" ? 1 : 0))
      .map(([table, r]) => {
        const cols = Object.keys(r).map((c) => `"${c}"`);
        return db
          .prepare(
            `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
            ON CONFLICT DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(", ")}
            WHERE ${cols.map((c) => `${table}.${c} IS NOT excluded.${c}`).join(" OR ")}`,
          )
          .bind(...Object.values(r));
      }),
  ]);
}

const DROP_KEY = [
  "store",
  "region",
  "product_id",
  "currency",
  "game_id",
  "product_slug",
  "previous_minor",
  "final_minor",
  "observed_at",
];
const dropSet = async (db: D1Database) =>
  (
    await db
      .prepare(
        `SELECT ${DROP_KEY.join(", ")} FROM price_alert_drops ORDER BY ${DROP_KEY.join(", ")}`,
      )
      .all<Row>()
  ).results.map((r) => JSON.stringify(DROP_KEY.map((k) => r[k])));

// The attempt's verdicts, in the reference database: the verifier's own store, which the candidate never writes. A
// pass records "started" before it replays anything and its outcome after, so a pass that dies, or whose outcome is
// lost, stays "started" and refuses activation. At most one row is "started": a pass takes it in one statement, and a
// pass that finds it taken replays nothing. So passes never share the isolated databases, concurrency is read from the
// ledger rather than guessed from an error's text, and every error a replay raises is a failure. A fresh attempt is a
// fresh pair of databases.
const LEDGER = [
  `CREATE TABLE IF NOT EXISTS shadow_verdict (n INTEGER PRIMARY KEY, pass TEXT NOT NULL UNIQUE, at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('started', 'match', 'mismatch', 'failed')), seq INTEGER, rows INTEGER,
  detail TEXT) STRICT`,
  "CREATE UNIQUE INDEX IF NOT EXISTS shadow_verdict_one_started ON shadow_verdict (state) WHERE state = 'started'",
];
const ensureLedger = (db: D1Database) => db.batch(LEDGER.map((sql) => db.prepare(sql)));

// What a test injects. fault: the candidate's code. failReference: the reference replay fails mid-pass with this text.
// die: the process dies after the comparison, before the outcome is written.
export interface PassOptions {
  fault?: Fault;
  failReference?: string;
  die?: boolean;
}
export class ProcessDeath extends Error {}

export async function shadowPass(
  at: number,
  reference: Target,
  candidate: Target,
  options: PassOptions = {},
) {
  const ledger = reference.env.DB;
  const pass = crypto.randomUUID();
  await ensureLedger(ledger);
  const taken = await ledger
    .prepare(`INSERT INTO shadow_verdict (pass, at, state) SELECT ?, ?, 'started'
    WHERE NOT EXISTS (SELECT 1 FROM shadow_verdict WHERE state = 'started')`)
    .bind(pass, at)
    .run();
  if (taken.meta.changes !== 1)
    return { pass, state: "busy", detail: "another pass of this attempt is started" };
  const finish = (state: string, seq: number | null, rows: number | null, detail: string) =>
    ledger
      .prepare(
        "UPDATE shadow_verdict SET state = ?, seq = ?, rows = ?, detail = ? WHERE pass = ? AND state = 'started'",
      )
      .bind(state, seq, rows, detail.slice(0, 300), pass)
      .run();
  try {
    // Both replays read one snapshot of the capture, so the pass compares the same input and records what it covered.
    const rows = await captured(env.DB);
    const r = await replay(
      env.DB,
      {
        ...reference,
        env: options.failReference ? failing(reference.env, options.failReference) : reference.env,
      },
      undefined,
      rows,
    );
    await replay(env.DB, candidate, options.fault, rows);
    const [ref, cand] = await Promise.all([dropSet(reference.env.DB), dropSet(candidate.env.DB)]);
    if (options.die) throw new ProcessDeath("process died before recording the outcome");
    const match = ref.join() === cand.join();
    const detail = match
      ? `${ref.length} drops`
      : `missing ${ref.filter((x) => !cand.includes(x)).join(" ")} extra ${cand.filter((x) => !ref.includes(x)).join(" ")}`;
    await finish(match ? "match" : "mismatch", r.seq, r.rows, detail);
    return { pass, state: match ? "match" : "mismatch", detail };
  } catch (error) {
    if (error instanceof ProcessDeath) throw error;
    await finish("failed", null, null, String(error));
    return { pass, state: "failed", detail: String(error).slice(0, 120) };
  }
}
// The reference's database fails on its first write after the pass has begun.
function failing(base: WorkerEnv, message: string): WorkerEnv {
  const db = new Proxy(base.DB, {
    get(t, p) {
      if (p === "batch")
        return async () => {
          throw new Error(message);
        };
      const v: unknown = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ...base, DB: db };
}

// Read from the databases alone: no state in memory. Allowed only while the capture is below its cap, when no pass of
// this attempt failed, mismatched or is unfinished, and the newest clean pass covered exactly the live capture: its
// MAX(seq) and its row count, since seq may have gaps.
export async function activation(live: D1Database, ledger: D1Database) {
  await ensureLedger(ledger);
  const now = (await live
    .prepare("SELECT COALESCE(MAX(seq), 0) AS seq, COUNT(*) AS rows FROM price_input_capture")
    .first<{ seq: number; rows: number }>())!;
  if (now.seq >= CAPTURE_ROWS)
    return { allowed: false, reason: `capture is at its cap (${now.seq} >= ${CAPTURE_ROWS})` };
  const rows = (
    await ledger
      .prepare("SELECT state, seq, rows, detail FROM shadow_verdict ORDER BY n")
      .all<{ state: string; seq: number | null; rows: number | null; detail: string | null }>()
  ).results;
  const bad = rows.find((r) => ["started", "mismatch", "failed"].includes(r.state));
  if (bad)
    return {
      allowed: false,
      reason: `${bad.state}${bad.detail ? `: ${bad.detail.slice(0, 60)}` : ""}`,
    };
  const last = rows.filter((r) => r.state === "match").at(-1);
  if (!last) return { allowed: false, reason: "no clean pass" };
  return last.seq === now.seq && last.rows === now.rows
    ? { allowed: true, reason: "verified" }
    : { allowed: false, reason: "behind" };
}
