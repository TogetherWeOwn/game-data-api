import type { WorkerEnv } from "../../env";
import { DAY_MS, utcDay } from "../../prices/engine";
import { getStoreHealth, isBackingOff } from "../../prices/health";
import type { PlanEntry, PriceDetailMessage } from "../../prices/types";

const MAX_COVERED_BATCHES_PER_TICK = 25;
const MAX_PENDING_REFUNDS = 256;
const RECOVERIES_PER_TICK = 16;
const IN_FLIGHT_LEASE_MS = 60_000;
const READ_RETENTION_MS = 2 * DAY_MS;
const PENDING = "name GLOB 'psn-detail:*' AND sent_at IS NULL";
const RECOVER_AT = "payload ->> '$.recoverAt'";
const RECOVERABLE = `${RECOVER_AT} IS NOT NULL AND
  (name GLOB 'psn-unissued:*' OR (name GLOB 'psn-read:*' AND payload ->> '$.pendingStart' = 1))`;
export const PSN_RECOVERY_QUERY = `SELECT name, payload FROM listing_dispatch
  WHERE ${RECOVERABLE} AND ${RECOVER_AT} <= ?1 ORDER BY ${RECOVER_AT} LIMIT ?2`;

// Use the confirmation time itself so a newer failed check does not cover waiting work.
const CONFIRMED_DETAIL = (region: string, key: string, asked: string) => `EXISTS (
  SELECT 1 FROM price_check AS checks, json_each(checks.confirmed) AS confirmation
  WHERE checks.store = 'psn' AND checks.region = ${region} AND checks.check_key = ${key}
    AND confirmation.value > ${asked}
)`;

const UNREAD_DETAIL = `NOT EXISTS (
  SELECT 1 FROM listing_dispatch AS done
  WHERE done.name = 'psn-read:' || (detail.value ->> '$.key') AND done.sent_at > batch.created_at
)
AND NOT ${CONFIRMED_DETAIL(
  "batch.payload ->> '$.region'",
  "detail.value ->> '$.key'",
  "batch.created_at",
)}`;

const ledgerName = (day: string) => `psn-budget:${day}`;
const readName = (key: string) => `psn-read:${key}`;
// Legacy messages lack stagedAt, so use their sweep time to identify the request.
const askedAt = ({ stagedAt, sweepAt }: PriceDetailMessage) => stagedAt ?? sweepAt;
const unissuedPrefix = (message: PriceDetailMessage) =>
  `psn-unissued:${askedAt(message)}:${encodeURIComponent(message.entry.key)}`;
const UNSTARTED_READ = `EXISTS (
  SELECT 1 FROM listing_dispatch WHERE name = ? AND payload ->> '$.claimId' = ?
    AND payload ->> '$.pendingStart' = 1
)`;
const pendingPsnRefunds = new WeakMap<
  D1Database,
  Map<string, { message: PriceDetailMessage; claim: ChargedRead }>
>();

interface ChargedRead {
  status: "read";
  claimId: string;
  startedAt: number;
  claimUntil: number;
}

export type PsnReadClaim = ChargedRead | { status: "covered" | "deferred" };

