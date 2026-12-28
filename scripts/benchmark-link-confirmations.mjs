// Compares the D1 rows written, and the late reads that undo a newer one, by three versions of
// publishCatalogLinks on the same synthetic reads: the checkout, #337 and the per-product
// confirmations before it. It uses only local D1.
//   node scripts/benchmark-link-confirmations.mjs [#337 ref] [per-product ref]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const [change = "278238c5", perProduct = "8512b2ee^"] = process.argv.slice(2);
const source = "src/catalog/listing-links.ts";
const HOUR = 3_600_000;
const start = Date.UTC(2026, 11, 1);
const PAGES = 10;
const GAMES = 40;
/** Confirmations expire after a day, so the second day shows the lasting cost. */
const HOURS = 49;
const MEASURED_FROM = 26;
const tables = ["judged", "review", "review", "link", "link", "count", "confirmed", "confirmed"];

function randomFrom(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const game = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** What a listing says about a product: one game, two games of the same name, or no game. */
function evidence(random) {
  const n = Math.floor(random() * GAMES);
  const kind = random();
  if (kind < 0.7) return { gameId: game(n) };
  if (kind < 0.8)
    return { title: `Twin ${n}`, candidates: [game(n), game((n + 1) % GAMES)].sort() };
  return {};
}

/** Pages in the order they are published. A late page arrives after the next read of its products, and 10% of what it says was true only then. */
function sweeps({ store, pageSize, changed = 0, late = 0, slugs = false }, seed) {
  const random = randomFrom(seed);
  const products = Array.from({ length: PAGES * pageSize }, (_, n) => ({
    id: store === "gmg" ? `synthetic-${n}-pc` : `ztorm-${900_000 + n}`,
    seen: start - Math.floor(random() * 30 * 24) * HOUR,
    ...evidence(random),
  }));
  const pages = [];
  for (let hour = 0; hour <= HOURS; hour++) {
    for (let first = 0; first < products.length; first += pageSize) {
      const readAt = start + hour * HOUR + first;
      const isLate = hour > 0 && random() < late;
      const reads = products.slice(first, first + pageSize).map((product, offset) => {
        if (hour > 0 && random() < changed) {
          products[first + offset] = { id: product.id, seen: readAt, ...evidence(random) };
        }
        const { seen, ...read } = products[first + offset];
        if (isLate && random() < 0.1) return { id: read.id, ...evidence(random), at: readAt };
        return { ...read, at: slugs ? seen : readAt };
      });
      pages.push({ deliveredAt: readAt + (isLate ? 1.5 * HOUR : 0), isLate, hour, reads });
    }
  }
  pages.sort((a, b) => a.deliveredAt - b.deliveredAt);
  // The newest read of each product decides, whatever order the reads arrive in.
  const newest = new Map();
  for (const page of pages) {
    for (const read of page.reads) {
      if (!(newest.get(read.id)?.at > read.at)) newest.set(read.id, read);
    }
    page.expected = page.reads.map(({ id }) => {
      const { gameId = null, title = null } = newest.get(id);
      return { id, gameId, title };
    });
  }
  return pages;
}

const temp = await mkdtemp(join(tmpdir(), "link-confirmations-"));
let mf;
try {
  const files = { candidate: resolve(source) };
  for (const [name, ref] of Object.entries({ "#337": change, "per-product": perProduct })) {
    files[name] = join(temp, `${name.replace("#", "pr")}.ts`);
    await writeFile(files[name], execFileSync("git", ["show", `${ref}:${source}`]));
  }
  const names = Object.keys(files);
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `${names
        .map(
          (name, n) =>
            `import { publishCatalogLinks as publish${n} } from ${JSON.stringify(files[name])};`,
        )
        .join("\n")}
        const versions = [${names.map((_, n) => `publish${n}`).join(", ")}];
        export default {
          async fetch(request, env) {
            const { version, store, pages } = await request.json();
            const inner = env["DB" + version];
            const out = [];
            for (const { reads, expected } of pages) {
              const at = new Map(reads.map((read) => [read.id, read.at]));
              const resolution = {
                mapped: new Map(reads.flatMap(({ id, gameId }) => gameId ? [[id, { gameId, method: "title" }]] : [])),
                ambiguous: new Map(reads.flatMap(({ id, title, candidates }) => title ? [[id, { title, candidates }]] : [])),
              };
              let metas;
              const db = {
                prepare: inner.prepare.bind(inner),
                async batch(statements) {
                  const results = await inner.batch(statements);
                  metas = results.map(({ meta }) => [meta.rows_written, meta.rows_read, meta.duration]);
                  return results;
                },
              };
              await versions[version](db, store, reads.map(({ id }) => id), resolution, (id) => at.get(id));
              const wrong = await inner.prepare(\`SELECT count(*) AS n FROM json_each(?2) AS want
                LEFT JOIN game_external_ids AS link ON link.provider = ?1 AND link.external_id = want.value->>'id'
                LEFT JOIN catalog_map_review AS review ON review.provider = ?1 AND review.external_id = want.value->>'id'
                WHERE link.game_id IS NOT want.value->>'gameId' OR review.title IS NOT want.value->>'title'\`)
                .bind(store, JSON.stringify(expected)).first("n");
              out.push({ metas, wrong });
            }
            return Response.json(out);
          },
        };`,
    },
    bundle: true,
    format: "esm",
    write: false,
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      d1Databases: names.map((_, n) => `DB${n}`),
    }),
  );
  const migrations = await readD1Migrations("migrations");
  const dbs = await Promise.all(names.map((_, n) => mf.getD1Database(`DB${n}`)));
  for (const db of dbs) {
    for (const { queries } of migrations) await db.batch(queries.map((sql) => db.prepare(sql)));
    const columns = await db
      .prepare(
        "SELECT name, type, \"notnull\" AS needed, dflt_value AS preset FROM pragma_table_info('games')",
      )
      .all();
    const needed = columns.results.filter((column) => column.needed && column.preset === null);
    for (let n = 0; n < GAMES; n++) {
      const value = ({ name, type }) =>
        name === "id"
          ? game(n)
          : type === "INTEGER"
            ? n
            : name.includes("metadata")
              ? "{}"
              : name === "display_source"
                ? "steam"
                : `game-${n}`;
      await db
        .prepare(
          `INSERT INTO games (${needed.map(({ name }) => name).join()}) VALUES (${needed.map(() => "?").join()})`,
        )
        .bind(...needed.map(value))
        .run();
    }
  }

  const scenarios = [
    ...[24, 96, 400].map((pageSize) => ({
      name: `unchanged, ${pageSize} a page`,
      store: "gmg",
      pageSize,
    })),
    { name: "1% changed", store: "gmg", pageSize: 96, changed: 0.01 },
    { name: "1% changed, 5% of pages late", store: "gmg", pageSize: 96, changed: 0.01, late: 0.05 },
    { name: "2Game slugs, unchanged", store: "2game", pageSize: 96, slugs: true },
    {
      name: "2Game slugs, 1% renamed, 5% of pages late",
      store: "2game",
      pageSize: 96,
      changed: 0.01,
      late: 0.05,
      slugs: true,
    },
  ];
  const cleared = [
    "game_external_ids",
    "catalog_map_review",
    "reseller_link_judged",
    "reseller_link_confirmed",
  ];
  for (const [index, { name, ...scenario }] of scenarios.entries()) {
    const pages = sweeps(scenario, index + 1);
    const outcomes = await Promise.all(
      dbs.map(async (db, version) => {
        await db.batch(cleared.map((table) => db.prepare(`DELETE FROM ${table}`)));
        const response = await mf.dispatchFetch("http://fixture/", {
          method: "POST",
          body: JSON.stringify({ version, store: scenario.store, pages }),
        });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      }),
    );
    for (const [version, outcome] of outcomes.entries()) {
      assert.equal(outcome.length, pages.length);
      const written = { judged: 0, review: 0, link: 0, count: 0, confirmed: 0 };
      const measured = outcome.filter((_, page) => pages[page].hour >= MEASURED_FROM);
      let rowsRead = 0;
      for (const { metas } of measured) {
        for (const [statement, [rows, read]] of metas.entries()) {
          written[tables[statement]] += rows;
          rowsRead += read;
        }
      }
      const sqlMs = measured
        .map(({ metas }) => metas.reduce((total, [, , ms]) => total + ms, 0))
        .sort((a, b) => a - b);
      const undone = outcome.reduce(
        (total, { wrong }, page) => total + (pages[page].isLate ? wrong : 0),
        0,
      );
      const wrong = outcome.reduce((total, page) => total + page.wrong, 0);
      console.log(
        JSON.stringify({
          scenario: name,
          version: names[version],
          measuredPages: measured.length,
          rowsWritten: Object.values(written).reduce((a, b) => a + b),
          written,
          allPages: pages.length,
          latePages: pages.filter(({ isLate }) => isLate).length,
          undoneByLatePages: undone,
          wrongAfterAnyPage: wrong,
          rowsReadPerBatch: Math.round(rowsRead / measured.length),
          sqlMsP50: sqlMs[Math.floor(sqlMs.length / 2)],
          sqlMsMax: sqlMs.at(-1),
        }),
      );
      if (names[version] === "candidate")
        assert.equal(wrong, 0, `${name}: the newest read must win`);
    }
  }

  // A large store: a day of 4,800 confirmed batches of 96, read by a current, a slow and a day-old page.
  const now = start + 24 * HOUR;
  const reads = Array.from({ length: 96 }, (_, n) => ({
    id: `synthetic-${n}-pc`,
    gameId: game(1),
  }));
  await dbs[0].batch(cleared.map((table) => dbs[0].prepare(`DELETE FROM ${table}`)));
  await dbs[0]
    .prepare(`WITH RECURSIVE batch(n) AS (VALUES (0) UNION ALL SELECT n + 1 FROM batch WHERE n < 4799),
      product(n) AS (VALUES (0) UNION ALL SELECT n + 1 FROM product WHERE n < 95)
      INSERT INTO reseller_link_confirmed (provider, confirmed_at, first_id, products)
      SELECT 'gmg', ?1 - batch.n * 18000, 'other', json_group_object('other-' || batch.n % 200 || '-' || product.n || '-pc', ?1 - batch.n * 18000)
      FROM batch CROSS JOIN product GROUP BY batch.n`)
    .bind(now)
    .run();
  for (const [age, at] of [
    ["current", now + 1],
    ["15 minutes late", now - HOUR / 4],
    ["23 hours late", now - 23 * HOUR],
  ]) {
    const page = { reads: reads.map((read) => ({ ...read, at })), expected: [] };
    const response = await mf.dispatchFetch("http://fixture/", {
      method: "POST",
      body: JSON.stringify({ version: 0, store: "gmg", pages: [page, page, page] }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const runs = (await response.json()).map(({ metas }) =>
      metas.reduce(([read, ms], meta) => [read + meta[1], ms + meta[2]], [0, 0]),
    );
    console.log(
      JSON.stringify({ largeStore: age, rowsRead: runs[0][0], sqlMs: runs.map(([, ms]) => ms) }),
    );
  }
} finally {
  await mf?.dispose();
  await rm(temp, { recursive: true, force: true });
}
