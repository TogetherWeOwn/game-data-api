// The Worker that scripts/benchmark-catalog-match.mjs runs. It calls the linkers of src/ as they are.
// esbuild points `matcher` at src/stores/catalog-map.ts for base, and at a prototype for the others.
import * as matcher from "matcher";
import { importIgdbGames, importStoreGames } from "../src/catalog/repository.ts";
import { linkResellerProducts } from "../src/catalog/resellerlinks.ts";
import { linkStoreProducts } from "../src/catalog/storelinks.ts";
import { searchName } from "../src/catalog/model.ts";

let counts;
let delay = 0;
/** The round trip that fails, to see that a failure publishes nothing. */
let failAt = 0;
/** What the publish batch would write, when a request only matches. */
let captured = null;

/* global OPTION */
// `memory` answers from a copy of the catalog. Every import that changes the catalog raises a version,
// and the publish batch fails when the version is no longer the one the answer came from.
const isPublish = ([first]) => first.sql.includes("INTO reseller_link_judged");
const guard = (db) =>
  db
    .prepare(
      "INSERT INTO catalog_version (id, version) SELECT 1, 0 WHERE (SELECT version FROM catalog_version) <> ?1",
    )
    .bind(matcher.versionOf() ?? 0);
const raise = (db) => db.prepare("UPDATE catalog_version SET version = version + 1");
const changesCatalog = (statements) =>
  statements.some(({ sql }) => /(INTO|UPDATE|FROM) (games|game_external_ids)\b/.test(sql));

function note(result) {
  counts.statements++;
  counts.read += result.meta?.rows_read ?? 0;
  counts.written += result.meta?.rows_written ?? 0;
  counts.sqlMs += result.meta?.duration ?? 0;
  return result;
}
async function trip() {
  counts.trips++;
  if (counts.trips === failAt) throw new Error("D1_ERROR: injected");
  if (delay > 0) await scheduler.wait(delay);
}
const counted = (sql, statement, args = []) => ({
  sql,
  statement,
  args,
  bind: (...values) => counted(sql, statement.bind(...values), values),
  async all() {
    await trip();
    return note(await statement.all());
  },
  async run() {
    await trip();
    return note(await statement.run());
  },
  async first(column) {
    await trip();
    const row = note(await statement.all()).results[0];
    return row === undefined ? null : column === undefined ? row : row[column];
  },
});
const wrap = (db) => ({
  prepare: (sql) => counted(sql, db.prepare(sql)),
  async batch(statements) {
    const publish = isPublish(statements);
    if (captured !== null && publish) {
      captured.push(statements[0].args[1]);
      const none = { meta: { changes: 0 }, results: [] };
      return [none, none, none, none, none, { meta: {}, results: [{ linked: 0 }] }];
    }
    await trip();
    const batch = statements.map(({ statement }) => statement);
    if (OPTION === "memory" && publish)
      return (await db.batch([guard(db), ...batch])).map(note).slice(1);
    if (OPTION === "memory" && changesCatalog(statements)) batch.push(raise(db));
    return (await db.batch(batch)).map(note).slice(0, statements.length);
  },
});

let pages = [];
const answers = new Map();
async function link(db, { linker, provider, items }, at) {
  for (let again = 0; ; again++)
    try {
      return linker === "store"
        ? await linkStoreProducts(db, provider, items, at)
        : await linkResellerProducts(db, provider, items, at);
    } catch (error) {
      if (OPTION !== "memory" || again > 2 || !String(error).includes("catalog_version"))
        throw error;
      matcher.forget();
    }
}

async function match(db, n) {
  captured = [];
  try {
    await link(db, pages[n], 1);
    return captured.join("\n");
  } finally {
    captured = null;
  }
}