/** Thrown when an unsent charged read could not be refunded in D1 and must be retried durably. */
export class PsnRefundPendingError extends Error {
  constructor(
    readonly claim: ChargedRead,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function canStartPsnRead(claim: ChargedRead, now: number): boolean {
  return now < claim.claimUntil && utcDay(now) === utcDay(claim.startedAt);
}

interface Ledger {
  total: number;
  regions: Record<string, number>;
}

interface DetailBatch {
  region: string;
  sweepAt: number;
  details: PlanEntry[];
}

export async function isPsnDetailConfirmed(
  db: D1Database,
  message: PriceDetailMessage,
): Promise<boolean> {
  const confirmed = await db
    .prepare(`SELECT ${CONFIRMED_DETAIL("?1", "?2", "?3")} AS confirmed`)
    .bind(message.region, message.entry.key, askedAt(message))
    .first<number>("confirmed");
  return confirmed === 1;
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
function deferStatement(
  db: D1Database,
  batch: DetailBatch,
  stagedAt: number,
  receipt?: { claim: ChargedRead; unstarted: boolean; mayBePruned: boolean },
) {
  const keys = batch.details.map(({ key }) => key).join(",");
  const eligible = receipt?.unstarted
    ? UNSTARTED_READ
    : `EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?4 AND payload ->> ?5 IS NOT NULL)
       OR EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?6 AND payload ->> '$.claimId' = ?7)`;
  // An accepted refund can be the last proof that the detail still needs a read.
  const prunedLedgerFallback = receipt?.mayBePruned
    ? `OR (NOT EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?4)
           AND NOT EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?6 AND sent_at > ?3))`
    : "";
  const read = readName(keys);
  const args = receipt
    ? [
        ...(receipt.unstarted
          ? []
          : [ledgerName(utcDay(receipt.claim.startedAt)), `$.charges.${receipt.claim.claimId}`]),
        read,
        receipt.claim.claimId,
      ]
    : [];
  return db
    .prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at) SELECT ?1, ?2, ?3
       WHERE (${receipt ? eligible + prunedLedgerFallback : "true"})
         ${
           batch.details.length === 1
             ? `AND NOT ${CONFIRMED_DETAIL("?2 ->> '$.region'", "?2 ->> '$.details[0].key'", "?3")}`
             : ""
         }
       ON CONFLICT (name) DO UPDATE SET created_at = max(created_at, excluded.created_at), sent_at = NULL,
         payload = json_set(excluded.payload, '$.deferrals', coalesce(payload ->> '$.deferrals', 0) + 1)
       ${prunedLedgerFallback ? `WHERE (${eligible}) OR excluded.created_at > listing_dispatch.created_at` : ""}`,
    )
    .bind(`psn-detail:${batch.sweepAt}:deferred:${keys}`, JSON.stringify(batch), stagedAt, ...args);
}

async function nextRegionBatch(db: D1Database, ledger: Ledger, now: number, capped: boolean) {
  const { results } = await db
    .prepare(
      `SELECT payload ->> '$.region' AS region, min(name) AS name,
         CASE WHEN ?1 THEN coalesce(payload ->> '$.details[0].psnSale', 0) ELSE 0 END AS sale
       FROM listing_dispatch WHERE ${PENDING} GROUP BY region, sale ORDER BY sale DESC, region`,
    )
    .bind(Number(capped))
    .all<{ region: string; name: string; sale: number }>();
  if (results.length === 0) return null;
  const eligible = capped ? results.filter((row) => row.sale === results[0].sale) : results;
  const offset = Math.floor(now / DAY_MS) % eligible.length;
  const rotated = [...eligible.slice(offset), ...eligible.slice(0, offset)];
  const used = ({ region }: { region: string }) => ledger.regions[region] ?? 0;
  const [next] = rotated.sort((a, b) => used(a) - used(b));
  return db
    .prepare(
      `SELECT name, payload, created_at AS stagedAt, (
         SELECT json_group_array(json(detail.value) ORDER BY detail.key)
         FROM json_each(batch.payload, '$.details') AS detail
         WHERE ${UNREAD_DETAIL}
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
  send: (messages: PriceDetailMessage[]) => Promise<number>,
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
    const batch = await nextRegionBatch(db, ledger, now, cap !== null);
    if (batch === null) return { sent: 0, more: false };
    const { region, sweepAt } = JSON.parse(batch.payload) as DetailBatch;
    const unread = JSON.parse(batch.unread) as PlanEntry[];
    const details = unread.slice(0, room);

    const markSent = db
      .prepare("UPDATE listing_dispatch SET sent_at = ?2 WHERE name = ?1 AND payload = ?3")
      .bind(batch.name, now, batch.payload);
    if (details.length === 0) {
      await markSent.run();
      continue;
    }
    const sent = await send(
      details.map((entry) => ({
        kind: "price.detail",
        store: "psn",
        region,
        sweepAt,
        entry,
        stagedAt: batch.stagedAt,
      })),
    );
    const rest = unread.slice(sent);
    await db.batch([
      markSent,
      ...(rest.length > 0
        ? [deferStatement(db, { region, sweepAt, details: rest }, batch.stagedAt)]
        : []),
    ]);
    return { sent, waitedMs: Math.max(0, now - batch.stagedAt), more: true };
  }
  return { sent: 0, more: true };
}

function releaseStatement(db: D1Database, key: string, claimId: string, unstarted = false) {
  return db
    .prepare(
      `UPDATE listing_dispatch SET payload = '{}'
       WHERE name = ?1 AND payload ->> '$.claimId' = ?2
       ${unstarted ? "AND payload ->> '$.pendingStart' = 1" : ""}`,
    )
    .bind(readName(key), claimId);
}

// Keep a receipt in the same write as the increment. A lost response can then be
// refunded exactly once, even if a newer lease has replaced the product claim.
function settleCharge(
  db: D1Database,
  startedAt: number,
  claimId: string,
  refund = false,
  unstartedKey?: string,
) {
  const payload = refund
    ? `json_set(payload,
         '$.total', payload ->> '$.total' - 1,
         '$.regions.' || (payload ->> ?2), (payload ->> ('$.regions.' || (payload ->> ?2))) - 1)`
    : "payload";
  return db
    .prepare(
      `UPDATE listing_dispatch SET payload = json_remove(${payload}, ?2)
     WHERE name = ?1 AND payload ->> ?2 IS NOT NULL ${unstartedKey ? `AND ${UNSTARTED_READ}` : ""}`,
    )
    .bind(
      ledgerName(utcDay(startedAt)),
      `$.charges.${claimId}`,
      ...(unstartedKey ? [readName(unstartedKey), claimId] : []),
    );
}

export async function deferChargedPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  claim: ChargedRead,
  now: number,
  unstarted = false,
  proof?: string,
): Promise<void> {
  const { entry, region, sweepAt } = message;
  // The ledger may have been opened as early as midnight on the charge's original day.
  const mayBePruned =
    message.refund !== undefined &&
    !unstarted &&
    Date.parse(utcDay(claim.startedAt)) < now - READ_RETENTION_MS;
  const statements = [
    deferStatement(db, { region, sweepAt, details: [entry] }, askedAt(message), {
      claim,
      unstarted,
      mayBePruned,
    }),
    settleCharge(db, claim.startedAt, claim.claimId, true, unstarted ? entry.key : undefined),
    releaseStatement(db, entry.key, claim.claimId, unstarted),
    openLedger(db, now),
    ...(proof ? [db.prepare("DELETE FROM listing_dispatch WHERE name = ?").bind(proof)] : []),
  ];
  // The receipt makes the debit reversal safe to retry even if D1 committed the first batch.
  await db.batch(statements).catch(() => db.batch(statements));
}

/** Only the delivery that failed authorization before calling the store can record this proof. */
export async function recordUnissuedPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  claim: ChargedRead,
  now: number,
): Promise<void> {
  const write = db
    .prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (name) DO NOTHING`,
    )
    .bind(
      `${unissuedPrefix(message)}:${claim.claimId}`,
      JSON.stringify({ ...claim, message, recoverAt: claim.startedAt }),
      now,
    );
  await write.run().catch(() => write.run());
}

/** Settle durable proofs and abandoned, never-authorized reservations before pruning. */
export async function recoverOutstandingPsnReads(db: D1Database, now: number): Promise<boolean> {
  const { results } = await db
    .prepare(PSN_RECOVERY_QUERY)
    .bind(now, RECOVERIES_PER_TICK)
    .all<{ name: string; payload: string }>();
  let settled = 0;
  for (const { name, payload } of results) {
    const { message, claimId, startedAt, claimUntil } = JSON.parse(payload) as ChargedRead & {
      message: PriceDetailMessage;
    };
    const unstarted = name.startsWith("psn-read:");
    try {
      await deferChargedPsnRead(
        db,
        message,
        { status: "read", claimId, startedAt, claimUntil },
        now,
        unstarted,
        unstarted ? undefined : name,
      );
      settled += 1;
    } catch (error) {
      console.error({
        event: "psn_read_recovery_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return settled > 0 && results.length === RECOVERIES_PER_TICK;
}

/** Reclaim an expired unstarted lease or a charge with explicit proof that no read was issued. */
export async function recoverPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  now: number,
): Promise<boolean> {
  const prefix = unissuedPrefix(message);
  // The range covers this request's claim IDs using the listing_dispatch primary key.
  const recovery = await db
    .prepare(
      `SELECT name AS proof, payload FROM listing_dispatch WHERE name >= ?4 AND name < ?5
       UNION ALL
       SELECT NULL AS proof, json_object(
         'status', 'read', 'claimId', payload ->> '$.claimId',
         'startedAt', unixepoch(payload ->> '$.reservationDay') * 1000,
         'claimUntil', payload ->> '$.claimUntil'
       ) AS payload
       FROM listing_dispatch WHERE name = ?1 AND payload ->> '$.pendingStart' = 1
         AND payload ->> '$.claimUntil' <= ?2 AND payload ->> '$.askedAt' = ?3
       LIMIT 1`,
    )
    .bind(readName(message.entry.key), now, askedAt(message), `${prefix}:`, `${prefix};`)
    .first<{ proof: string | null; payload: string }>();
  if (!recovery) return false;
  await deferChargedPsnRead(
    db,
    message,
    JSON.parse(recovery.payload) as ChargedRead,
    now,
    recovery.proof === null,
    recovery.proof ?? undefined,
  );
  return true;
}

/** Persist the point after which the charge must survive an interrupted delivery. */
export async function startPsnRead(
  db: D1Database,
  key: string,
  claim: ChargedRead,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE listing_dispatch SET payload = json_remove(payload, '$.pendingStart', '$.recoverAt', '$.message')
       WHERE name = ?1 AND payload ->> '$.claimId' = ?2 AND payload ->> '$.pendingStart' = 1`,
    )
    .bind(readName(key), claim.claimId)
    .run();
  return result.meta.changes > 0;
}

