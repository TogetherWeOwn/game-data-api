import type { WorkerEnv } from "../../env";
import { DAY_MS, utcDay } from "../../prices/engine";
import { getStoreHealth, isBackingOff } from "../../prices/health";
import type { PlanEntry, PriceDetailMessage } from "../../prices/types";

const MAX_COVERED_BATCHES_PER_TICK = 25;
const PENDING = "name GLOB 'psn-detail:*' AND sent_at IS NULL";
const CHARGED =
  "EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?1 AND payload ->> '$.last' = ?2)";

const ledgerName = (day: string) => `psn-budget:${day}`;
const readName = (key: string) => `psn-read:${key}`;

interface Ledger {
  total: number;
  regions: Record<string, number>;
}

interface DetailBatch {
  region: string;
  sweepAt: number;
  details: PlanEntry[];
}

interface Charge {
  day: string;
  id: string;
  region: string;
  reads: number;
  cap: number;
  now: number;
}

/** PSN product pages the Worker may read in one UTC day, or null for no cap. An unreadable setting defers every read. */
export function psnDetailDailyCap(env: WorkerEnv): number | null {
  const setting = env.PSN_DETAIL_DAILY_CAP?.trim();
  if (!setting) return null;
  const cap = /^\d+$/.test(setting) ? Number(setting) : NaN;
  if (Number.isSafeInteger(cap)) return cap;
  console.error({ event: "psn_detail_cap_invalid" });
  return 0;
}

function chargeStatement(
  db: D1Database,
  charge: Charge,
  condition = "true",
  values: unknown[] = [],
) {
  return db
    .prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at)
       SELECT ?1, json_object('total', ?4, 'regions', json_object(?3, ?4), 'last', ?2), ?6
       WHERE ?4 <= ?5 AND ${condition}
       ON CONFLICT (name) DO UPDATE SET payload = json_set(
         payload,
         '$.total', payload ->> '$.total' + ?4,
         '$.regions.' || ?3, coalesce(payload ->> ('$.regions.' || ?3), 0) + ?4,
         '$.last', ?2
       )
       WHERE payload ->> '$.total' + ?4 <= ?5`,
    )
    .bind(
      ledgerName(charge.day),
      charge.id,
      charge.region,
      charge.reads,
      charge.cap,
      charge.now,
      ...values,
    );
}

function deferStatement(db: D1Database, batch: DetailBatch, stagedAt: number) {
  const keys = batch.details.map(({ key }) => key).join(",");
  return db
    .prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (name) DO UPDATE SET created_at = max(created_at, excluded.created_at), sent_at = NULL`,
    )
    .bind(`psn-detail:${batch.sweepAt}:deferred:${keys}`, JSON.stringify(batch), stagedAt);
}

async function nextRegionBatch(db: D1Database, ledger: Ledger) {
  const { results } = await db
    .prepare(
      `SELECT payload ->> '$.region' AS region, min(name) AS name
       FROM listing_dispatch WHERE ${PENDING} GROUP BY region ORDER BY region`,
    )
    .all<{ region: string; name: string }>();
  const used = ({ region }: { region: string }) => ledger.regions[region] ?? 0;
  const [next] = results.sort((a, b) => used(a) - used(b));
  if (next === undefined) return null;
  return db
    .prepare(
      `SELECT name, payload, created_at AS stagedAt, (
         SELECT json_group_array(json(detail.value) ORDER BY detail.key)
         FROM json_each(batch.payload, '$.details') AS detail
         WHERE NOT EXISTS (
           SELECT 1 FROM listing_dispatch AS done
           WHERE done.name = 'psn-read:' || (detail.value ->> '$.key') AND done.sent_at > batch.created_at
         )
       ) AS unread
       FROM listing_dispatch AS batch WHERE name = ?1`,
    )
    .bind(next.name)
    .first<{ name: string; payload: string; stagedAt: number; unread: string }>();
}

