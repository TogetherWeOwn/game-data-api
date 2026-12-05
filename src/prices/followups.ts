import type { PlanEntry, SweepKind } from "./types";

/**
 * How late a home-line relay may arrive (src/ingest.ts). Chained paging issues each next ticket
 * only when its parent page is relayed, so an honest collector relays within minutes; a relay later
 * than this is refused rather than written with an arrival time that is newer than its read.
 */
export const PAGE_TICKET_MS = 30 * 60_000;

/** The job a fresh ticket is issued for when a lost home-line page is re-issued (`first`: a sweep start). */
export type FollowupJob = { region: string; sweep: SweepKind; sweepAt: number; entry: PlanEntry; first?: boolean; candidates?: number };

const namePrefix = (store: string, region: string, sweep: SweepKind, sweepAt: number) => `${store}:${region}:${sweep}:${sweepAt}:`;

export const followupName = (store: string, job: FollowupJob) => namePrefix(store, job.region, job.sweep, job.sweepAt) + job.entry.key;

export function settleFollowup(db: D1Database, store: string, job: FollowupJob, now: number): D1PreparedStatement {
  return db.prepare("UPDATE ingest_followup SET settled_at = ?2 WHERE name = ?1 AND settled_at IS NULL")
    .bind(followupName(store, job), now);
}

/** A newer sweep of the same store, region and kind exists (bind ?2 store, ?3 region, ?4 sweep, ?5 sweepAt). */
const NEWER_SWEEP = "EXISTS (SELECT 1 FROM ingest_followup AS newer WHERE newer.store = ?2 AND newer.region = ?3 AND newer.sweep = ?4 AND newer.sweep_at > ?5)";

/** A direct sweep's first eligible page reserves one home-line batch for that region and sweep. */
export function stageHomeFollowup(db: D1Database, store: string, job: FollowupJob, now: number): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO ingest_followup (name, store, region, sweep, sweep_at, job, expires_at, issues)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 0 WHERE NOT ${NEWER_SWEEP}
     ON CONFLICT (name) DO NOTHING`,
  ).bind(followupName(store, job), store, job.region, job.sweep, job.sweepAt, JSON.stringify(job), now);
}

/**
 * Rows for sweep starts handed out by a `due`. A relay that consumes one and then dies before its
 * read commits leaves the row unsettled, so the start is re-issued like a lost follow-up. A new
 * sweep ends the older sweeps of its region and kind: their rows are deleted.
 */
export function sweepStartStatements(db: D1Database, store: string, jobs: FollowupJob[], now: number): D1PreparedStatement[] {
  const sweeps = new Map(jobs.map((job) => [`${job.region}:${job.sweep}`, job]));
  const ended = [...sweeps.values()].map((job) =>
    db
      .prepare("DELETE FROM ingest_followup WHERE store = ?1 AND region = ?2 AND sweep = ?3 AND sweep_at < ?4")
      .bind(store, job.region, job.sweep, job.sweepAt),
  );
  const started = jobs.map((job) =>
    db
      .prepare(
        `INSERT INTO ingest_followup (name, store, region, sweep, sweep_at, job, expires_at, issues) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)
         ON CONFLICT (name) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at), issues = issues + 1 WHERE settled_at IS NULL`,
      )
      .bind(followupName(store, job), store, job.region, job.sweep, job.sweepAt, JSON.stringify({ ...job, first: true }), now + PAGE_TICKET_MS),
  );
  return [...ended, ...started];
}

/**
 * Statements that run in the same D1 batch as (and before) a home-line listing read's dispatch
 * claim: the page's follow-ups (`next`) are written down for re-issue exactly when the claim takes
 * them (a page another parent planned too counts one more issue), unless a newer sweep of its kind
 * has started; and the page's own row is settled because its read was used. A relay that dies
 * after the batch has its follow-ups saved; one that dies before it leaves the claim for the next
 * read.
 */
export function followupClaimStatements(
  db: D1Database,
  store: string,
  job: Omit<FollowupJob, "entry">,
  dispatchName: string,
  parent: PlanEntry,
  now: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO ingest_followup (name, store, region, sweep, sweep_at, job, expires_at, issues)
         SELECT ?1 || json_extract(next.value, '$.key'), ?2, ?3, ?4, ?5,
                json_object('region', ?3, 'sweep', ?4, 'sweepAt', CAST(?5 AS INTEGER), 'entry', json(next.value)), ?6, 1
         FROM listing_dispatch AS dispatch, json_each(dispatch.payload, '$.next') AS next
         WHERE dispatch.name = ?7 AND dispatch.sent_at IS NULL AND NOT ${NEWER_SWEEP}
         ON CONFLICT (name) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at), issues = issues + 1 WHERE settled_at IS NULL`,
      )
      .bind(namePrefix(store, job.region, job.sweep, job.sweepAt), store, job.region, job.sweep, job.sweepAt, now + PAGE_TICKET_MS, dispatchName),
    settleFollowup(db, store, { ...job, entry: parent }, now),
  ];
}
