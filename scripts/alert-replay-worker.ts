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
// every price fall that raised. The caller has checked that every reading in the range is whole. Only END's capture is
// read: its rules and catalog do not decide what is released.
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
  // price_alert_capture_drop raises a drop only for a covered product and records its game; here the same update
  // records every fall, and the release asks production which ones its alerts cover. A second replay on DB finds the
  // replacement already in place.
  const trigger = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger'
      AND name IN ('price_alert_capture_drop', 'replay_price_fall') ORDER BY name LIMIT 1`)
    .first<string>("sql");
  const when = trigger?.match(/\bON price_current\s+(WHEN[\s\S]*?)\s+BEGIN\b/)?.[1];
  if (!when) throw new Error("price_alert_capture_drop has no WHEN clause to replay");
  await db.batch([
    db.prepare("DROP TRIGGER IF EXISTS price_alert_capture_drop"),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS replay_price_fall AFTER UPDATE OF final_minor ON price_current ${when}
    BEGIN
      INSERT INTO price_alert_drops (store, product_id, region, currency, game_id, previous_minor, final_minor, observed_at)
      VALUES (NEW.store, NEW.product_id, NEW.region, NEW.currency, '', OLD.final_minor, NEW.final_minor, NEW.changed_at);
    END`),
    db.prepare("DELETE FROM price_alert_drops"),
  ]);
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
  const movements = (
    await db
      .prepare(`SELECT store, product_id, region, currency, previous_minor, final_minor, observed_at
      FROM price_alert_drops ORDER BY store, region, product_id, observed_at`)
      .all<Row>()
  ).results;
  // Each reading's store, region, observation time and first seq.
  const replayed = [...readings.values()].map(([row]) => [
    row.store as string,
    row.region as string,
    row.fetched_at as number,
    row.seq as number,
  ]);
  return { readings: readings.size, applied, replayed, movements };
}

export default {
  async fetch(request: Request, env: Env) {
    const { after, through } = await request.json<{ after: number; through: number }>();
    return Response.json(await replayCapture(env, after, through));
  },
};