export async function dispatchWithinCap(
  db: D1Database,
  now: number,
  cap: number,
  send: (messages: PriceDetailMessage[]) => Promise<void>,
): Promise<{ sent: number; waitedMs?: number; more: boolean }> {
  if (isBackingOff(await getStoreHealth(db, "psn"), now)) return { sent: 0, more: false };
  const day = utcDay(now);
  for (let tries = 0; tries < MAX_COVERED_BATCHES_PER_TICK; tries += 1) {
    const stored = await db
      .prepare("SELECT payload FROM listing_dispatch WHERE name = ?1")
      .bind(ledgerName(day))
      .first<string>("payload");
    const ledger: Ledger = stored === null ? { total: 0, regions: {} } : JSON.parse(stored);
    const room = cap - ledger.total;
    if (room <= 0) {
      console.log({ event: "psn_detail_cap_reached", day, cap, regions: ledger.regions });
      return { sent: 0, more: false };
    }
    const batch = await nextRegionBatch(db, ledger);
    if (batch === null) return { sent: 0, more: false };
    const { region, sweepAt } = JSON.parse(batch.payload) as DetailBatch;
    const unread = JSON.parse(batch.unread) as PlanEntry[];
    const details = unread.slice(0, room);
    const rest = unread.slice(room);
    const markSent = db
      .prepare("UPDATE listing_dispatch SET sent_at = ?2 WHERE name = ?1")
      .bind(batch.name, now);
    if (details.length === 0) {
      await markSent.run();
      continue;
    }
    const id = crypto.randomUUID();
    const [charged] = await db.batch([
      chargeStatement(db, { day, id, region, reads: details.length, cap, now }),
      db
        .prepare(
          `INSERT INTO listing_dispatch (name, payload, created_at)
           SELECT 'psn-read:' || value, json_object('day', ?3, 'prepaid', 1), ?4 FROM json_each(?5)
           WHERE ${CHARGED}
           ON CONFLICT (name) DO UPDATE SET created_at = max(created_at, excluded.created_at), payload = iif(
             payload ->> '$.day' = ?3,
             json_set(payload, '$.prepaid', payload ->> '$.prepaid' + 1),
             excluded.payload
           )`,
        )
        .bind(ledgerName(day), id, day, now, JSON.stringify(details.map(({ key }) => key))),
    ]);
    if (charged.meta.changes === 0) return { sent: 0, more: true };
    await send(
      details.map((entry) => ({
        kind: "price.detail",
        store: "psn",
        region,
        sweepAt,
        entry,
        stagedAt: batch.stagedAt,
      })),
    );
    await db.batch([
      markSent,
      ...(rest.length > 0
        ? [deferStatement(db, { region, sweepAt, details: rest }, batch.stagedAt)]
        : []),
    ]);
    return { sent: details.length, waitedMs: Math.max(0, now - batch.stagedAt), more: true };
  }
  return { sent: 0, more: true };
}

/**
 * Pays for one store read on the day it happens. A dispatched read is prepaid once, for the day it was sent. A repeat,
 * a retry or a read that crosses midnight pays again, or goes back to the pending reads when the day is full.
 */
export async function claimPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  now: number,
  cap: number,
): Promise<"read" | "covered" | "deferred"> {
  const { region, entry, stagedAt = null } = message;
  const day = utcDay(now);
  const id = crypto.randomUUID();
  const read = readName(entry.key);
  const covered = (name: string, at: string) =>
    `EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ${name} AND sent_at > ${at})`;
  const prepaid = (name: string, today: string) => `EXISTS (
    SELECT 1 FROM listing_dispatch
    WHERE name = ${name} AND payload ->> '$.day' = ${today} AND payload ->> '$.prepaid' > 0
  )`;
  const [, claimed, done] = await db.batch([
    chargeStatement(
      db,
      { day, id, region, reads: 1, cap, now },
      `NOT ${covered("?7", "?8")} AND NOT ${prepaid("?7", "?9")}`,
      [read, stagedAt, day],
    ),
    db
      .prepare(
        `INSERT INTO listing_dispatch (name, payload, created_at)
         SELECT ?3, '{}', ?6 WHERE NOT ${covered("?3", "?4")} AND (${CHARGED} OR ${prepaid("?3", "?5")})
         ON CONFLICT (name) DO UPDATE SET created_at = max(created_at, excluded.created_at), payload = iif(
           ${CHARGED}, payload, json_set(payload, '$.prepaid', payload ->> '$.prepaid' - 1)
         )`,
      )
      .bind(ledgerName(day), id, read, stagedAt, day, now),
    db.prepare(`SELECT ${covered("?1", "?2")} AS covered`).bind(read, stagedAt),
  ]);
  if (claimed.meta.changes > 0) return "read";
  if ((done.results[0] as { covered: number }).covered) return "covered";
  await deferPsnRead(db, message, now);
  return "deferred";
}

export async function deferPsnRead(
  db: D1Database,
  { region, sweepAt, entry, stagedAt }: PriceDetailMessage,
  now: number,
): Promise<void> {
  await deferStatement(db, { region, sweepAt, details: [entry] }, stagedAt ?? now).run();
}

export async function finishPsnRead(db: D1Database, key: string, startedAt: number): Promise<void> {
  await db
    .prepare(
      "UPDATE listing_dispatch SET sent_at = ?2 WHERE name = ?1 AND coalesce(sent_at, 0) < ?2",
    )
    .bind(readName(key), startedAt)
    .run();
}

/** A finished read is kept while any older batch waits, because it tells that batch what it can skip. */
export async function prunePsnReads(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `DELETE FROM listing_dispatch
       WHERE (name GLOB 'psn-budget:*' OR name GLOB 'psn-read:*')
         AND created_at < min(?1, coalesce((SELECT min(created_at) FROM listing_dispatch WHERE ${PENDING}), ?1))`,
    )
    .bind(now - 2 * DAY_MS)
    .run();
}
