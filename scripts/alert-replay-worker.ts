// The replay behind `node scripts/alert-recovery.mjs release`: this checkout's price writes, bundled and run in local
// workerd. DB holds the starting export and END the ending export, both local copies. Nothing here reaches production,
// a queue or a receiver.
import type { WorkerEnv } from "../src/env";
import { adapterFor } from "../src/prices/engine";
import { steamCheckKeys } from "../src/prices/heat";
import { type ApplyInput, applyOffers } from "../src/prices/refresh";
import type { StoreAdapter } from "../src/prices/types";

type Row = Record<string, unknown>;
type Env = Pick<WorkerEnv, "DB" | "DATA"> & { END: D1Database };

// Applies END's readings with after < seq <= through to DB in capture order, as the live build would have, and returns
// the drops that raised. The caller has checked that every reading in the range is whole.
export async function replayCapture(env: Env, after: number, through: number) {
  const { DB: db, END: end } = env;
  const rows = (
    await end
      .prepare("SELECT * FROM price_input_capture WHERE seq > ? AND seq <= ? ORDER BY seq")
      .bind(after, through)
      .all<Row>()
  ).results;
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
  // A drop is raised only for a matching subscription. DB gets END's rules alone, under one synthetic key.
  const rules = (
    await end
      .prepare(`SELECT a.game_id, a.store, a.region, a.currency, a.drop_percent, a.target_minor, a.created_at, a.verified_at
    FROM price_alerts a JOIN api_keys k ON k.id = a.key_id JOIN accounts account ON account.id = k.account_id
    WHERE a.verified_at IS NOT NULL AND k.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      AND account.status = 'active' AND account.plan IN ('starter', 'pro', 'business') ORDER BY a.id`)
      .all<Row>()
  ).results;
  await db.batch([
    db.prepare(
      "INSERT INTO accounts (id, name, plan, created_at, updated_at) VALUES ('acct_replay', 'replay', 'starter', '', '') ON CONFLICT DO NOTHING",
    ),
    db
      .prepare(`INSERT INTO api_keys (id, account_id, key_hash, last4, status, created_at)
      VALUES ('replaykey0000000', 'acct_replay', ?, '0000', 'active', '') ON CONFLICT DO NOTHING`)
      .bind("0".repeat(64)),
    db.prepare("DELETE FROM price_alerts"),
    db.prepare("DELETE FROM price_alert_drops"),
    ...rules.map((r, i) =>
      db
        .prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
      drop_percent, target_minor, created_at, verified_at) VALUES (?, 'replaykey0000000', '', '', '', ?, ?, ?, ?, ?, ?, ?, ?)`)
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
  await copyCatalog(end, db, rows);
  // A queue that only records, so a drop's wake-up message reaches no consumer.
  const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
  // applyOffers reads and writes only these bindings.
  const target: Partial<WorkerEnv> = { DB: db, DATA: env.DATA, PRICE_ALERT_QUEUE: queue };
  let applied = 0;
  for (const parts of readings.values()) {
    const head = parts.find((p) => p.part === 0)!;
    const reading = JSON.parse(head.reading as string);
    // A private reading carries no prices, so it can raise no drop.
    if (reading.private) continue;
    const done = await db
      .prepare(`SELECT 1 FROM price_input_capture WHERE store = ? AND region = ? AND check_key = ?
      AND fetched_at = ? AND body_hash = ? AND part = 0`)
      .bind(head.store, head.region, head.check_key, head.fetched_at, head.body_hash)
      .first();
    if (done) continue;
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
    const input: ApplyInput = {
      region: head.region as string,
      checkKey: head.check_key as string,
      offers: parts.flatMap((p) => JSON.parse(p.reading as string).offers),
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
    // A capture commits only with the batch it records, so the store's gate was open: no requireOpenGate.
    await applyOffers(target as WorkerEnv, adapter, input);
    applied += 1;
  }
  const drops = (await db.prepare("SELECT * FROM price_alert_drops ORDER BY id").all<Row>())
    .results;
  // Each reading's store, region, observation time and first seq.
  const replayed = [...readings.values()].map(([row]) => [
    row.store as string,
    row.region as string,
    row.fetched_at as number,
    row.seq as number,
  ]);
  return { readings: readings.size, applied, replayed, drops };
}

// A drop records the product's game and slug, so DB gets END's catalog rows for the captured products: their store
// mappings, their games and the games merged with them, and their slugs.
async function copyCatalog(end: D1Database, db: D1Database, captures: Row[]) {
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
      await end
        .prepare("SELECT * FROM game_external_ids WHERE provider = ? AND external_id = ?")
        .bind(store, product)
        .all<Row>()
    ).results) {
      rows.push(["game_external_ids", r]);
      games.add(r.game_id as string);
    }
    for (const r of (
      await end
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
        await end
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

export default {
  async fetch(request: Request, env: Env) {
    const { after, through } = await request.json<{ after: number; through: number }>();
    return Response.json(await replayCapture(env, after, through));
  },
};
