import type { PlanEntry, SweepKind } from "./types";

export const PAGE_TICKET_MS = 30 * 60_000;

// A failed GMG reply's lease owner ends with the dispatch it still owns.
export const GMG_REPLY_DISPATCH_OWNER = "*|listing:gmg:*";

export type FollowupJob = {
  region: string;
  sweep: SweepKind;
  sweepAt: number;
  entry: PlanEntry;
  first?: boolean;
  candidates?: number;
};

export type SweepScope = Pick<FollowupJob, "region" | "sweep" | "sweepAt">;

const namePrefix = (store: string, region: string, sweep: SweepKind, sweepAt: number) =>
  `${store}:${region}:${sweep}:${sweepAt}:`;

export const followupName = (store: string, job: FollowupJob) =>
  namePrefix(store, job.region, job.sweep, job.sweepAt) + job.entry.key;

const NEWER_SWEEP =
  "EXISTS (SELECT 1 FROM ingest_followup AS newer WHERE newer.store = ?2 AND newer.region = ?3 AND newer.sweep = ?4 AND newer.sweep_at > ?5)";

export function settleFollowup(
  db: D1Database,
  store: string,
  job: FollowupJob,
  now: number,
): D1PreparedStatement {
  return db
    .prepare("UPDATE ingest_followup SET settled_at = ?2 WHERE name = ?1 AND settled_at IS NULL")
    .bind(followupName(store, job), now);
}

export async function unsettledPages(
  db: D1Database,
  store: string,
  sweep: SweepScope,
  pages: readonly PlanEntry[],
): Promise<PlanEntry[]> {
  if (pages.length === 0) return [];
  const names = pages.map((entry) => followupName(store, { ...sweep, entry }));
  const { results } = await db
    .prepare(
      `SELECT name, 0 AS superseded FROM ingest_followup
       WHERE name IN (SELECT value FROM json_each(?1)) AND settled_at IS NOT NULL
       UNION ALL
       SELECT '', 1 WHERE ${NEWER_SWEEP}`,
    )
    .bind(JSON.stringify(names), store, sweep.region, sweep.sweep, sweep.sweepAt)
    .all<{ name: string; superseded: number }>();
  if (results.some((row) => row.superseded === 1)) return [];
  const settled = new Set(results.map((row) => row.name));
  return pages.filter((_, index) => !settled.has(names[index]));
}

export function stageHomeFollowup(
  db: D1Database,
  store: string,
  job: FollowupJob,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO ingest_followup (name, store, region, sweep, sweep_at, job, expires_at, issues)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 0 WHERE NOT ${NEWER_SWEEP}
     ON CONFLICT (name) DO NOTHING`,
    )
    .bind(
      followupName(store, job),
      store,
      job.region,
      job.sweep,
      job.sweepAt,
      JSON.stringify(job),
      now,
    );
}

export function sweepStartStatements(
  db: D1Database,
  store: string,
  jobs: FollowupJob[],
  now: number,
): D1PreparedStatement[] {
  const sweeps = new Map(jobs.map((job) => [`${job.region}:${job.sweep}`, job]));
  const ended = [...sweeps.values()].map((job) =>
    db
      .prepare(
        "DELETE FROM ingest_followup WHERE store = ?1 AND region = ?2 AND sweep = ?3 AND sweep_at < ?4",
      )
      .bind(store, job.region, job.sweep, job.sweepAt),
  );
  const started = jobs.map((job) =>
    db
      .prepare(
        `INSERT INTO ingest_followup (name, store, region, sweep, sweep_at, job, expires_at, issues) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)
         ON CONFLICT (name) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at), issues = issues + 1 WHERE settled_at IS NULL`,
      )
      .bind(
        followupName(store, job),
        store,
        job.region,
        job.sweep,
        job.sweepAt,
        JSON.stringify({ ...job, first: true }),
        now + PAGE_TICKET_MS,
      ),
  );
  return [...ended, ...started];
}

export function followupClaimStatements(
  db: D1Database,
  store: string,
  job: SweepScope,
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
      .bind(
        namePrefix(store, job.region, job.sweep, job.sweepAt),
        store,
        job.region,
        job.sweep,
        job.sweepAt,
        now + PAGE_TICKET_MS,
        dispatchName,
      ),
    settleFollowup(db, store, { ...job, entry: parent }, now),
  ];
}