/**
 * Fallback for simultaneous D1 + queue outages where neither store accepted the refund.
 * Retry locally on the next delivery or dispatch tick. Recovery in a fresh isolate
 * relies on an unstarted lease or durable evidence that the read was unissued.
 */
export function rememberPendingPsnRefund(
  db: D1Database,
  message: PriceDetailMessage,
  claim: ChargedRead,
): void {
  let pending = pendingPsnRefunds.get(db);
  if (!pending) {
    pending = new Map();
    pendingPsnRefunds.set(db, pending);
  }
  pending.set(claim.claimId, { message, claim });
  while (pending.size > MAX_PENDING_REFUNDS) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
}

export async function drainPendingPsnRefunds(db: D1Database, now: number): Promise<void> {
  const pending = pendingPsnRefunds.get(db);
  if (!pending || pending.size === 0) return;
  for (const [claimId, item] of [...pending]) {
    try {
      await deferChargedPsnRead(db, item.message, item.claim, now);
      pending.delete(claimId);
    } catch {
      // Keep for a later delivery or dispatch tick once D1 recovers.
    }
  }
  if (pending.size === 0) pendingPsnRefunds.delete(db);
}

export function clearPendingPsnRefunds(db: D1Database): void {
  pendingPsnRefunds.delete(db);
}

