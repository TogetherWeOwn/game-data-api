// Counts every D1 row written and read, not only those of the links, by the real 2Game redirect path and the
// real GMG page refresh: the checkout, #337 and the per-product confirmations before it. All reads
// are synthetic or recorded, and it uses only local D1 and R2.
//   node scripts/benchmark-link-paths.mjs [#337 ref] [per-product ref]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const [change = "278238c5", perProduct = "8512b2ee^"] = process.argv.slice(2);
const start = Date.UTC(2026, 11, 1);
const PRODUCTS = 480;
const temp = await mkdtemp(join(tmpdir(), "link-paths-"));

const worker = (names, roots) => `
  ${roots
    .map(
      (root, n) => `
  import { linkResellerPage as page${n}, readSlugRedirects as read${n} } from ${JSON.stringify(join(root, "src/prices/slugs.ts"))};
  import { refreshListingEntry as refresh${n} } from ${JSON.stringify(join(root, "src/prices/listing.ts"))};
  import { twoGameAdapter as twoGame${n} } from ${JSON.stringify(join(root, "src/stores/twogame/adapter.ts"))};
  import { gmgAdapter as gmg${n} } from ${JSON.stringify(join(root, "src/stores/gmg/adapter.ts"))};
  import { GMG_REGIONS as regions${n}, gmgSliceEntry as entry${n} } from ${JSON.stringify(join(root, "src/stores/gmg/plan.ts"))};`,
    )
    .join("\n")}
  import { importStoreGames } from "./src/catalog/repository.ts";
  import gmgPage from "./test/fixtures/gmg/algolia-us-58000-60000.json";
  const versions = [${names.map((_, n) => `{ page: page${n}, read: read${n}, refresh: refresh${n}, twoGame: twoGame${n}, gmg: gmg${n}, regions: regions${n}, entry: entry${n} }`).join(", ")}];

  function metered(inner) {
    let written = {};
    let read = 0;
    const add = (sql, result) => {
      read += result.meta.rows_read;
      if (result.meta.rows_written === 0) return result;
      const table = /(?:INSERT INTO|DELETE FROM|UPDATE)\\s+(\\w+)/.exec(sql)[1];
      written[table] = (written[table] ?? 0) + result.meta.rows_written;
      return result;
    };
    const wrap = (sql, statement) => ({
      sql, statement,
      bind: (...values) => wrap(sql, statement.bind(...values)),
      run: async () => add(sql, await statement.run()),
      all: async () => add(sql, await statement.all()),
      // first() returns no meta, which would hide its rows.
      first: async (column) => {
        const [row] = add(sql, await statement.all()).results;
        return row === undefined ? null : column === undefined ? row : row[column];
      },
    });
    return {
      db: {
        prepare: (sql) => wrap(sql, inner.prepare(sql)),
        batch: async (statements) => {
          const results = await inner.batch(statements.map(({ statement }) => statement));
          return results.map((result, n) => add(statements[n].sql, result));
        },
      },
      take: () => { const taken = written; written = {}; return taken; },
      takeRead: () => { const taken = read; read = 0; return taken; },
    };
  }

  export default {
    async fetch(request, env) {
      const { version, path, renamed, daily, days, products, start } = await request.json();
      if (path === "games") {
        await importStoreGames(env["DB" + version], "steam", [
          { external_id: "4231820", name: "Castlevania: Belmont’s Curse" },
          ...[0, 10, 20, 30].flatMap((n) => [
            { external_id: String(9100000 + n), name: "Game Title " + n },
            { external_id: String(9100001 + n), name: "Game Title " + n + " Renamed" },
          ]),
        ]);
        return Response.json([]);
      }
      const code = versions[version];
      const { db, take, takeRead } = metered(env["DB" + version]);
      const out = [];
      const HOUR = 3_600_000;
      if (path === "gmg") {
        const region = code.regions[0];
        for (let hour = 0; hour < 50; hour++) {
          const outcome = await code.refresh(
            { DB: db, DATA: env["DATA" + version], REFRESH_QUEUE: { send: async () => {}, sendBatch: async () => {} } }, code.gmg,
            { kind: "price.listing", store: "gmg", region: region.code, entry: code.entry(region, 58000, 60000), sweep: "full", sweepAt: start + hour * HOUR, first: true },
            async () => new Response(JSON.stringify(gmgPage)), () => start + hour * HOUR,
          );
          if (outcome.result !== "written" && outcome.result !== "unchanged") throw new Error("GMG page: " + outcome.result);
          out.push({ hour, written: take(), rowsRead: takeRead() });
        }
        return Response.json(out);
      }
      const ids = Array.from({ length: products }, (_, n) => "ztorm-" + (900000 + n));
      let clock = start;
      let reads = 0;
      // Every tenth product has the slug of a catalog game.
      const slugOf = (id, at) => {
        const n = Number(id.slice(6)) - 900000;
        const version = renamed && n % 20 === 0 && at >= start + (30 + (daily ? Math.floor(n / daily) : 0)) * 24 * HOUR ? "-renamed" : "";
        return (n % 10 === 0 ? "game-title-" + (n % 40) : "unknown-" + n) + version + "-steam-key";
      };
      const fetchSlug = async (url) => {
        reads += 1;
        clock += 100;
        return new Response(null, { status: 308, headers: { Location: "/en-us/product/" + slugOf(url.split("/").pop(), clock) } });
      };
      for (let sweep = 0; sweep < days * 2; sweep++) {
        const hour = sweep * 12;
        // With \`daily\`, that many products join the store each day, so their 30 days end one day after another.
        const listed = daily ? Math.min(products, daily * (Math.floor(sweep / 2) + 1)) : products;
        for (let first = 0; first < listed; first += 96) {
          clock = start + hour * HOUR + first * 1000;
          const messages = [];
          const inner = { DB: db, REFRESH_QUEUE: { send: async (message) => void messages.push(message) } };
          await code.page(inner, code.twoGame, ids.slice(first, Math.min(first + 96, listed)).map((productId) => ({ productId })), clock);
          const page = take();
          reads = 0;
          for (const message of messages) await code.read(inner, code.twoGame, message, fetchSlug, () => clock);
          out.push({ hour, written: page, redirect: take(), reads, rowsRead: takeRead() });
        }
      }
      return Response.json(out);
    },
  };`;

