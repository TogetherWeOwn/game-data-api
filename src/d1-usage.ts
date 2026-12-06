export interface D1Usage {
  d1_rows_read: number;
  d1_rows_written: number;
}

export interface D1UsageCounter {
  /** The database to hand to one job: every result it awaits adds to this counter. */
  db: D1Database;
  usage(): D1Usage;
}

/**
 * Counts the rows D1 reports reading and writing through one database handle, so a job's cost is
 * measured where it happens instead of by each job summing its own results. Each result is counted
 * once, where it is returned: a `batch` adds its statements' results and `withSession` shares the
 * counter. It adds no query and no write.
 *
 * `first()` runs as `all()` because D1 returns no `meta` for `first()`, and `raw()` is not counted
 * for the same reason (nothing in the scheduled jobs calls it). `exec()` and `dump()` pass through
 * uncounted.
 */
export function countD1Usage(inner: D1Database): D1UsageCounter {
  const usage: D1Usage = { d1_rows_read: 0, d1_rows_written: 0 };

  const record = (meta: Partial<D1Meta> | undefined): void => {
    usage.d1_rows_read += meta?.rows_read ?? 0;
    usage.d1_rows_written += meta?.rows_written ?? 0;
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

  const unwrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    statement instanceof Statement ? statement.target : statement;

  const handle = (target: D1Database | D1DatabaseSession) => ({
    prepare: (query: string) => new Statement(target.prepare(query)) as unknown as D1PreparedStatement,
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results = await target.batch<T>(statements.map(unwrap));
      for (const { meta } of results) record(meta);
      return results;
    },
  });

  const db = {
    ...handle(inner),
    exec: (query: string) => inner.exec(query),
    dump: () => inner.dump(),
    withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint) {
      const session = inner.withSession(constraintOrBookmark);
      return { ...handle(session), getBookmark: () => session.getBookmark() };
    },
  };
  return { db: db as unknown as D1Database, usage: () => ({ ...usage }) };
}