/**
 * Take the product lease before charging so an abandoned reservation only holds the lease.
 * Once the charge may have authorized a read, it counts even if the read fails or its lease expires.
 */
export async function claimPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  now: () => number,
  cap: number,
): Promise<PsnReadClaim> {
  const { region, entry } = message;
  const stagedAt = askedAt(message);
  const reservedAt = now();
  const day = utcDay(reservedAt);
  const claimUntil = reservedAt + IN_FLIGHT_LEASE_MS;
  const claimId = crypto.randomUUID();
  const read = readName(entry.key);
  // A routine message can arrive after a newer sale has been staged.
  const priorityGuard = entry.psnSale
    ? ""
    : `AND NOT EXISTS (
    SELECT 1 FROM listing_dispatch AS batch
    WHERE batch.name GLOB 'psn-detail:*'
      AND (batch.sent_at IS NULL OR batch.sent_at > ?4 - ${IN_FLIGHT_LEASE_MS})
      AND batch.payload ->> '$.details[0].psnSale' = 1
      AND EXISTS (SELECT 1 FROM json_each(batch.payload, '$.details') AS detail WHERE ${UNREAD_DETAIL})
  )`;
  const [reservation, done] = await db.batch<{ covered: number }>([
    db
      .prepare(
        `INSERT INTO listing_dispatch (name, payload, created_at)
         SELECT ?1, json_object(
           'claimId', ?2, 'claimUntil', ?3, 'reservationDay', ?6, 'pendingStart', 1, 'askedAt', ?5,
           'startedAt', ?4, 'recoverAt', ?3, 'message', json(?7)
         ), ?4 WHERE NOT ${CONFIRMED_DETAIL("?8", "?7 ->> '$.entry.key'", "?5")} ${priorityGuard}
         ON CONFLICT (name) DO UPDATE SET created_at = max(created_at, excluded.created_at), payload = excluded.payload
         WHERE (sent_at IS NULL OR sent_at <= ?5) AND coalesce(payload ->> '$.claimUntil', 0) <= ?4
           AND NOT (payload ->> '$.pendingStart' IS 1 AND EXISTS (
             SELECT 1 FROM listing_dispatch AS ledger
             WHERE ledger.name = 'psn-budget:' || (listing_dispatch.payload ->> '$.reservationDay')
               AND ledger.payload ->> ('$.charges.' || (listing_dispatch.payload ->> '$.claimId')) IS NOT NULL
           ))`,
      )
      .bind(read, claimId, claimUntil, reservedAt, stagedAt, day, JSON.stringify(message), region),
    db
      .prepare(
        `SELECT (EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?1 AND sent_at > ?2)
           OR ${CONFIRMED_DETAIL("?3", "?4", "?2")}) AS covered`,
      )
      .bind(read, stagedAt, region, entry.key),
  ]);
  if (done.results[0].covered) return { status: "covered" };

  if (reservation.meta.changes > 0) {
    const canStart = (at: number) => at < claimUntil && utcDay(at) === day;
    const chargedAt = now();
    if (canStart(chargedAt)) {
      const charge = await db
        .prepare(
          `INSERT INTO listing_dispatch (name, payload, created_at)
           SELECT ?1, json_object('total', 1, 'regions', json_object(?2, 1), 'charges', json_object(?6, ?2)), ?3
           WHERE ?4 > 0 AND EXISTS (
             SELECT 1 FROM listing_dispatch WHERE name = ?5 AND payload ->> '$.claimId' = ?6
               AND (sent_at IS NULL OR sent_at <= ?7)
           )
           ON CONFLICT (name) DO UPDATE SET payload = json_set(
             payload,
             '$.charges.' || ?6, ?2,
             '$.total', payload ->> '$.total' + 1,
             '$.regions.' || ?2, coalesce(payload ->> ('$.regions.' || ?2), 0) + 1
           )
           WHERE payload ->> '$.total' < ?4 AND payload ->> ('$.charges.' || ?6) IS NULL`,
        )
        .bind(ledgerName(day), region, chargedAt, cap, read, claimId, stagedAt)
        .run()
        .catch(async (error: unknown) => {
          const claim: ChargedRead = { status: "read", claimId, startedAt: chargedAt, claimUntil };
          try {
            await db.batch([
              settleCharge(db, chargedAt, claimId, true),
              releaseStatement(db, entry.key, claimId),
            ]);
          } catch (refundError) {
            throw new PsnRefundPendingError(claim, refundError);
          }
          throw error;
        });
      if (charge.meta.changes > 0) {
        const startedAt = now();
        const claim: ChargedRead = { status: "read", claimId, startedAt: chargedAt, claimUntil };
        if (canStartPsnRead(claim, startedAt)) return { ...claim, startedAt };
        try {
          await deferChargedPsnRead(db, message, claim, startedAt);
        } catch (refundError) {
          throw new PsnRefundPendingError(claim, refundError);
        }
        return { status: "deferred" };
      }
    }
    await releaseStatement(db, entry.key, claimId).run();
  }
  await deferPsnRead(db, message, now());
  return { status: "deferred" };
}

