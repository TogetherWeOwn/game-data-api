// Price-alert shadow proof, local runs only (never deployed): the test site's Worker entry, unchanged, with its D1
// binding counted. Every statement result's meta.rows_written is summed; run.mjs reads the sum at a path only this
// wrapper serves. A hosted run reads the database's total from D1 analytics instead.
import site from "./test-site-worker.mjs";
export * from "./test-site-worker.mjs";

let written = 0;
const add = (result) => {
  for (const r of [result].flat()) written += r?.meta?.rows_written ?? 0;
  return result;
};
function counted(statement) {
  const { all, run, bind } = statement;
  statement.bind = (...args) => counted(bind.apply(statement, args));
  statement.all = async (...args) => add(await all.apply(statement, args));
  statement.run = async (...args) => add(await run.apply(statement, args));
  // first() and raw() return no meta, so they read through all().
  statement.first = async (column) => {
    const row = add(await all.apply(statement)).results[0] ?? null;
    return column === undefined || row === null ? row : row[column];
  };
  statement.raw = async (options) => {
    const rows = add(await all.apply(statement)).results;
    const columns = rows.length ? Object.keys(rows[0]) : [];
    const values = rows.map((row) => columns.map((c) => row[c]));
    return options?.columnNames ? [columns, ...values] : values;
  };
  return statement;
}
function countedDb(db) {
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") return (sql) => counted(target.prepare(sql));
      if (property === "batch") return async (statements) => add(await target.batch(statements));
      if (property === "withSession") return (...args) => countedDb(target.withSession(...args));
      if (property === "exec")
        return () => {
          throw new Error("rehearsal: exec() is not counted");
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
const wrap = (env) => ({ ...env, DB: countedDb(env.DB) });

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/__rehearsal/written") return Response.json({ written });
    return site.fetch(request, wrap(env), ctx);
  },
  queue: (batch, env, ctx) => site.queue(batch, wrap(env), ctx),
};
