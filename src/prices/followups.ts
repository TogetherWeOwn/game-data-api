import type { PlanEntry, SweepKind } from "./types";

/**
 * How late a home-line relay may arrive (src/ingest.ts). Chained paging issues each next ticket
 * only when its parent page is relayed, so an honest collector relays within minutes; a relay later
 * than this is refused rather than written with an arrival time that is newer than its read.
 */
export const PAGE_TICKET_MS = 30 * 60_000;

/** The job a fresh ticket is issued for when a lost home-line page is re-issued (`first`: a sweep start). */
export type FollowupJob = { region: string; sweep: SweepKind; sweepAt: number; entry: PlanEntry; first?: boolean };

const namePrefix = (store: string, region: string, sweep: SweepKind, sweepAt: number) => `${store}:${region}:${sweep}:${sweepAt}:`;

export const followupName = (store: string, job: FollowupJob) => namePrefix(store, job.region, job.sweep, job.sweepAt) + job.entry.key;

/**
 * Rows for sweep starts handed out by a `due`. A relay that consumes one and then dies before its
 * read commits leaves the row unsettled, so the start is re-issued like a lost follow-up. A new
 * sweep ends the older sweeps of its region and kind: their unsettled pages are not issued again.
 */
export function sweepStartStatements(db: D1Database, store: string, jobs: FollowupJob[], now: number): D1PreparedStatement[] {
  const sweeps = new Map(jobs.map((job) => [`${job.region}:${job.sweep}`, job]));
  const ended = [...sweeps.values()].map((job) =>
    db
      .prepare(
        `DELETE FROM ingest_followup WHERE store = ?1 AND settled_at IS NULL AND json_extract(job, '$.region') = ?2
           AND json_extract(job, '$.sweep') = ?3 AND json_extract(job, '$.sweepAt') < ?4`,
      )
      .bind(store, job.region, job.sweep, job.sweepAt),
  );
  const started = jobs.map((job) =>
    db
      .prepare(
        `INSERT INTO ingest_followup (name, store, job, expires_at, issues, created_at) VALUES (?1, ?2, ?3, ?4, 1, ?5)
         ON CONFLICT (name) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at), issues = issues + 1`,
      )
      .bind(followupName(store, job), store, JSON.stringify({ ...job, first: true }), now + PAGE_TICKET_MS, now),
  );
  return [...ended, ...started];
}

/**
 * Statements that run in the same D1 batch as (and before) a home-line listing read's dispatch
 * claim: the page's follow-ups (`next`) are written down for re-issue exactly when the claim takes
 * them (a page another parent planned too counts one more issue), and the page's own row is
 * settled because its read was used. A relay that dies after the batch has its follow-ups saved;
 * one that dies before it leaves the claim for the next read.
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
        `INSERT INTO ingest_followup (name, store, job, expires_at, issues, created_at)
         SELECT ?1 || json_extract(next.value, '$.key'), ?2,
                json_object('region', ?3, 'sweep', ?4, 'sweepAt', CAST(?5 AS INTEGER), 'entry', json(next.value)), ?6, 1, ?7
         FROM listing_dispatch AS dispatch, json_each(dispatch.payload, '$.next') AS next
         WHERE dispatch.name = ?8 AND dispatch.sent_at IS NULL
         ON CONFLICT (name) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at), issues = issues + 1`,
      )
      .bind(namePrefix(store, job.region, job.sweep, job.sweepAt), store, job.region, job.sweep, job.sweepAt, now + PAGE_TICKET_MS, now, dispatchName),
    db
      .prepare("UPDATE ingest_followup SET settled_at = ?2 WHERE name = ?1 AND settled_at IS NULL")
      .bind(followupName(store, { ...job, entry: parent }), now),
  ];
}
