import type { WorkerEnv } from "../../env";
import { DAY_MS, utcDay } from "../../prices/engine";
import { getStoreHealth, isBackingOff } from "../../prices/health";
import type { PlanEntry, PriceDetailMessage } from "../../prices/types";

const MAX_COVERED_BATCHES_PER_TICK = 25;
const IN_FLIGHT_LEASE_MS = 60_000;
const PENDING = "name GLOB 'psn-detail:*' AND sent_at IS NULL";
const CHARGED =
  "EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?1 AND payload ->> '$.last' = ?2)";

const ledgerName = (day: string) => `psn-budget:${day}`;
const readName = (key: string) => `psn-read:${key}`;

export type PsnReadClaim =
  | {
      status: "read";
      claimId: string;
      validAt: (at: number) => boolean;
      refund: (deferAt?: number) => Promise<void>;
    }
  | { status: "covered" | "deferred" };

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

/** The ledger also shows that a cap was active, so what it left waiting is still held after its removal. */
function openLedger(db: D1Database, now: number) {
  return db
    .prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at)
       VALUES (?1, json_object('total', 0, 'regions', json_object()), ?2) ON CONFLICT (name) DO NOTHING`,
    )
    .bind(ledgerName(utcDay(now)), now);
}

export async function hasPsnLedger(db: D1Database): Promise<boolean> {
  const ledger = await db
    .prepare("SELECT 1 FROM listing_dispatch WHERE name GLOB 'psn-budget:*' LIMIT 1")
    .first();
  return ledger !== null;
}

/** Deferring a batch again changes its payload, so a send still under way cannot mark it as sent. */
function deferStatement(db: D1Database, batch: DetailBatch, stagedAt: number) {
  const keys = batch.details.map(({ key }) => key).join(",");
  return db
    .prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (name) DO UPDATE SET created_at = max(created_at, excluded.created_at), sent_at = NULL,
         payload = json_set(excluded.payload, '$.deferrals', coalesce(payload ->> '$.deferrals', 0) + 1)`,
    )
    .bind(`psn-detail:${batch.sweepAt}:deferred:${keys}`, JSON.stringify(batch), stagedAt);
}

