// Local D1 replay for PERF-SALE-WINDOWS-REGION-COUNT-INDEX (migration 0051).
//
//   node scripts/benchmark-sale-window-count.mjs                 # count + write cost, 6 Steam regions x 10,000 products
//   node scripts/benchmark-sale-window-count.mjs --build 850000  # also time the one-off CREATE INDEX on ~850,000 rows
//
// Applies every migration except 0051 and measures the hourly sale-window count (the real
// statement, run through observeSaleWindows) and three price_current writes; then applies 0051 to
// the same rows and measures again. Local Miniflare D1 only: never point this at cloud D1.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(process.argv[at + 1]);
};
const productsPerRegion = arg("products", 10_000);
const steamRegionCount = arg("regions", 6);
const buildRows = arg("build", 0);
const now = Date.UTC(2026, 11, 5, 12);
const NEW_MIGRATION = /^0051_/;

const temp = await mkdtemp(join(tmpdir(), "sale-window-count-"));
const bundle = join(temp, "observed-sale.mjs");
await writeFile(bundle, (await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `export { observeSaleWindows } from "./src/prices/observed-sale.ts";
      export { ADAPTERS } from "./src/prices/engine.ts";`,
  },
  nodePaths: [resolve("node_modules")],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
})).outputFiles[0].text);
const { observeSaleWindows, ADAPTERS } = await import(pathToFileURL(bundle).href);

const migrations = await readD1Migrations("migrations");
const pending = migrations.filter(({ name }) => NEW_MIGRATION.test(name));
const applied = migrations.filter(({ name }) => !NEW_MIGRATION.test(name));
const applyMigrations = async (db, list) => {
  for (const migration of list) await db.batch(migration.queries.map((sql) => db.prepare(sql)));
};

/** Steam first (the region the count is read in is `regions[0]`), then two other canary stores. */
const steam = ADAPTERS.steam;
const others = ["gog", "epic"].map((store) => ADAPTERS[store]);
assert.ok(steam.regions.length >= steamRegionCount && others.every((adapter) => adapter?.canary && adapter.regions.length > 0));
const fixture = [
  ...steam.regions.slice(0, steamRegionCount).map((region, index) => ({ store: "steam", region: region.code, offset: index, count: productsPerRegion })),
  ...others.map((adapter, index) => ({ store: adapter.store, region: adapter.regions[0].code, offset: 10 + index, count: productsPerRegion })),
];

/** Row class by (i + offset): 1 in 20 unavailable, 1 in 20 no_price, a third of the priced rows at 0 percent, the rest 1..89. */
function expectedCounts(count, offset) {
  let priced = 0;
  let discounted = 0;
  for (let i = 1; i <= count; i += 1) {
    const kind = (i + offset) % 20;
    if (kind === 0 || kind === 1) continue;
    priced += 1;
    if ((i + offset) % 3 !== 0) discounted += 1;
  }
  return { priced, discounted };
}

const INSERT_ROWS = `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?4)
  INSERT INTO price_current
    (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
     sale_ends_at, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref,
     first_seen_at, low_currency, low_minor, low_since)
  SELECT ?1, 'p' || i, ?2,
    CASE (i + ?3) % 20 WHEN 0 THEN 'unavailable' WHEN 1 THEN 'no_price' ELSE 'priced' END,
    CASE WHEN (i + ?3) % 20 > 1 THEN 'USD' END,
    CASE WHEN (i + ?3) % 20 > 1 THEN 2000 END,
    CASE WHEN (i + ?3) % 20 > 1 THEN CASE WHEN (i + ?3) % 3 = 0 THEN 2000 ELSE 2000 - (1 + (i + ?3) % 89) * 20 END END,
    CASE WHEN (i + ?3) % 20 > 1 THEN CASE WHEN (i + ?3) % 3 = 0 THEN 0 ELSE 1 + (i + ?3) % 89 END END,
    NULL, 'fixture', ?5 - 3600000, 'store_api', 'direct', 1, 'fixture', ?5 - 86400000,
    CASE WHEN (i + ?3) % 20 > 1 THEN 'USD' END,
    CASE WHEN (i + ?3) % 20 > 1 THEN 1000 END,
    CASE WHEN (i + ?3) % 20 > 1 THEN ?5 - 86400000 END
  FROM n`;

async function seed(db, rows) {
  for (const { store, region, offset, count } of rows) {
    await db.prepare(INSERT_ROWS).bind(store, region, offset, count, now).run();
  }
}

async function plan(db, sql, ...binds) {
  const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all();
  return results.map((row) => row.detail).join(" | ");
}

