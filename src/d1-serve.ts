import type { D1Reader } from "./env";

export const D1_SERVE_SAMPLE_RATE = 0.01;

export interface D1ServeSummary {
  reads: number;
  replicaReads: number;
  primary: boolean;
  region: string | null;
  colo: string | null;
}

export interface D1ServeObserver {
  db: D1Reader;
  summary(): D1ServeSummary | null;
}

const cap = (value: unknown): string | null =>
  typeof value === "string" ? value.slice(0, 16) : null;

export function observeD1Serves(inner: D1Reader): D1ServeObserver {
  let reads = 0;
  let replicaReads = 0;
  let first: Pick<D1ServeSummary, "primary" | "region" | "colo"> | undefined;

  const record = (results: { meta?: Partial<D1Meta> }[]): void => {
    reads++;
    for (const { meta } of results) {
      if (typeof meta?.served_by_primary !== "boolean") continue;
      first ??= {
        primary: meta.served_by_primary,
        region: cap(meta.served_by_region),
        colo: cap(meta.served_by_colo),
      };
      if (!meta.served_by_primary) replicaReads++;
      break;
    }
  };

  class Statement {
    constructor(readonly target: D1PreparedStatement) {}

    bind(...values: unknown[]): Statement {
      return new Statement(this.target.bind(...values));
    }

    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const result = await this.target.all<T>();
      record([result]);
      return result;
    }

    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const result = await this.target.run<T>();
      record([result]);
      return result;
    }

    // `first()` runs as `all()` because D1 returns no `meta` for `first()`.
    async first(colName?: string): Promise<unknown> {
      const { results } = await this.all<Record<string, unknown>>();
      const row = results[0];
      if (row === undefined) return null;
      if (colName === undefined) return row;
      if (!Object.hasOwn(row, colName)) throw new Error(`D1_ERROR: No such column: ${colName}`);
      return row[colName];
    }

    raw(options?: { columnNames?: boolean }): Promise<unknown[]> {
      return this.target.raw(options as { columnNames: true });
    }
  }

  const db: D1Reader = {
    prepare: (query) => new Statement(inner.prepare(query)) as unknown as D1PreparedStatement,
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results = await inner.batch<T>(
        statements.map((statement) => (statement as unknown as Statement).target ?? statement),
      );
      record(results);
      return results;
    },
  };
  return {
    db,
    summary() {
      if (first) return { ...first, reads, replicaReads };
      return null;
    },
  };
}

export function sampleD1Serve(random: () => number = Math.random): boolean {
  return random() < D1_SERVE_SAMPLE_RATE;
}

export function logD1Serve(
  observer: D1ServeObserver,
  details: {
    build: string | undefined;
    route: string;
    colo: string;
    status: number;
    handlerMs: number;
  },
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