/** One round trip with only the seeks every answer needs: one per store id, else one per title. */
const FLOOR_SQL = `SELECT json_group_array(json_array(k, id)) AS found FROM (
  SELECT keys.key AS k, ids.game_id AS id FROM json_each(?1) AS keys
    CROSS JOIN game_external_ids AS ids ON ids.provider = 'steam' AND ids.external_id = keys.value
  UNION ALL
  SELECT keys.key, games.id FROM json_each(?2) AS keys
    CROSS JOIN games INDEXED BY floor_names ON games.search_name = keys.value
)`;
async function floor(db, n) {
  const { items } = pages[n];
  const ids = items.map((item) => item.steamAppId ?? null);
  const names = items.map((item) =>
    item.steamAppId || !item.title ? null : searchName(item.title),
  );
  const row = await db.prepare(FLOOR_SQL).bind(JSON.stringify(ids), JSON.stringify(names)).first();
  const games = new Map(JSON.parse(row.found));
  return JSON.stringify(items.map(({ productId }, k) => ({ id: productId, gameId: games.get(k) })));
}

/** Import ids come from a counter, so the same seed gives the same database. */
let nextId = 0;
const seededUuid = () => {
  nextId++;
  const mixed = [1, 2, 3, 4].map((n) => {
    let t = Math.imul(nextId + n * 0x9e3779b1, 0x85ebca6b);
    t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35);
    return ((t ^ (t >>> 16)) >>> 0).toString(16).padStart(8, "0");
  });
  const hex = mixed.join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
};

const OPS = {
  ping: () => "",
  /** One round trip that looks up one name. No design that asks D1 anything does less. */
  trip: async (db, { n }) => {
    const { title } = pages[n].items.find((item) => item.title);
    return String(
      await db
        .prepare("SELECT id FROM games WHERE search_name = ?1")
        .bind(searchName(title))
        .first("id"),
    );
  },
  forget: () => String(matcher.forget?.()),
  pages: (db, body) => {
    pages = body.pages;
    answers.clear();
    return "";
  },
  /** A timed match. Its answer must be the one this process gave for the page before. */
  match: async (db, { n }) => {
    const answer = await match(db, n);
    if (!answers.has(n)) answers.set(n, answer);
    else if (answers.get(n) !== answer) throw new Error(`page ${n} changed its answer`);
    return String(answer.length);
  },
  answer: (db, { n }) => match(db, n),
  floor: async (db, { n }) => String((await floor(db, n)).length),
  link: async (db, { n, at }) => {
    answers.clear();
    return JSON.stringify(await link(db, pages[n], at));
  },
  resolve: async (db, { hints, platform }) => {
    const { mapped, ambiguous } = await matcher.resolveCatalogMatches(db, hints, platform);
    return JSON.stringify({
      mapped: [...mapped].sort(([a], [b]) => (a < b ? -1 : 1)),
      ambiguous: [...ambiguous].sort(([a], [b]) => (a < b ? -1 : 1)),
    });
  },
  import: async (db, { source, rows, seeded, observedAt }) => {
    if (seeded !== undefined) {
      nextId = seeded;
      Object.defineProperty(crypto, "randomUUID", { value: seededUuid, configurable: true });
    }
    if (source === "igdb") await importIgdbGames(db, rows, {}, { observedAt });
    else await importStoreGames(db, source, rows);
    return String(nextId);
  },
  sql: async (db, { sql, args = [] }) =>
    JSON.stringify(
      (
        await db
          .prepare(sql)
          .bind(...args)
          .all()
      ).results,
    ),
};

export default {
  async fetch(request, env) {
    counts = { trips: 0, statements: 0, read: 0, written: 0, sqlMs: 0 };
    try {
      const body = await request.json();
      delay = body.delay ?? 0;
      failAt = body.failAt ?? 0;
      const text = await OPS[body.op](wrap(env.DB), body);
      return new Response(text, { headers: { "x-counts": JSON.stringify(counts) } });
    } catch (error) {
      return new Response(String(error?.stack ?? error), { status: 500 });
    }
  },
};