/** Runs the real hourly scan against the fixture and returns the count statement's result per store. */
async function measureCounts(db, label, at, spec = fixture) {
  const seen = [];
  let countSql = "";
  const unwrap = new WeakMap();
  const wrap = {
    batch: (statements) => db.batch(statements.map((statement) => unwrap.get(statement) ?? statement)),
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.includes("COUNT(*) AS priced")) return statement;
      countSql = sql;
      return {
        bind: (...values) => {
          const bound = statement.bind(...values);
          const wrapper = { all: async () => {
            const result = await bound.all();
            seen.push({ store: values[0], region: values[1], ...result.results[0], rows_read: result.meta.rows_read, rows_written: result.meta.rows_written });
            return result;
          } };
          unwrap.set(wrapper, bound);
          return wrapper;
        },
      };
    },
  };
  await observeSaleWindows(wrap, at, { pauseMs: 0, retryWaitMs: 0 });
  const fixtureStores = new Set(spec.map(({ store }) => store));
  const rows = seen.filter(({ store }) => fixtureStores.has(store));
  assert.equal(rows.length, fixtureStores.size, `${label}: one count per fixture store`);
  const explain = await plan(db, countSql.replace(/\s+/g, " "), "steam", steam.regions[0].code);
  return { rows, explain };
}

const upsert = () => `INSERT INTO price_current
    (store, product_id, region, changed_at, status, currency, initial_minor, final_minor, discount_percent, sale_ends_at,
     state_key, source_route, fetch_step, api_sellable, source_ref, first_seen_at, low_currency, low_minor, low_since)
  VALUES ('steam', 'write-probe', ?1, ?2, 'priced', 'USD', 2000, ?3, ?4, NULL, ?5, 'store_api', 'direct', 1, 'fixture', ?6, 'USD', 1000, ?6)
  ON CONFLICT (store, product_id, region) DO UPDATE SET
    changed_at = excluded.changed_at, status = excluded.status, currency = excluded.currency,
    initial_minor = excluded.initial_minor, final_minor = excluded.final_minor,
    discount_percent = excluded.discount_percent, sale_ends_at = excluded.sale_ends_at,
    state_key = excluded.state_key, source_route = excluded.source_route, fetch_step = excluded.fetch_step,
    api_sellable = excluded.api_sellable, source_ref = excluded.source_ref
  WHERE price_current.state_key != excluded.state_key AND price_current.changed_at < excluded.changed_at`;

/** rows_written of a price_current insert and of the updates the refresh upsert (CURRENT_SQL, src/prices/refresh.ts) can make. */
async function measureWrites(db) {
  const region = steam.regions[0].code;
  const written = async (label, sql, ...binds) => {
    const result = await db.prepare(sql).bind(...binds).run();
    return [label, result.meta.rows_written];
  };
  const results = [
    await written("insert (new product, 30% off)", upsert(), region, now, 1400, 30, "k1", now),
    await written("upsert changing discount_percent (30% -> 50%)", upsert(), region, now + 1, 1000, 50, "k2", now),
    await written("upsert changing final price, same discount", upsert(), region, now + 2, 1100, 50, "k3", now),
    await written("upsert changing nothing (same state_key, no row update)", upsert(), region, now + 3, 1100, 50, "k3", now),
    await written("UPDATE writing the same discount_percent back", `UPDATE price_current SET discount_percent = 50
      WHERE store = 'steam' AND product_id = 'write-probe' AND region = ?1`, region),
    await written("UPDATE touching only changed_at", `UPDATE price_current SET changed_at = changed_at + 1
      WHERE store = 'steam' AND product_id = 'write-probe' AND region = ?1`, region),
  ];
  await db.prepare("DELETE FROM price_current WHERE store = 'steam' AND product_id = 'write-probe'").run();
  return Object.fromEntries(results);
}

const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

