import { env } from "cloudflare:workers";

/** A D1 whose batches go to `write`, except the ones that only look something up. */
export function onWrites(
  write: (statements: D1PreparedStatement[]) => Promise<D1Result[]>,
): D1Database {
  const lookups = new WeakSet<D1PreparedStatement>();
  return {
    prepare: (sql: string) => {
      const prepared = env.DB.prepare(sql);
      if (/\b(INSERT|UPDATE|DELETE)\b/.test(sql)) return prepared;
      const bind = prepared.bind.bind(prepared);
      prepared.bind = (...values: unknown[]) => {
        const bound = bind(...values);
        lookups.add(bound);
        return bound;
      };
      return prepared;
    },
    batch: (statements: D1PreparedStatement[]) =>
      statements.every((statement) => lookups.has(statement))
        ? env.DB.batch(statements)
        : write(statements),
  } as D1Database;
}
