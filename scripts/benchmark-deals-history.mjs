import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const base = execFileSync(
  "git",
  ["rev-parse", "--verify", "--end-of-options", process.argv[2] ?? "origin/main"],
  { encoding: "utf8" },
).trim();
const temp = await mkdtemp(join(tmpdir(), "deals-history-"));
const now = Date.UTC(2026, 11, 5, 12);
const day = 86_400_000;
const pairs = 50;
const stores = ["steam", "gog", "humble", "gamersgate", "wingamestore", "epic", "eshop"];

async function seed(db) {
  for (const migration of await readD1Migrations("migrations")) {
    await db.batch(migration.queries.map((sql) => db.prepare(sql)));
  }

  for (const store of stores) {
    await db
      .prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<60)
      INSERT INTO price_current
        (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
         sale_ends_at, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref,
         first_seen_at, low_currency, low_minor, low_since)
      SELECT ?1, CASE ?1 WHEN 'epic' THEN printf('%032x',i) WHEN 'eshop' THEN printf('7%013d',i)
        WHEN 'humble' THEN 'fixture-' || i ELSE CAST(1000+i AS TEXT) END,
        'us', 'priced', 'USD', 2000, 300+i*20, 85-i, ?2 + ?3,
        'fixture', ?2 - 3600000, 'store_api', 'direct', 1, 'fixture', ?2 - 476*?3, 'USD', 200, ?2 - 80*?3
      FROM n`)
      .bind(store, now, day)
      .run();
    await db
      .prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<119)
      INSERT INTO game_price_snapshot
        (store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
         discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
      SELECT c.store, c.product_id, c.region, c.first_seen_at + i*4*?2, 'priced',
        CASE WHEN i % 23 = 0 THEN 'CAD' ELSE 'USD' END, 2000,
        CASE WHEN i % 31 = 0 THEN 1 WHEN i % 23 = 0 THEN 2 WHEN i % 11 < 3 THEN 200 ELSE 1000+i%20*10 END,
        50, 'fixture', 'store_api', 'direct', CASE WHEN i % 31 = 0 THEN 0 ELSE 1 END, 'fixture'
      FROM price_current c CROSS JOIN n WHERE c.store = ?1`)
      .bind(store, day)
      .run();
    await db
      .prepare(`INSERT INTO game_price_snapshot
        (store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
         discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
      SELECT store, product_id, region, changed_at, status, currency, initial_minor, final_minor,
        discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref
      FROM price_current WHERE store = ?1`)
      .bind(store)
      .run();
    await db
      .prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<30)
      INSERT INTO price_check (store, region, check_key, checked_at, confirmed)
      SELECT ?1, 'us', 'page:' || i, ?2, '{}' FROM n`)
      .bind(store, now - 1_800_000)
      .run();
  }
}

async function worker() {
  const script = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { listDeals as baseline } from ${JSON.stringify(join(temp, "src/offers/deals.ts"))};
        import { listDeals as candidate } from "./src/offers/deals.ts";

        function record(metrics, kind, result) {
          const totals = metrics[kind] ??= { statements: 0, ms: 0, read: 0, written: 0 };
          totals.statements++;
          totals.ms += result.meta.timings?.sql_duration_ms ?? result.meta.duration;
          totals.read += result.meta.rows_read;
          totals.written += result.meta.rows_written;
          return result;
        }

        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            const run = url.pathname.endsWith("/baseline") ? baseline : candidate;
            const db = env.DB.withSession("first-unconstrained");
            const metrics = {};
            const start = performance.now();
            const page = await run({ DB: {
              prepare(sql) {
                const kind = sql.includes("FROM price_check") ? "checks"
                  : sql.includes("SELECT c.*") ? "current"
                  : sql.includes("game_price_snapshot") ? "history" : "other";
                return { bind(...args) {
                  const statement = db.prepare(sql).bind(...args);
                  return { all: async () => record(metrics, kind, await statement.all()), statement, kind };
                } };
              },
              batch: async (statements) => {
                const results = await db.batch(statements.map(({ statement }) => statement));
                for (let i = 0; i < results.length; i++) record(metrics, statements[i].kind, results[i]);
                return results;
              },
            } }, url, Number(request.headers.get("fixture-now")));
            const handlerMs = performance.now() - start;
            return Response.json({ page, metrics, handlerMs });
          },
        };`,
    },
    nodePaths: [resolve("node_modules")],
    bundle: true,
    format: "esm",
    write: false,
  });
  return new Miniflare(
    convertV4MiniflareOptions({
      name: "deals-history-benchmark",
      modules: true,
      script: script.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      d1Databases: ["DB"],
    }),
  );
}

const percentile = (values, fraction) =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];

async function request(mf, variant, query, at = now) {
  const start = performance.now();
  const response = await mf.dispatchFetch(`http://fixture/v1/deals/${variant}?${query}`, {
    headers: { "fixture-now": String(at) },
  });
  assert.equal(response.status, 200);
  return { ...(await response.json()), elapsed: performance.now() - start };
}