export async function deferPsnRead(
  db: D1Database,
  message: PriceDetailMessage,
  now: number,
): Promise<void> {
  const { region, sweepAt, entry } = message;
  await db.batch([
    openLedger(db, now),
    deferStatement(db, { region, sweepAt, details: [entry] }, askedAt(message)),
  ]);
}

export async function finishPsnRead(
  db: D1Database,
  key: string,
  startedAt: number,
  claimId: string,
): Promise<void> {
  await db.batch([
    settleCharge(db, startedAt, claimId),
    db
      .prepare(
        `UPDATE listing_dispatch
       SET sent_at = max(coalesce(sent_at, 0), ?2),
           payload = iif(payload ->> '$.claimId' = ?3, '{}', payload)
       WHERE name = ?1`,
      )
      .bind(readName(key), startedAt, claimId),
  ]);
}

export async function releasePsnRead(
  db: D1Database,
  key: string,
  claim: ChargedRead,
): Promise<void> {
  await db.batch([
    settleCharge(db, claim.startedAt, claim.claimId),
    releaseStatement(db, key, claim.claimId),
  ]);
}

/**
 * A finished read is kept while any older batch waits, because it tells that batch what it can skip.
 * Keep the original day ledger while any batch from its day or before waits, or
 * an unsettled proof or expired reservation can still refund it.
 */
export async function prunePsnReads(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `DELETE FROM listing_dispatch
       WHERE (name GLOB 'psn-budget:*' OR name GLOB 'psn-read:*' OR name GLOB 'psn-unissued:*')
         AND created_at < min(
           ?1,
           coalesce((SELECT min(created_at) - ?2 FROM listing_dispatch WHERE ${PENDING}), ?1),
           coalesce((SELECT ${RECOVER_AT} - ?3 FROM listing_dispatch
                     WHERE ${RECOVERABLE} ORDER BY ${RECOVER_AT} LIMIT 1), ?1)
         )`,
    )
    .bind(now - READ_RETENTION_MS, DAY_MS, DAY_MS + IN_FLIGHT_LEASE_MS)
    .run();
}