async function main() {
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "sale-window-count-benchmark",
    modules: true,
    script: "export default { fetch: () => new Response('ok') }",
    compatibilityDate: "2026-12-01",
    d1Databases: ["DB"],
  }));
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, applied);
    const seedStart = performance.now();
    await seed(db, fixture);
    const total = fixture.reduce((sum, { count }) => sum + count, 0);
    console.log(`Seeded ${total} price_current rows (${fixture.map(({ store, region, count }) => `${store}/${region} ${count}`).join(", ")}) in ${Math.round(performance.now() - seedStart)} ms`);

    const phases = {};
    phases.before = { ...await measureCounts(db, "before", now), writes: await measureWrites(db) };
    if (pending.length === 0) {
      console.log("No 0051 migration yet: baseline only.");
    } else {
      const start = performance.now();
      const created = [];
      for (const migration of pending) {
        for (const sql of migration.queries) created.push(await db.prepare(sql).run());
      }
      console.log(`Applied ${pending.map(({ name }) => name).join(", ")} on ${total} rows: ${Math.round(performance.now() - start)} ms, rows_written ${created.map(({ meta }) => meta.rows_written).join("+")}`);
      phases.after = { ...await measureCounts(db, "after", now + 1), writes: await measureWrites(db) };
    }

    const key = ({ store, region }) => `${store}/${region}`;
    for (const [name, phase] of Object.entries(phases)) {
      console.log(`\n${name}: plan  ${phase.explain}`);
      console.table(phase.rows.map((row) => ({ ...row, expected: JSON.stringify(expectedCounts(fixture.find((f) => f.store === row.store && f.region === row.region).count, fixture.find((f) => f.store === row.store && f.region === row.region).offset)) })));
      for (const row of phase.rows) {
        const spec = fixture.find((f) => key(f) === key(row));
        assert.deepEqual({ priced: row.priced, discounted: row.discounted }, expectedCounts(spec.count, spec.offset), `${name} ${key(row)}`);
      }
      console.log(`${name}: price_current rows_written`);
      console.table(phase.writes);
    }
    if (phases.after) {
      assert.deepEqual(phases.after.rows.map(({ store, region, priced, discounted }) => ({ store, region, priced, discounted })),
        phases.before.rows.map(({ store, region, priced, discounted }) => ({ store, region, priced, discounted })), "counts identical before and after");
      const before = phases.before.rows.find(({ store }) => store === "steam").rows_read;
      const after = phases.after.rows.find(({ store }) => store === "steam").rows_read;
      console.log(`\nSteam count rows_read ${before} -> ${after} (ratio ${(after / before).toFixed(3)}; target <= 0.333)`);
      assert.ok(after <= before / 3, "rows_read is at most a third of today's");
      assert.match(phases.after.explain, /COVERING INDEX/);
      assert.doesNotMatch(phases.after.explain, /USING PRIMARY KEY/);
    }
  } finally {
    await mf.dispose();
  }

  if (buildRows > 0) await timeIndexBuild(buildRows);
}

/** Seeds ~`rows` price_current rows, then builds the 0051 index on them from scratch a few times. */
async function timeIndexBuild(rows) {
  const migrationSql = pending.flatMap(({ queries }) => queries).filter((sql) => /^(?:\s*--.*\n)*\s*CREATE INDEX/i.test(sql));
  assert.ok(migrationSql.length > 0, "needs the 0051 migration");
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "sale-window-count-build",
    modules: true,
    script: "export default { fetch: () => new Response('ok') }",
    compatibilityDate: "2026-12-01",
    d1Databases: ["DB"],
  }));
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, applied);
    // Steam 6 regions carry most of the table; two other stores take the rest.
    const steamEach = Math.floor(rows * 0.85 / steamRegionCount);
    const otherEach = Math.floor((rows - steamEach * steamRegionCount) / others.length);
    const plan = [
      ...steam.regions.slice(0, steamRegionCount).map((region, index) => ({ store: "steam", region: region.code, offset: index, count: steamEach })),
      ...others.map((adapter, index) => ({ store: adapter.store, region: adapter.regions[0].code, offset: 10 + index, count: otherEach })),
    ];
    const seedStart = performance.now();
    await seed(db, plan);
    const total = plan.reduce((sum, { count }) => sum + count, 0);
    const stored = (await db.prepare("SELECT COUNT(*) AS n FROM price_current").first()).n;
    assert.equal(stored, total);
    console.log(`\nIndex build fixture: ${total} price_current rows seeded in ${Math.round(performance.now() - seedStart)} ms`);
    const countAt = (label, at) => measureCounts(db, label, at, plan).then(({ rows: counts }) => counts.map(({ store, region, priced, discounted, rows_read }) => ({ store, region, priced, discounted, rows_read })));
    const before = await countAt("build before", now);
    const runs = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const start = performance.now();
      const results = [];
      for (const sql of migrationSql) results.push(await db.prepare(sql).run());
      const wall = performance.now() - start;
      const indexed = (await db.prepare("SELECT COUNT(*) AS n FROM price_current WHERE status = 'priced'").first()).n;
      runs.push({ attempt: attempt + 1, wall_ms: Math.round(wall), sql_duration_ms: results.map(({ meta }) => meta.timings?.sql_duration_ms ?? meta.duration).join("+"),
        rows_written: results.reduce((sum, { meta }) => sum + (meta.rows_written ?? 0), 0), index_entries: indexed });
      if (attempt === 0) {
        const after = await countAt("build after", now + 1);
        const counted = ({ store, region, priced, discounted }) => ({ store, region, priced, discounted });
        assert.deepEqual(after.map(counted), before.map(counted), "counts identical at scale");
        console.log(`Count at ${total} rows, before the index:`);
        console.table(before);
        console.log("after the index:");
        console.table(after);
      }
      if (attempt < 2) await db.prepare("DROP INDEX price_current_region_discount").run();
    }
    console.table(runs);
    console.log(`CREATE INDEX on ${total} rows: mean ${Math.round(mean(runs.map((run) => run.wall_ms)))} ms wall, rows_written ${runs[0].rows_written}`);
  } finally {
    await mf.dispose();
  }
}

try {
  await main();
} finally {
  await rm(temp, { recursive: true, force: true });
}
