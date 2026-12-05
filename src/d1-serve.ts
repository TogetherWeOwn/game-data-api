import type { D1Reader } from "./env";

/** Share of keyed replica reads whose D1 serving location is logged. At most 1 in 100. */
export const D1_SERVE_SAMPLE_RATE = 0.01;

export interface D1ServeSummary {
  /** D1 round trips (a batch counts once) that reported where they were served. */
  reads: number;
  /** Of those, the round trips a read replica served. */
  replicaReads: number;
  /** Where the request's first reporting round trip was served. */
  primary: boolean;
  region: string | null;
  colo: string | null;
}

export interface D1ServeObserver {
  db: D1Reader;
  summary(): D1ServeSummary | null;
}

const cap = (value: unknown): string | null => (typeof value === "string" ? value.slice(0, 16) : null);

/**
 * Wraps a request's D1 reader so its own query results report where D1 served them. It
 * adds no query and no write: it only reads `meta` from results the handler already awaits.
 * `first()` runs as `all()` because D1 returns no `meta` for `first()`.
 */
export function observeD1Serves(inner: D1Reader): D1ServeObserver {
  let summary: D1ServeSummary | null = null;

  const record = (meta: Partial<D1Meta> | undefined): void => {
    if (typeof meta?.served_by_primary !== "boolean") return;
    summary ??= { reads: 0, replicaReads: 0, primary: meta.served_by_primary, region: cap(meta.served_by_region), colo: cap(meta.served_by_colo) };
    summary.reads++;
    if (!meta.served_by_primary) summary.replicaReads++;
  };

  class Statement {
    constructor(readonly target: D1PreparedStatement) {}

    bind(...values: unknown[]): Statement {
      return new Statement(this.target.bind(...values));
    }

    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const result = await this.target.all<T>();
      record(result.meta);
      return result;
    }

    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const result = await this.target.run<T>();
      record(result.meta);
      return result;
    }

    async first(colName?: string): Promise<unknown> {
      const { results, meta } = await this.target.all<Record<string, unknown>>();
      record(meta);
      const row = results[0];
      if (row === undefined) return null;
      if (colName === undefined) return row;
      if (!Object.hasOwn(row, colName)) throw new Error(`D1_ERROR: No such column: ${colName}`);
      return row[colName];
    }

    raw(options?: { columnNames?: boolean }): Promise<unknown[]> {
      return this.target.raw(options as { columnNames: true }) as Promise<unknown[]>;
    }
  }

  const db: D1Reader = {
    prepare: (query) => new Statement(inner.prepare(query)) as unknown as D1PreparedStatement,
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results = await inner.batch<T>(statements.map((statement) => (statement as unknown as Statement).target ?? statement));
      record(results[0]?.meta);
      return results;
    },
  };
  return { db, summary: () => summary };
}

/** Whether this request's D1 serving location is sampled. */
export function sampleD1Serve(random: () => number = Math.random): boolean {
  return random() < D1_SERVE_SAMPLE_RATE;
}

/** One structured log line per sampled request. It carries no account, key, path or query. */
export function logD1Serve(
  observer: D1ServeObserver,
  details: { build: string | undefined; route: string; colo: string; status: number; handlerMs: number },
): void {
  const summary = observer.summary();
  if (!summary) return;
  console.log({
    event: "d1_serve",
    build: details.build,
    route: details.route,
    colo: details.colo,
    status: details.status,
    handler_ms: Math.round(details.handlerMs * 10) / 10,
    served_by_primary: summary.primary,
    served_by_region: summary.region,
    served_by_colo: summary.colo,
    reads: summary.reads,
    replica_reads: summary.replicaReads,
  });
}
