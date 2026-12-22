// The Worker that benchmark.mjs runs. `ranking/*` points at the src/global of one revision.
import { snapshotBlend } from "ranking/blend";
import { storePopularity } from "ranking/popularity";
import { AT, NOW } from "./snapshot.mjs";

let counts;
const note = (result) => {
  counts.statements++;
  counts.read += result.meta.rows_read ?? 0;
  counts.written += result.meta.rows_written ?? 0;
  return result;
};
const counted = (statement) => ({
  statement,
  bind: (...values) => counted(statement.bind(...values)),
  async all() {
    counts.trips++;
    return note(await statement.all());
  },
  async run() {
    counts.trips++;
    return note(await statement.run());
  },
  async first(column) {
    counts.trips++;
    const row = note(await statement.all()).results[0];
    return row === undefined ? null : column === undefined ? row : row[column];
  },
});
const wrap = (db) => ({
  prepare: (sql) => counted(db.prepare(sql)),
  async batch(statements) {
    counts.trips++;
    return (await db.batch(statements.map(({ statement }) => statement))).map(note);
  },
});

let lists = {};
const store = async (db) => {
  for (const [type, entries] of Object.entries(lists))
    await storePopularity(db, Number(type), NOW, entries);
};
const blend = (db) => snapshotBlend(db, () => NOW, AT, {});

const PEAKS = `SELECT json_group_array(json_array(appid, peak_24h)) AS found FROM (
  SELECT appid, peak_24h FROM global_app WHERE peak_24h > 0 ORDER BY peak_24h DESC, appid LIMIT 2000
)`;
const WRITE = `INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score)
  SELECT ?1, value->>0, value->>1, value->>2, value->>3, value->>4 FROM json_each(?2)`;
const finished = JSON.stringify(
  Array.from({ length: 1_000 }, (_, n) => {
    const id = `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
    return [n + 1, `game:${id}`, id, n + 1, 100 - n / 20];
  }),
);

const parts = {
  store,
  blend,
  async full(db) {
    await store(db);
    await blend(db);
  },
  async floor(db) {
    await db.batch([db.prepare(PEAKS), db.prepare(WRITE).bind(AT, finished)]);
  },
  async packed(db) {
    const { value } = await db.prepare("SELECT value FROM bench_packed WHERE id = 1").first();
    await db.prepare("UPDATE bench_packed SET value = ? WHERE id = 2").bind(value).run();
  },
  trip: (db) => db.prepare("SELECT 1 AS one").first(),
  none: async () => {},
};

export default {
  async fetch(request, env) {
    const body = await request.json();
    counts = { trips: 0, statements: 0, read: 0, written: 0 };
    let answer = null;
    if (body.op === "lists") ({ lists } = body);
    else if (body.op === "sql")
      answer = (await env.DB.batch(body.sql.map((sql) => env.DB.prepare(sql)))).map(
        ({ results }) => results,
      );
    else await parts[body.op](wrap(env.DB));
    return Response.json({ answer, counts });
  },
};