async function compareEdges(mf, db) {
  const compare = async (query, at = now) => {
    const [before, after] = await Promise.all(
      ["baseline", "candidate"].map((variant) => request(mf, variant, query, at)),
    );
    assert.deepEqual(after.page, before.page, query);
    return after.page;
  };
  await db.batch([
    db
      .prepare(
        "UPDATE price_current SET sale_ends_at = ? WHERE store = 'gog' AND product_id = '1001'",
      )
      .bind(now + 1000),
    db
      .prepare(
        "UPDATE price_current SET changed_at = ? WHERE store = 'gog' AND product_id = '1002'",
      )
      .bind(now - 80 * 3_600_000),
    db
      .prepare(
        "UPDATE game_price_snapshot SET observed_at = ? WHERE store = 'gog' AND product_id = '1002' AND observed_at = ?",
      )
      .bind(now - 80 * 3_600_000, now - 3_600_000),
    db.prepare(
      "UPDATE price_current SET api_sellable = 0 WHERE store = 'gog' AND product_id = '1003'",
    ),
    db.prepare(
      "UPDATE price_current SET currency = 'CAD' WHERE store = 'steam' AND product_id = '1060'",
    ),
    db
      .prepare(
        "UPDATE game_price_snapshot SET currency = 'CAD' WHERE store = 'steam' AND product_id = '1060' AND observed_at = ?",
      )
      .bind(now - 3_600_000),
  ]);
  const before = await compare("store=gog&limit=1&currency=USD");
  assert.equal(before.expiresAt, now + 1000);
  assert.equal(before.body.items[0].productId, "1001");
  const lows = before.body.items[0].lows;
  assert.equal(lows.currency, "USD");
  assert.equal(lows.allTime, null);
  assert.equal(lows.trackedSince, null);
  assert.equal(lows.months12.finalMinor, 200);
  assert.equal(lows.months3.finalMinor, 200);
  const onExpiry = await compare("store=gog&limit=1&currency=USD", now + 1000);
  assert.equal(onExpiry.body.items.length, 0);
  assert.ok(onExpiry.body.next);
  assert.ok(onExpiry.expiresAt <= now, "stale offer makes this page expire immediately");
  const after = await compare(
    `store=gog&limit=1&currency=USD&cursor=${onExpiry.body.next}`,
    now + 1000,
  );
  assert.equal(after.body.items[0].productId, "1004");

  const sparse = await compare("store=steam&limit=1&currency=CAD");
  assert.equal(sparse.body.items.length, 0);
  assert.ok(sparse.body.next);
  const final = await compare(`store=steam&limit=1&currency=CAD&cursor=${sparse.body.next}`);
  assert.equal(final.body.items[0].price.currency, "CAD");
  assert.equal(final.body.items[0].productId, "1060");
  const end = await compare(`store=steam&limit=1&currency=CAD&cursor=${final.body.next}`);
  assert.deepEqual(end.body.items, []);
  assert.equal(end.body.next, null);
  console.log(
    "Matched full payloads and expiry across sale end, stale offers, mixed sellability and sparse currency pages.",
  );
}

let mf;
try {
  const archive = join(temp, "base.tar");
  execFileSync("git", ["archive", "--output", archive, base, "src"]);
  execFileSync("tar", ["-xf", archive, "-C", temp]);
  mf = await worker();
  const db = await mf.getD1Database("DB");
  await seed(db);

  for (const [label, query, storeCount] of [
    ["seven stores", "limit=50", 7],
    ["one store", "limit=50&store=steam", 1],
  ]) {
    const samples = { baseline: [], candidate: [] };
    for (let i = -10; i < pairs; i++) {
      const pair = {};
      for (const variant of i % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"]) {
        pair[variant] = await request(mf, variant, query);
        if (i >= 0) samples[variant].push(pair[variant]);
      }
      assert.deepEqual(pair.candidate.page, pair.baseline.page);
      assert.equal(
        new Set(pair.candidate.page.body.items.map((item) => item.store)).size,
        storeCount,
      );
      assert.equal(pair.candidate.page.body.items.length, 50);
    }
    console.log(`\n${label}, ${pairs} uncached pairs, base ${base}`);
    for (const [variant, results] of Object.entries(samples)) {
      const times = (field) =>
        [0.5, 0.95]
          .map((p) =>
            percentile(
              results.map((result) => result[field]),
              p,
            ).toFixed(2),
          )
          .join(" / ");
      console.log(
        `${variant} handler p50/p95 ${times("handlerMs")} ms, dispatch ${times("elapsed")} ms`,
      );
      console.table(
        Object.fromEntries(
          Object.keys(results[0].metrics)
            .sort()
            .map((kind) => {
              const metrics = results.map((result) => result.metrics[kind]);
              return [
                kind,
                {
                  ...metrics[0],
                  ms: percentile(
                    metrics.map((m) => m.ms),
                    0.5,
                  ).toFixed(2),
                },
              ];
            }),
        ),
      );
    }
  }
  await compareEdges(mf, db);
} finally {
  await mf?.dispose();
  await rm(temp, { recursive: true, force: true });
}
