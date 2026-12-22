// The Worker that scripts/benchmark-price-history-cost.mjs runs. The base side calls the functions of
// src/ as they are. The packed side calls the same functions with only the history reads replaced.
// esbuild sets LAYOUT and exposes the functions src/ does not export.
import { archiveDay, STORED_CHANGES_SQL } from "../src/prices/archive.ts";
import { adapterFor } from "../src/prices/engine.ts";
import { readLows } from "../src/prices/historical.ts";
import { currentPricesRead, getProductHistory } from "../src/prices/read.ts";
import { applyOffers } from "../src/prices/refresh.ts";
import { PLANS } from "../src/plans.ts";
import {
  archiveAndPack,
  historyPage,
  lowRows,
  windowPoints,
  windowStatements,
} from "./price-history-store.mjs";

/* global LAYOUT */
const packed = LAYOUT === "packed";
const YEAR = 365 * 86_400_000;
const plan = Object.keys(PLANS).find((id) => PLANS[id].priceHistoryDays === null);

const total = () => ({ trips: 0, statements: 0, read: 0, written: 0, bytes: 0, r2: {} });
let counts = total();
let sizes = false;
function note(result) {
  counts.statements++;
  counts.read += result.meta?.rows_read ?? 0;
  counts.written += result.meta?.rows_written ?? 0;
  if (sizes) counts.bytes += JSON.stringify(result.results ?? []).length;
  return result;
}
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
const countedD1 = (db) => ({
  prepare: (sql) => counted(db.prepare(sql)),
  async batch(statements) {
    counts.trips++;
    return (await db.batch(statements.map(({ statement }) => statement))).map(note);
  },
});
const countedR2 = (bucket) =>
  new Proxy(bucket, {
    get: (target, name) =>
      typeof target[name] !== "function"
        ? target[name]
        : (...args) => {
            counts.r2[name] = (counts.r2[name] ?? 0) + 1;
            return target[name](...args);
          },
  });

const only = (all) => ({
  prepare: (sql) => ({ bind: (...args) => ({ all: () => all(sql, args) }) }),
});
const historyDb = (db) =>
  !packed
    ? db
    : only(async (sql, args) => {
        const [store, product, region, from, before, limit] = args;
        const hot = db.prepare(sql).bind(...args);
        return {
          results: await historyPage(db, hot, [store, product, region], { from, before, limit }),
        };
      });
const lowsDb = (db) =>
  !packed
    ? db
    : only(async (_, [pairs, ...rest]) => ({
        results: await lowRows(db, JSON.parse(pairs), ...rest),
      }));

async function prices(db, store, ids, regions, now) {
  const read = currentPricesRead({ DB: db }, adapterFor(store), ids, regions, now, true);
  if (!packed) return read.parse(await db.batch(read.statements));
  const [current, checks] = read.statements;
  const offers = ids.flatMap((id) => regions.map((region) => [store, id, region]));
  const [rows, confirmed, ...windows] = await db.batch([
    current,
    checks,
    ...windowStatements(db, offers),
  ]);
  const points = windowPoints(windows, now - YEAR);
  const byOffer = new Map(points.map((offer) => [`${offer.product_id} ${offer.region}`, offer]));
  for (const row of rows.results) {
    const offer = byOffer.get(`${row.product_id} ${row.region}`);
    row.unsellable_history = offer?.unsellable ?? 0;
    row.first_unsellable = offer?.unsellableAt(row.first_seen_at) ?? 0;
  }
  return read.parse([rows, confirmed, { results: points }]);
}

const OPS = {
  ping: async ({ DB }) => (await DB.prepare("SELECT 1 AS one").bind().all()).results,
  history: async ({ DB }, { store, product, region, now }) =>
    (
      await getProductHistory(
        {
          db: historyDb(DB),
          url: new URL(`https://bench.test/?region=${region}`),
          principal: { plan },
        },
        adapterFor(store),
        product,
        now,
      )
    ).body,
  windows: async ({ DB }, { store, ids, regions, now }) => [
    ...(await prices(DB, store, ids, regions, now)),
  ],
  lows: async ({ DB }, { pairs, region, now }) =>
    readLows(
      lowsDb(DB),
      pairs.map(([store, productId]) => ({ store, productId })),
      region,
      now,
      null,
    ),
  write: async (env, { store, ...input }) => applyOffers(env, adapterFor(store), input),
  day: async (env, { store, day }) => {
    if (!packed) return archiveDay(env, store, day);
    return archiveAndPack(env, store, day, (changes) =>
      env.DB.prepare(STORED_CHANGES_SQL).bind(day, store, JSON.stringify(changes)).run(),
    );
  },
};

export default {
  async fetch(request, env) {
    const { op, items, size = false, trip = false } = await request.json();
    counts = total();
    sizes = size;
    const own = { ...env, DB: countedD1(env.DB), DATA: countedR2(env.DATA) };
    const results = [];
    for (const item of items) results.push(await OPS[op](own, item));
    if (trip) return new Response("");
    return Response.json(results, { headers: { "x-counts": JSON.stringify(counts) } });
  },
};