const total = (written) => Object.values(written).reduce((a, b) => a + b, 0);
function sum(rows) {
  const all = {};
  for (const row of rows)
    for (const [table, n] of Object.entries(row)) all[table] = (all[table] ?? 0) + n;
  return all;
}
const LINKS = [
  "reseller_link_judged",
  "reseller_link_confirmed",
  "game_external_ids",
  "catalog_map_review",
];
const linksOf = (written) =>
  Object.fromEntries(Object.entries(written).filter(([table]) => LINKS.includes(table)));

let mf;
try {
  const names = ["candidate", "#337", "per-product"];
  const roots = [process.cwd()];
  for (const [n, ref] of [change, perProduct].entries()) {
    const root = join(temp, String(n));
    await mkdir(root);
    const archive = join(root, "src.tar");
    execFileSync("git", ["archive", "--output", archive, ref, "src"]);
    execFileSync("tar", ["-xf", archive, "-C", root]);
    roots.push(root);
  }
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: worker(names, roots) },
    nodePaths: [resolve("node_modules")],
    external: ["cloudflare:*", "node:*"],
    bundle: true,
    format: "esm",
    write: false,
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: names.map((_, n) => `DB${n}`),
      r2Buckets: names.map((_, n) => `DATA${n}`),
    }),
  );
  const migrations = await readD1Migrations("migrations");
  const dbs = await Promise.all(names.map((_, n) => mf.getD1Database(`DB${n}`)));
  await Promise.all(
    dbs.map(async (db) => {
      for (const { queries } of migrations) await db.batch(queries.map((sql) => db.prepare(sql)));
    }),
  );
  const run = async (body) =>
    Promise.all(
      names.map(async (_, version) => {
        const response = await mf.dispatchFetch("http://fixture/", {
          method: "POST",
          body: JSON.stringify({ version, products: PRODUCTS, start, ...body }),
        });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      }),
    );

  await run({ path: "games" });
  const burst = [
    ["first reads, days 0-9", 0, 10],
    ["cached, days 10-29", 10, 30],
    ["read again, days 30-32", 30, 33],
    ["cached, days 33-60", 33, 61],
  ];
  // Every product is read again once in days 30 to 59.
  const steady = [["one 30-day cycle, days 30-59", 30, 60]];
  for (const [path, scenario, phases] of [
    ["2Game, all listed on day 0", { days: 61 }, burst],
    ["2Game, 16 more listed each day", { days: 60, daily: 16 }, steady],
    ["2Game, 16 more each day, 5% renamed", { days: 60, daily: 16, renamed: true }, steady],
  ]) {
    for (const db of dbs) {
      await db.batch([
        ...LINKS.map((table) => db.prepare(`DELETE FROM ${table} WHERE provider = '2game'`)),
        ...["store_product_slug", "job_lease"].map((table) => db.prepare(`DELETE FROM ${table}`)),
      ]);
    }
    for (const [version, pages] of (await run({ path: "2game", ...scenario })).entries()) {
      for (const [phase, from, to] of phases) {
        const inside = pages.filter(({ hour }) => hour >= from * 24 && hour < to * 24);
        const page = sum(inside.map(({ written }) => written));
        const redirect = sum(inside.map((entry) => entry.redirect));
        const all = sum([page, redirect]);
        const quiet = inside.filter((entry) => total(entry.written) + total(entry.redirect) === 0);
        console.log(
          JSON.stringify({
            path,
            version: names[version],
            phase,
            pages: inside.length,
            pagesWithoutAWrite: quiet.length,
            redirectsRead: inside.reduce((n, { reads }) => n + reads, 0),
            rowsWritten: total(all),
            rowsRead: inside.reduce((n, { rowsRead }) => n + rowsRead, 0),
            linkRows: total(linksOf(all)),
            tables: all,
          }),
        );
      }
    }
    const linked = await dbs[0]
      .prepare("SELECT count(*) AS n FROM game_external_ids WHERE provider = '2game'")
      .first("n");
    assert.equal(linked, PRODUCTS / 10, "every tenth product must be linked");
  }
  for (const [version, pages] of (await run({ path: "gmg" })).entries()) {
    const inside = pages.filter(({ hour }) => hour >= 26);
    const written = sum(inside.map((page) => page.written));
    console.log(
      JSON.stringify({
        path: "GMG page refresh, unchanged",
        version: names[version],
        phase: "hours 26-49",
        pages: 24,
        rowsWritten: total(written),
        rowsRead: inside.reduce((n, { rowsRead }) => n + rowsRead, 0),
        linkRows: total(linksOf(written)),
        tables: written,
      }),
    );
  }
} finally {
  await mf?.dispose();
  await rm(temp, { recursive: true, force: true });
}
