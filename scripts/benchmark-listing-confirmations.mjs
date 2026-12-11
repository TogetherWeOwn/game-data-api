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
const temp = await mkdtemp(join(tmpdir(), "listing-confirmations-"));
const now = Date.UTC(2026, 11, 5, 12);
const hour = 3_600_000;
const products = 10_000;

async function seed(db) {
  for (const migration of await readD1Migrations("migrations")) {
    await db.batch(migration.queries.map((sql) => db.prepare(sql)));
  }
  await db
    .prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i+1<?1)
    INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
    SELECT 'gog', CAST(1207600000+i AS TEXT), 'us', 'priced', 'USD', 2000, 1000, 50,
      'fixture', ?2, 'store_api', 'direct', 1, 'fixture', ?2 FROM n`)
    .bind(products, now - 80 * hour)
    .run();

  await db
    .prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i+1<?1),
    pages AS (
      SELECT i/100 AS page, 0 AS sweep, i FROM n
      UNION ALL SELECT CAST((i*21)%?1 AS INTEGER)/100, 1, i FROM n WHERE i%3=0
    )
    INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
    SELECT 'gog', 'us', printf('page:%d:%d', sweep, page), ?2, ?2,
      json_group_object(CAST(1207600000+i AS TEXT), ?2+sweep*?3), COUNT(*)
    FROM pages WHERE i%53!=0 GROUP BY sweep, page`)
    .bind(products, now - 2 * hour, hour)
    .run();
}

async function worker() {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { priceHandlers as baseline } from ${JSON.stringify(join(temp, "src/prices/read.ts"))};
        import { priceHandlers as candidate } from "./src/prices/read.ts";

        export default {
          async fetch(request, env, ctx) {
            const url = new URL(request.url);
            const handlers = url.searchParams.get("build") === "baseline" ? baseline : candidate;
            const db = env.DB.withSession("first-unconstrained");
            const metrics = { rowsRead: 0, rowsWritten: 0 };
            const checkResults = [];
            const encoder = new TextEncoder();
            function record(result, checks) {
              metrics.rowsRead += result.meta.rows_read;
              metrics.rowsWritten += result.meta.rows_written;
              if (checks) checkResults.push(result.results);
              return result;
            }
            const recording = {
              prepare(sql) {
                return { bind(...args) {
                  const statement = db.prepare(sql).bind(...args);
                  return { all: async () => record(await statement.all(), false), statement, checks: sql.includes("price_check") };
                } };
              },
              async batch(statements) {
                const results = await db.batch(statements.map(({ statement }) => statement));
                return results.map((result, index) => record(result, statements[index].checks));
              },
            };
            Date.now = () => ${now};
            const start = performance.now();
            const response = await handlers.list({ request, env, db: recording, ctx, url, params: { store: "gog" } });
            const handlerMs = performance.now() - start;
            if (response.status !== 200 || response.headers.get("X-Read-Cache") !== "miss") throw new Error("Expected cold success");
            const page = await response.text();
            const checkBytes = checkResults.reduce((n, rows) => n + encoder.encode(JSON.stringify(rows)).byteLength, 0);
            return Response.json({ page, bytes: encoder.encode(page).byteLength, checkBytes, ...metrics, handlerMs });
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
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      d1Databases: ["DB"],
    }),
  );
}

const percentile = (samples, p) =>
  samples.map(({ handlerMs }) => handlerMs).sort((a, b) => a - b)[
    Math.ceil(samples.length * p) - 1
  ];

let mf;
try {
  const archive = join(temp, "base.tar");
  execFileSync("git", ["archive", "--output", archive, base, "src"]);
  execFileSync("tar", ["-xf", archive, "-C", temp]);
  mf = await worker();
  await seed(await mf.getD1Database("DB"));

  for (const limit of [100, 1000]) {
    const samples = { baseline: [], candidate: [] };
    for (let i = -10; i < 80; i++) {
      const pair = {};
      for (const build of i % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"]) {
        const response = await mf.dispatchFetch(
          `http://fixture/v1/prices/gog?region=us&after=1207602053&limit=${limit}&build=${build}`,
        );
        assert.equal(response.status, 200);
        pair[build] = await response.json();
        if (i >= 0) samples[build].push(pair[build]);
      }
      assert.equal(pair.candidate.page, pair.baseline.page);
      assert.equal(JSON.parse(pair.candidate.page).items.length, limit);
      assert.ok(pair.candidate.rowsRead <= pair.baseline.rowsRead);
      assert.equal(pair.candidate.rowsWritten, 0);
    }
    const before = samples.baseline[0].checkBytes;
    const after = samples.candidate[0].checkBytes;
    if (limit === 100) assert.ok(after <= before * 0.75);
    console.log(
      JSON.stringify({
        limit,
        checkBytes: [before, after],
        reductionPercent: (1 - after / before) * 100,
        publicBytes: samples.candidate[0].bytes,
        rowsRead: [samples.baseline[0].rowsRead, samples.candidate[0].rowsRead],
        p50Ms: Object.values(samples).map((branch) => percentile(branch, 0.5)),
        p95Ms: Object.values(samples).map((branch) => percentile(branch, 0.95)),
      }),
    );
  }
} finally {
  await mf?.dispose();
  await rm(temp, { recursive: true, force: true });
}