async function nextRegionBatch(db: D1Database, ledger: Ledger, now: number) {
  const { results } = await db
    .prepare(
      `SELECT payload ->> '$.region' AS region, min(name) AS name
       FROM listing_dispatch WHERE ${PENDING} GROUP BY region ORDER BY region`,
    )
    .all<{ region: string; name: string }>();
  if (results.length === 0) return null;
  const offset = Math.floor(now / DAY_MS) % results.length;
  const rotated = [...results.slice(offset), ...results.slice(0, offset)];
  const used = ({ region }: { region: string }) => ledger.regions[region] ?? 0;
  const [next] = rotated.sort((a, b) => used(a) - used(b));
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

/** Without a cap this sends what an earlier cap left waiting. */
export async function dispatchWithinCap(
  db: D1Database,
  now: number,
  cap: number | null,
  send: (messages: PriceDetailMessage[]) => Promise<void>,
): Promise<{ sent: number; waitedMs?: number; more: boolean }> {
  if (cap !== null) await openLedger(db, now).run();
  if (isBackingOff(await getStoreHealth(db, "psn"), now)) return { sent: 0, more: false };
  const day = utcDay(now);
  for (let tries = 0; tries < MAX_COVERED_BATCHES_PER_TICK; tries += 1) {
    const stored = await db
      .prepare("SELECT payload FROM listing_dispatch WHERE name = ?1")
      .bind(ledgerName(day))
      .first<string>("payload");
    const ledger: Ledger = stored === null ? { total: 0, regions: {} } : JSON.parse(stored);
    const room = cap === null ? Infinity : cap - ledger.total;
    if (room <= 0) {
      console.log({ event: "psn_detail_cap_reached", day, cap, regions: ledger.regions });
      return { sent: 0, more: false };
    }
    const batch = await nextRegionBatch(db, ledger, now);
    if (batch === null) return { sent: 0, more: false };
    const { region, sweepAt } = JSON.parse(batch.payload) as DetailBatch;
    const unread = JSON.parse(batch.unread) as PlanEntry[];
    const details = unread.slice(0, room);
    const rest = unread.slice(room);
    const markSent = db
      .prepare("UPDATE listing_dispatch SET sent_at = ?2 WHERE name = ?1 AND payload = ?3")
      .bind(batch.name, now, batch.payload);
    if (details.length === 0) {
      await markSent.run();
      continue;
    }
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

function releaseStatement(db: D1Database, key: string, claimId: string) {
  return db
    .prepare(
      `UPDATE listing_dispatch SET payload = '{}'
       WHERE name = ?1 AND payload ->> '$.claimId' = ?2`,
    )
    .bind(readName(key), claimId);
}

async function releaseAndRefund(
  db: D1Database,
  day: string,
  message: PriceDetailMessage,
  claimId: string,
  deferAt?: number,
): Promise<void> {
  const { region, entry } = message;
  await db.batch([
    db
      .prepare(
        `UPDATE listing_dispatch SET payload = json_set(
           payload,
           '$.total', max(0, payload ->> '$.total' - 1),
           '$.regions.' || ?2, max(0, coalesce(payload ->> ('$.regions.' || ?2), 0) - 1)
         ) WHERE name = ?1 AND EXISTS (
           SELECT 1 FROM listing_dispatch WHERE name = ?3 AND payload ->> '$.claimId' = ?4
         )`,
      )
      .bind(ledgerName(day), region, readName(entry.key), claimId),
    releaseStatement(db, entry.key, claimId),
    ...(deferAt === undefined ? [] : deferStatements(db, message, deferAt)),
  ]);
}

/** Messages queued before any cap carry no `stagedAt`. Every recorded read is newer than those, so their sweep will do. */
const askedAt = ({ stagedAt, sweepAt }: PriceDetailMessage) => stagedAt ?? sweepAt;

/**
 * Reserves one store read. Recheck the day and lease at fetch time and refund unused reservations.
 */
export async function claimPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  now: () => number,
  cap: number,
): Promise<PsnReadClaim> {
  const { region, entry } = message;
  const stagedAt = askedAt(message);
  const startedAt = now();
  const day = utcDay(startedAt);
  const claimId = crypto.randomUUID();
  const read = readName(entry.key);
  const covered = (name: string, at: string) =>
    `EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ${name} AND sent_at > ${at})`;
  const inFlight = (name: string, at: string) =>
    `EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ${name} AND coalesce(payload ->> '$.claimUntil', 0) > ${at})`;
  const claimUntil = startedAt + IN_FLIGHT_LEASE_MS;
  const validAt = (at: number) => at < claimUntil && utcDay(at) === day;
  const refund = (deferAt?: number) => releaseAndRefund(db, day, message, claimId, deferAt);
  const statements = [
    chargeStatement(
      db,
      { day, id: claimId, region, reads: 1, cap, now: startedAt },
      `NOT ${covered("?7", "?8")} AND NOT ${inFlight("?7", "?6")}`,
      [read, stagedAt],
    ),
    db
      .prepare(
        `INSERT INTO listing_dispatch (name, payload, created_at)
         SELECT ?3, json_object('claimUntil', ?5, 'claimId', ?2), ?4 WHERE ${CHARGED}
         ON CONFLICT (name) DO UPDATE SET created_at = max(created_at, excluded.created_at), payload = excluded.payload`,
      )
      .bind(ledgerName(day), claimId, read, startedAt, claimUntil),
    db.prepare(`SELECT ${covered("?1", "?2")} AS covered`).bind(read, stagedAt),
  ];
  try {
    const [, claimed, done] = await db.batch(statements);
    if (claimed.meta.changes > 0) {
      const afterClaim = now();
      if (validAt(afterClaim)) return { status: "read", claimId, validAt, refund };
      await refund(afterClaim);
      return { status: "deferred" };
    }
    if ((done.results[0] as { covered: number }).covered) return { status: "covered" };
  } catch (error) {
    // The batch may have committed even if the caller never received its result.
    await refund();
    throw error;
  }
  await deferPsnRead(db, message, now());
  return { status: "deferred" };
}

function deferStatements(db: D1Database, message: PriceDetailMessage, now: number) {
  const { region, sweepAt, entry } = message;
  return [
    openLedger(db, now),
    deferStatement(db, { region, sweepAt, details: [entry] }, askedAt(message)),
  ];
}

export async function deferPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  now: number,
): Promise<void> {
  await db.batch(deferStatements(db, message, now));
}

export async function finishPsnRead(
  db: D1Database,
  key: string,
  startedAt: number,
  claimId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE listing_dispatch
       SET sent_at = max(coalesce(sent_at, 0), ?2),
           payload = iif(payload ->> '$.claimId' = ?3, '{}', payload)
       WHERE name = ?1`,
    )
    .bind(readName(key), startedAt, claimId)
    .run();
}

export async function releasePsnRead(db: D1Database, key: string, claimId: string): Promise<void> {
  await releaseStatement(db, key, claimId).run();
}

/**
 * A finished read is kept while any older batch waits, because it tells that batch what it can skip.
 * A ledger is kept while any batch from its day or before waits.
 */
export async function prunePsnReads(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `DELETE FROM listing_dispatch
       WHERE (name GLOB 'psn-budget:*' OR name GLOB 'psn-read:*')
         AND created_at < min(?1, coalesce((SELECT min(created_at) - ?2 FROM listing_dispatch WHERE ${PENDING}), ?1))`,
    )
    .bind(now - 2 * DAY_MS, DAY_MS)
    .run();
}
