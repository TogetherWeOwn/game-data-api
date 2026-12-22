#!/usr/bin/env node
// How fast, and how right, catalog matching is, for #386. Runs in workerd with local D1.
// Synthetic data only, no network.
//
//   node scripts/benchmark-catalog-match.mjs prepare  --seed 1
//   node scripts/benchmark-catalog-match.mjs identity --seed 1 --out identity.jsonl
//   node scripts/benchmark-catalog-match.mjs labels   --out labels.jsonl
//   node scripts/benchmark-catalog-match.mjs run      --seed 1 --out timings.jsonl
//   node scripts/benchmark-catalog-match.mjs run      --seed 1 --out free.jsonl --part warm --options base,control,free
//   node scripts/benchmark-catalog-match.mjs costs    --seed 1 --out costs.jsonl
//   node scripts/benchmark-catalog-match.mjs rollback --seed 1 --out rollback.jsonl
//   node scripts/benchmark-catalog-match.mjs report   --in timings-1.jsonl,timings-2.jsonl
//
// `control` is a second copy of base. Its distance from base is the noise. Cold is the first page in a
// new workerd with none of the database in the page cache. For the warm part the options have a
// workerd each and take turns request by request, so a change in the speed of the host reaches them
// all. CPU is the time of every thread of a workerd, so it holds the Worker and SQLite together.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { buildWorld, hintOf, judge, PAGES, productOf } from "./catalog-match-world.mjs";

const root = resolve(import.meta.dirname, "..");
const [command, ...argv] = process.argv.slice(2);
const take = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? fallback : argv[at + 1];
};
const seed = Number(take("seed", "1"));
const size = Number(take("size", "70000"));
const work = resolve(take("work", join(root, ".wrangler/catalog-match")));
const RUN = take("options", "base,control,batch,batch-index,memory").split(",");
export const PAGE_NAMES = Object.keys(PAGES);

const MATCHER = "src/stores/catalog-map.ts";
const PROTOTYPES = "scripts/catalog-match-prototypes.mjs";
/**
 * The matcher each option runs, and the change it makes to the database. `floor`, `trip` and `free`
 * are no matchers. The first two are the least a design can do that looks a page up in D1, or asks D1
 * anything. `free` has the answers already, so it shows what is left when matching costs nothing.
 */
export const OPTIONS = {
  base: { matcher: MATCHER },
  control: { matcher: MATCHER },
  batch: { matcher: PROTOTYPES },
  "batch-index": {
    matcher: PROTOTYPES,
    sql: `CREATE INDEX games_match ON games(search_name, merged_into, id);
      DROP INDEX games_search_name_all`,
    undo: `CREATE INDEX games_search_name_all ON games(search_name);
      DROP INDEX games_match`,
  },
  memory: {
    matcher: PROTOTYPES,
    sql: `CREATE TABLE catalog_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
      INSERT INTO catalog_version VALUES (1, 1)`,
    undo: "DROP TABLE catalog_version",
  },
  floor: {
    matcher: MATCHER,
    op: "floor",
    sql: "CREATE INDEX floor_names ON games(search_name, id)",
  },
  trip: { matcher: MATCHER, op: "trip" },
  free: { matcher: "scripts/catalog-match-free.mjs" },
};
const opOf = (option) => OPTIONS[option].op ?? "match";

// -------------------------------------------------------------------------------------- database

function schema(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = OFF");
  for (const name of readdirSync(join(root, "migrations")).sort())
    db.exec(readFileSync(join(root, "migrations", name), "utf8"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

const LONG = `The Chronicle of an Uncommonly Long Journey Across Seven Frozen Kingdoms`;
/** Records merged over several steps, in a loop, and past the 32-step limit, and names at the slug limit. */
export const SPECIAL = [
  { external_id: "900001", name: "Chain Start" },
  { external_id: "900002", name: "Chain Middle" },
  { external_id: "900003", name: "Chain End" },
  { external_id: "900004", name: "Loop One" },
  { external_id: "900005", name: "Loop Two" },
  ...Array.from({ length: 35 }, (_, n) => ({
    external_id: String(900_100 + n),
    name: `Long Chain ${n}`,
  })),
  { external_id: "900201", name: LONG },
  { external_id: "900202", name: `${LONG} Original Soundtrack` },
  { external_id: "900203", name: `${LONG.slice(0, 71)} Demo` },
  { external_id: "900204", name: "Game Shop Story" },
  { external_id: "900205", name: "霧の王国" },
];
const MERGES = [
  ["900001", "900002"],
  ["900002", "900003"],
  ["900004", "900005"],
  ["900005", "900004"],
  ...Array.from({ length: 34 }, (_, n) => [String(900_100 + n), String(900_101 + n)]),
];

export async function importWorld(send, { steam, gog, igdb }, special = SPECIAL) {
  let seeded = 1;
  const load = async (source, rows, step) => {
    for (let at = 0; at < rows.length; at += step) {
      const body = { op: "import", source, rows: rows.slice(at, at + step), seeded, observedAt: 1 };
      seeded = Number((await send(body)).text);
    }
  };
  await load("steam", [...special, ...steam], 1000);
  await load("gog", gog, 1000);
  await load("igdb", igdb, 500);
  if (special.length > 0)
    for (const [from, into] of MERGES)
      await send({
        op: "sql",
        sql: `UPDATE games SET merged_into = (SELECT game_id FROM game_external_ids WHERE provider = 'steam' AND external_id = ?2)
        WHERE id = (SELECT game_id FROM game_external_ids WHERE provider = 'steam' AND external_id = ?1)`,
        args: [from, into],
      });
}

const file = (name) => join(work, `${name}-${seed}-${size}.sqlite`);

async function prepare() {
  mkdirSync(work, { recursive: true });
  for (const name of readdirSync(work))
    if (name.includes(`-${seed}-${size}.sqlite`)) rmSync(join(work, name));
  schema(file("empty"));
  const world = buildWorld({ seed, size });
  const worker = await start("base", { from: file("empty"), keep: file("base") });
  const began = Date.now();
  await importWorld(worker.send, world);
  await worker.stop();
  rmSync(file("empty"));
  for (const [name, { sql }] of Object.entries(OPTIONS)) {
    if (!sql) continue;
    copyFileSync(file("base"), file(name));
    const db = new DatabaseSync(file(name));
    db.exec(sql);
    db.close();
  }
  const db = new DatabaseSync(file("base"), { readOnly: true });
  const count = (sql) => Object.values(db.prepare(sql).get())[0];
  emit({
    seed,
    size,
    result: "catalog",
    importMs: Date.now() - began,
    games: count("SELECT count(*) FROM games"),
    merged: count("SELECT count(*) FROM games WHERE merged_into IS NOT NULL"),
    ids: count("SELECT count(*) FROM game_external_ids"),
    bytes: statSync(file("base")).size,
  });
  db.close();
}

// ---------------------------------------------------------------------------------------- worker

/** esbuild bundles the real linkers. Only their import of the matcher changes with the option. */
export async function bundle(option) {
  const target = join(root, OPTIONS[option].matcher);
  const { outputFiles } = await build({
    entryPoints: [join(root, "scripts/catalog-match-worker.mjs")],
    write: false,
    bundle: true,
    format: "esm",
    platform: "neutral",
    logLevel: "error",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    external: ["cloudflare:*", "node:*"],
    define: { OPTION: JSON.stringify(option) },
    plugins: [
      {
        name: "matcher",
        setup(builder) {
          builder.onResolve({ filter: /^matcher$/ }, () => ({ path: target }));
          builder.onResolve({ filter: /stores\/catalog-map$/ }, ({ importer }) =>
            /src\/catalog\/(storelinks|resellerlinks)\.ts$/.test(importer)
              ? { path: target }
              : undefined,
          );
        },
      },
    ],
  });
  return outputFiles[0].text;
}

const workerPids = () =>
  execFileSync("ps", ["-o", "pid=,comm=", "--ppid", String(process.pid)], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes("workerd"))
    .map((line) => Number.parseInt(line, 10));

const bundles = new Map();
let d1File;
/** One workerd with its own copy of a database. `keep` saves the database when it stops. */
export async function start(option, { from = file("base"), keep, cold = false } = {}) {
  if (!bundles.has(option)) bundles.set(option, await bundle(option));
  mkdirSync(work, { recursive: true });
  const dir = mkdtempSync(join(work, "run-"));
  const before = workerPids();
  const options = () =>
    convertV4MiniflareOptions({
      workers: [
        {
          name: "bench",
          compatibilityDate: "2026-11-29",
          compatibilityFlags: ["global_fetch_strictly_public"],
          modules: true,
          script: bundles.get(option),
          d1Databases: { DB: "bench" },
          outboundService: () => new Response("refused by the benchmark", { status: 503 }),
          unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }],
        },
      ],
      host: "127.0.0.1",
      port: 0,
      resourcePersistencePath: dir,
      handleRuntimeStdio: (stdout, stderr) => {
        stdout.resume();
        stderr.pipe(process.stderr);
      },
    });
  // D1 names its file by a hash, so let it make an empty one once and learn the name.
  if (d1File === undefined) {
    const empty = new Miniflare(options());
    await (await empty.getD1Database("DB")).prepare("CREATE TABLE t (a)").run();
    await empty.dispose();
    const made = readdirSync(dir, { recursive: true }).filter((name) =>
      /[0-9a-f]{64}\.sqlite$/.test(name),
    );
    assert.equal(made.length, 1, "expected one D1 file");
    [d1File] = made;
  }
  const path = join(dir, d1File);
  mkdirSync(dirname(path), { recursive: true });
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  copyFileSync(from, path);
  if (cold) {
    execFileSync("sync", [path]);
    execFileSync("dd", [`if=${path}`, "iflag=nocache", "count=0", "status=none"]);
  }
  const mf = new Miniflare(options());
  await mf.ready;
  const pids = workerPids().filter((pid) => !before.includes(pid));
  assert.equal(pids.length, 1, "expected one new workerd process");
  const url = await mf.unsafeGetDirectURL("bench");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const send = (body) =>
    new Promise((done, fail) => {
      const text = JSON.stringify(body);
      const started = process.hrtime.bigint();
      const request = http.request(url, { agent, method: "POST" }, (response) => {
        const parts = [];
        response.on("data", (part) => parts.push(part));
        response.on("error", fail);
        response.on("end", () => {
          const ms = Number(process.hrtime.bigint() - started) / 1e6;
          const answer = Buffer.concat(parts).toString();
          if (response.statusCode !== 200)
            fail(new Error(`${option} ${body.op}: ${response.statusCode} ${answer.slice(0, 600)}`));
          else done({ ms, text: answer, counts: JSON.parse(response.headers["x-counts"]) });
        });
      });
      request.on("error", fail);
      request.end(text);
    });
  const stop = async () => {
    agent.destroy();
    await mf.dispose();
    if (keep) {
      const db = new DatabaseSync(path);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
      db.close();
      copyFileSync(path, keep);
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { send, stop, pid: pids[0], path };
}

/** Milliseconds every thread of the process has spent on a CPU. */
const cpu = (pid) =>
  readdirSync(`/proc/${pid}/task`).reduce(
    (sum, task) =>
      sum + Number(readFileSync(`/proc/${pid}/task/${task}/schedstat`, "utf8").split(" ")[0]) / 1e6,
    0,
  );
const memory = (pid) =>
  Number(/^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) * 1024;

// ------------------------------------------------------------------------------------------ data

const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const percentile = (values, share) =>
  values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(values.length * share) - 1)];
const rotate = (items, by) => items.map((_, n) => items[(n + by) % items.length]);
const sum = (values) => values.reduce((total, value) => total + value, 0);

function emit(line) {
  const text = JSON.stringify(line, (_, value) =>
    typeof value === "number" && !Number.isInteger(value) ? Number(value.toFixed(4)) : value,
  );
  console.log(text);
  if (take("out")) appendFileSync(take("out"), `${text}\n`);
}

/** `each` pages of every kind, with the listings and their labels. */
function pagesOf(world, each) {
  return PAGE_NAMES.flatMap((name) =>
    Array.from({ length: each }, (_, index) => {
      const listings = world.page(name, index);
      const { linker } = PAGES[name];
      return {
        name,
        listings,
        linker,
        provider: linker === "store" ? "fanatical" : "gmg",
        items: listings.map(linker === "store" ? productOf : hintOf),
      };
    }),
  );
}
const sent = (pages) => pages.map(({ linker, provider, items }) => ({ linker, provider, items }));

// --------------------------------------------------------------------------------------- timings

const DELAYS = { 0: 5, 5: 2, 40: 1 };
const PER_KIND = 8;

async function coldTimes(option, pages, delay) {
  const worker = await start(option, { from: databaseOf(option), cold: true });
  try {
    await worker.send({ op: "pages", pages: sent(pages) });
    const spent = cpu(worker.pid);
    const first = await worker.send({ op: opOf(option), n: 0, delay });
    return { ms: first.ms, cpuMs: cpu(worker.pid) - spent, counts: first.counts };
  } finally {
    await worker.stop();
  }
}

const databaseOf = (option) => (existsSync(file(option)) ? file(option) : file("base"));

async function run() {
  const world = buildWorld({ seed, size });
  const pages = pagesOf(world, PER_KIND);
  const order = rotate([...RUN, "floor", "trip"], seed);
  let turn = 0;
  for (const name of take("part") === "warm" ? [] : rotate(PAGE_NAMES, seed)) {
    const one = pages.filter((page) => page.name === name).slice(seed % PER_KIND);
    for (const delay of Object.keys(DELAYS).map(Number))
      for (const option of rotate(order, turn++)) {
        const { ms, cpuMs, counts } = await coldTimes(option, one, delay);
        emit({ seed, size, result: "cold", page: name, option, delay, ms, cpuMs, ...counts });
      }
  }
  const workers = {};
  try {
    for (const option of order) {
      workers[option] = await start(option, { from: databaseOf(option) });
      await workers[option].send({ op: "pages", pages: sent(pages) });
    }
    for (const [n] of pages.entries())
      for (const option of order)
        for (let again = 0; again < 3; again++) await workers[option].send({ op: opOf(option), n });
    for (const [delay, passes] of Object.entries(DELAYS)) {
      const taken = {};
      const seen = {};
      for (let pass = 0; pass < passes; pass++)
        for (const [n, { name }] of pages.entries()) {
          for (const option of rotate(order, turn++)) {
            const { send, pid } = workers[option];
            const spent = cpu(pid);
            const { ms, counts } = await send({ op: opOf(option), n, delay: Number(delay) });
            const entry = ((taken[name] ??= {})[option] ??= { ms: [], cpu: [] });
            entry.ms.push(ms);
            entry.cpu.push(cpu(pid) - spent);
            ((seen[name] ??= {})[option] ??= []).push(counts);
          }
        }
      for (const name of PAGE_NAMES)
        for (const option of order) {
          const { ms, cpu: spent } = taken[name][option];
          const mean = (key) => sum(seen[name][option].map((counts) => counts[key])) / ms.length;
          emit({
            seed,
            size,
            result: "warm",
            page: name,
            option,
            delay: Number(delay),
            requests: ms.length,
            p50: median(ms),
            p95: percentile(ms, 0.95),
            max: Math.max(...ms),
            cpuMs: sum(spent) / ms.length,
            trips: mean("trips"),
            statements: mean("statements"),
            read: mean("read"),
            sqlMs: mean("sqlMs"),
            ms,
          });
        }
    }
    for (const option of order) {
      const empty = [];
      for (let n = 0; n < 200; n++) empty.push((await workers[option].send({ op: "ping" })).ms);
      emit({
        seed,
        size,
        result: "empty",
        option,
        ping: median(empty),
        rss: memory(workers[option].pid),
      });
    }
  } finally {
    for (const worker of Object.values(workers)) await worker.stop();
  }
}

// -------------------------------------------------------------------------------------- identity

const TESTED = RUN.filter((option) => option !== "control");
const parse = (text) => text.split("\n").flatMap((line) => (line ? JSON.parse(line) : []));

/** The catalog references (`igdb:12`, `steam:40`) of every game, and of the records merged into it. */
function references(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const refs = new Map();
  for (const { game_id: game, ref } of db
    .prepare(
      "SELECT game_id, provider || ':' || external_id AS ref FROM game_external_ids WHERE provider IN ('igdb', 'steam', 'gog')",
    )
    .all())
    refs.set(game, [...(refs.get(game) ?? []), ref]);
  const merged = new Map(
    db
      .prepare("SELECT id, merged_into FROM games WHERE merged_into IS NOT NULL")
      .all()
      .map((row) => [row.id, row.merged_into]),
  );
  for (const record of merged.keys()) {
    let game = record;
    for (let hops = 0; hops < 40 && merged.has(game); hops++) game = merged.get(game);
    refs.set(record, refs.get(game) ?? []);
  }
  db.close();
  return refs;
}

/** Hints no store page has: several per product, clashing ids, loops, long names, odd platforms. */
function oddHints(world, count) {
  const { rng, games } = world;
  const title = () => {
    const game = rng.pick(games);
    return rng.pick([
      () => game.name,
      () => game.name.toUpperCase(),
      () => `${game.name} ${rng.pick(["Deluxe Edition", "GOTY", "Remastered", "(PC)", "+", "™"])}`,
      () => game.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      () => rng.pick(SPECIAL).name,
      () => `${rng.pick(SPECIAL).name} - Gold Edition`,
      () => "game-shop-story",
      () => rng.pick(["", " ", "™", "?", "霧の王国 GOTY", LONG.slice(0, 72), `${LONG}!`]),
    ])();
  };
  return Array.from({ length: count }, (_, n) =>
    Array.from({ length: 1 + rng.below(3) }, () => ({
      productId: `odd-${n}`,
      ...(rng.chance(0.3) && {
        steamAppId: rng.pick([rng.pick(games).steam, rng.pick(SPECIAL).external_id, "77"]) ?? "78",
      }),
      ...(rng.chance(0.15) && {
        igdbId: rng.pick([rng.pick(world.igdb).external_id, "79"]),
      }),
      ...(rng.chance(0.85) && { title: title() }),
      ...(rng.chance(0.3) && { exactTitle: true }),
      ...(rng.chance(0.3) && {
        edition: rng.pick(["Deluxe Edition", "Definitive Edition", "Explorer Edition", "Gold"]),
      }),
    })),
  ).flat();
}

const tally = (counts, group, verdict) => {
  const row = (counts[group] ??= { right: 0, false: 0, missed: 0, held: 0 });
  row[verdict]++;
};
const totals = (counts) =>
  Object.fromEntries(
    ["right", "false", "missed", "held"].map((key) => [
      key,
      sum(Object.values(counts).map((row) => row[key])),
    ]),
  );

/** The rows a link leaves behind, as every reader of the catalog sees them. */
const LINKS = `SELECT 'link' AS kind, provider, external_id, game_id, NULL AS title, NULL AS candidates
    FROM game_external_ids WHERE provider IN ('gmg', 'fanatical')
  UNION ALL SELECT 'review', provider, external_id, NULL, title, candidates FROM catalog_map_review
  ORDER BY 1, 2, 3`;

async function identity() {
  const world = buildWorld({ seed, size });
  const pages = pagesOf(world, Number(take("pages", "20")));
  const refs = references(file("base"));
  const workers = {};
  try {
    for (const option of TESTED) {
      workers[option] = await start(option, { from: databaseOf(option) });
      await workers[option].send({ op: "pages", pages: sent(pages) });
    }
    const everyone = (body) => Promise.all(TESTED.map((option) => workers[option].send(body)));
    const different = Object.fromEntries(TESTED.map((option) => [option, 0]));
    const counts = Object.fromEntries(TESTED.map((option) => [option, {}]));
    let listings = 0;
    for (const [n, page] of pages.entries()) {
      const answers = (await everyone({ op: "answer", n })).map(({ text }) => text);
      listings += page.listings.length;
      for (const [k, option] of TESTED.entries()) {
        const rows = new Map(parse(answers[k]).map((row) => [row.id, row]));
        const first = new Map(parse(answers[0]).map((row) => [row.id, row]));
        for (const listing of page.listings) {
          const row = rows.get(listing.productId);
          if (JSON.stringify(row) !== JSON.stringify(first.get(listing.productId)))
            different[option]++;
          tally(
            counts[option],
            listing.group,
            judge(listing, row.gameId ? refs.get(row.gameId) : []),
          );
        }
      }
    }
    emit({ seed, size, result: "pages", listings, different, counts });

    const odd = { products: 0, different: Object.fromEntries(TESTED.map((name) => [name, 0])) };
    const methods = {};
    for (let round = 0; round < 40; round++) {
      const hints = oddHints(world, 200);
      const platform = round % 4 === 3 ? "mac" : "pc";
      const [first, ...rest] = (await everyone({ op: "resolve", hints, platform })).map(
        ({ text }) => JSON.parse(text),
      );
      odd.products += 200;
      for (const [, { method }] of first.mapped) methods[method] = (methods[method] ?? 0) + 1;
      methods.ambiguous = (methods.ambiguous ?? 0) + first.ambiguous.length;
      for (const [k, answer] of rest.entries()) {
        const rows = (list) => new Map(list.map(([id, value]) => [id, JSON.stringify(value)]));
        for (const kind of ["mapped", "ambiguous"]) {
          const [a, b] = [rows(first[kind]), rows(answer[kind])];
          for (const id of new Set([...a.keys(), ...b.keys()]))
            if (a.get(id) !== b.get(id)) odd.different[TESTED[k + 1]]++;
        }
      }
    }
    emit({ seed, size, result: "odd hints", ...odd, methods });

    // A failed read must reject and publish nothing. Each round trip fails once.
    const failed = {};
    for (const option of TESTED) {
      const { send } = workers[option];
      const n = pages.findIndex((page) => page.name === "hard");
      await send({ op: "forget" });
      const before = (await send({ op: "sql", sql: LINKS })).text;
      let rejected = 0;
      for (let failAt = 1; ; failAt++) {
        await send({ op: "forget" });
        const outcome = await send({ op: "link", n, at: 1, failAt }).then(
          () => "linked",
          (error) => (String(error).includes("injected") ? "rejected" : String(error)),
        );
        if (outcome === "linked") break;
        assert.equal(outcome, "rejected", option);
        rejected++;
        assert.equal((await send({ op: "sql", sql: LINKS })).text, before, `${option} published`);
      }
      failed[option] = rejected;
    }
    emit({ seed, size, result: "failed reads", rejected: failed });

    // The catalog changes under a running Worker: new names, and new games that take an old name.
    const linked = pages.filter((page) => page.name !== "small").slice(0, 60);
    const at = (page) => pages.indexOf(page);
    for (const page of linked) await everyone({ op: "link", n: at(page), at: 10 });
    const used = new Set(linked.flatMap((page) => page.listings.flatMap(({ means }) => means)));
    const touched = world.igdb.filter((row) => used.has(`igdb:${row.external_id}`)).slice(0, 400);
    const rows = touched.flatMap((row, n) =>
      n % 2
        ? [{ ...row, name: `${row.name} Renamed` }]
        : [{ ...row, external_id: `9${row.external_id}0`, external_ids: [] }],
    );
    const old = (await everyone({ op: "sql", sql: LINKS }))[0].text;
    await everyone({ op: "import", source: "igdb", rows, seeded: 9_000_000, observedAt: 2 });
    for (const page of linked) await everyone({ op: "link", n: at(page), at: 20 });
    const after = (await everyone({ op: "sql", sql: LINKS })).map(({ text }) => text);
    const [a, b] = [
      new Set(JSON.parse(old).map((row) => JSON.stringify(row))),
      JSON.parse(after[0]),
    ];
    emit({
      seed,
      size,
      result: "changed catalog",
      changed: rows.length,
      rows: b.length,
      moved: b.filter((row) => !a.has(JSON.stringify(row))).length,
      same: Object.fromEntries(TESTED.map((option, k) => [option, after[k] === after[0]])),
    });
  } finally {
    for (const worker of Object.values(workers)) await worker.stop();
  }
}

/** The cases labeled by hand, against a small catalog made by the real importers. */
export async function labels({ options = TESTED, write = emit } = {}) {
  const { igdb, stores, cases } = JSON.parse(
    readFileSync(join(root, "docs/evidence/catalog-match/labels.json"), "utf8"),
  );
  const named = new Map(stores.map((row) => [`${row.provider}:${row.id}`, row.name]));
  const own = (provider) => [
    ...igdb.flatMap((game) =>
      game[provider]
        ? {
            external_id: game[provider],
            name: named.get(`${provider}:${game[provider]}`) ?? game.name,
          }
        : [],
    ),
    ...stores.flatMap((row) =>
      row.provider === provider && !igdb.some((game) => game[provider] === row.id)
        ? { external_id: row.id, name: row.name }
        : [],
    ),
  ];
  const catalog = {
    steam: own("steam"),
    gog: own("gog"),
    igdb: igdb.map(({ id, name, released, platforms, steam, gog }) => ({
      external_id: id,
      name,
      metadata: { first_release_date: Date.UTC(released, 5) / 1000, genres: [], platforms },
      external_ids: [
        ...(steam ? [{ provider: "steam", external_id: steam }] : []),
        ...(gog ? [{ provider: "gog", external_id: gog }] : []),
      ],
    })),
  };
  mkdirSync(work, { recursive: true });
  const empty = join(work, `labels-${process.pid}.sqlite`);
  const results = {};
  try {
    for (const option of options) {
      rmSync(empty, { force: true });
      schema(empty);
      if (OPTIONS[option].sql) {
        const db = new DatabaseSync(empty);
        db.exec(OPTIONS[option].sql);
        db.close();
      }
      const worker = await start(option, { from: empty });
      try {
        await importWorld(worker.send, catalog, []);
        const refs = new Map();
        for (const { game_id: game, ref } of JSON.parse(
          (
            await worker.send({
              op: "sql",
              sql: "SELECT game_id, provider || ':' || external_id AS ref FROM game_external_ids",
            })
          ).text,
        ))
          refs.set(game, [...(refs.get(game) ?? []), ref].sort());
        const answers = {};
        for (const platform of ["pc", "mac"]) {
          const hints = cases
            .filter((one) => one.store === platform)
            .flatMap((one) =>
              one.listing.map((listing) => hintOf({ ...listing, productId: one.id })),
            );
          const found = JSON.parse((await worker.send({ op: "resolve", hints, platform })).text);
          for (const [id, { gameId, method }] of found.mapped)
            answers[id] = { game: refs.get(gameId), method };
          for (const [id, { title, candidates }] of found.ambiguous)
            answers[id] = { title, candidates: candidates.map((game) => refs.get(game)[0]).sort() };
        }
        const counts = {};
        const wrong = [];
        for (const one of cases) {
          const verdict = judge(one, answers[one.id]?.game ?? []);
          tally(counts, one.group, verdict);
          if (verdict === "false" || verdict === "missed")
            wrong.push({ id: one.id, verdict, answer: answers[one.id] ?? null });
        }
        results[option] = { answers, counts, wrong };
        write({ result: "labels", option, cases: cases.length, ...totals(counts), counts, wrong });
      } finally {
        await worker.stop();
      }
    }
  } finally {
    rmSync(empty, { force: true });
  }
  for (const option of options)
    assert.deepEqual(results[option].answers, results[options[0]].answers, option);
  return results;
}

// ----------------------------------------------------------------------------------------- costs

/** What the options cost outside the match: the whole link, catalog imports, memory and bytes. */
async function costs() {
  const world = buildWorld({ seed, size });
  const pages = pagesOf(world, 4);
  const workers = {};
  const order = rotate(RUN, seed);
  let turn = 0;
  let clock = 10;
  const taken = {};
  const each = async (work_, body) => {
    clock++;
    for (const option of rotate(order, turn++)) {
      const { send, pid } = workers[option];
      const spent = cpu(pid);
      const { ms, counts } = await send({ ...body, at: clock });
      const list = ((taken[work_] ??= {})[option] ??= []);
      list.push({ ms, cpuMs: cpu(pid) - spent, ...counts });
    }
  };
  try {
    for (const option of order) {
      workers[option] = await start(option, { from: databaseOf(option) });
      await workers[option].send({ op: "pages", pages: sent(pages) });
      for (const n of pages.keys()) await workers[option].send({ op: "match", n });
    }
    for (const n of pages.keys()) await each("first link", { op: "link", n });
    for (let pass = 0; pass < 4; pass++)
      for (const n of pages.keys()) await each("unchanged link", { op: "link", n });
    const rss = Object.fromEntries(order.map((option) => [option, memory(workers[option].pid)]));
    const importPage = async (n, change, name) => {
      const rows = world.igdb.slice(n * 500, (n + 1) * 500).map(change);
      await each(name, { op: "import", source: "igdb", rows, observedAt: 2 + n });
    };
    const dated = (row) => ({
      ...row,
      metadata: { ...row.metadata, first_release_date: row.metadata.first_release_date + 86_400 },
    });
    for (let n = 0; n < 8; n++) {
      await importPage(
        n,
        (row, k) =>
          k % 10 === 0 ? { ...dated(row), name: `${row.name} Renamed` } : k % 2 ? dated(row) : row,
        "import, half changed",
      );
      await each("link after an import", { op: "link", n: n % pages.length });
    }
    for (const option of order)
      for (const [name, list] of Object.entries(taken).map(([key, value]) => [
        key,
        value[option],
      ])) {
        const mean = (key) => sum(list.map((entry) => entry[key])) / list.length;
        emit({
          seed,
          size,
          result: "cost",
          work: name,
          option,
          requests: list.length,
          p50: median(list.map(({ ms }) => ms)),
          p95: percentile(
            list.map(({ ms }) => ms),
            0.95,
          ),
          cpuMs: mean("cpuMs"),
          trips: mean("trips"),
          read: mean("read"),
          written: mean("written"),
        });
      }
    for (const option of order)
      emit({
        seed,
        size,
        result: "size",
        option,
        bytes: statSync(databaseOf(option)).size,
        rss: rss[option],
      });
  } finally {
    for (const worker of Object.values(workers)) await worker.stop();
  }
}

// -------------------------------------------------------------------------------------- rollback

/** Everything in a database: each object of the schema, and a hash of the rows of each table. */
function contents(db) {
  const objects = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
    .all();
  const rows = objects
    .filter(({ type, sql }) => type === "table" && !/^CREATE VIRTUAL/i.test(sql))
    .map(({ name }) => {
      const hash = createHash("sha256");
      let count = 0;
      for (const row of db.prepare(`SELECT * FROM "${name}"`).iterate()) {
        hash.update(JSON.stringify(Object.values(row).map((value) => [typeof value, value])));
        count++;
      }
      return { name, count, hash: hash.digest("hex") };
    });
  return { objects, rows };
}

/** Applies the change an option makes to a full catalog, takes it back, and compares with base. */
async function rollback() {
  const world = buildWorld({ seed, size });
  const pages = pagesOf(world, 2);
  const answersOf = async (from) => {
    const { send, stop } = await start("base", { from });
    try {
      await send({ op: "pages", pages: sent(pages) });
      const answers = [];
      for (const n of pages.keys()) answers.push((await send({ op: "answer", n })).text);
      return answers;
    } finally {
      await stop();
    }
  };
  const open = new DatabaseSync(file("base"), { readOnly: true });
  const before = contents(open);
  open.close();
  const answers = await answersOf(file("base"));
  const path = file("rollback");
  for (const [option, { sql, undo }] of Object.entries(OPTIONS)) {
    if (!undo) continue;
    copyFileSync(file("base"), path);
    const db = new DatabaseSync(path);
    const timed = (text) => {
      const began = performance.now();
      db.exec(text);
      return performance.now() - began;
    };
    const pageBytes = () =>
      Object.values(db.prepare("PRAGMA page_size").get())[0] *
      (Object.values(db.prepare("PRAGMA page_count").get())[0] -
        Object.values(db.prepare("PRAGMA freelist_count").get())[0]);
    const bytes = pageBytes();
    const applyMs = timed(sql);
    const changed = pageBytes();
    assert.notDeepEqual(contents(db).objects, before.objects, option);
    const undoMs = timed(undo);
    const after = contents(db);
    db.close();
    assert.deepEqual(after, before, option);
    assert.deepEqual(await answersOf(path), answers, option);
    emit({
      seed,
      size,
      result: "rollback",
      option,
      applyMs,
      undoMs,
      bytes,
      changed,
      objects: after.objects.length,
      tables: after.rows.length,
      rows: sum(after.rows.map(({ count }) => count)),
      pages: pages.length,
      same: true,
    });
    rmSync(path);
  }
}

// ---------------------------------------------------------------------------------------- report

const read = (names) =>
  names
    .split(",")
    .flatMap((name) => readFileSync(name, "utf8").trim().split("\n"))
    .map((line) => JSON.parse(line));
const table = (head, rows) =>
  console.log(
    [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n") + "\n",
  );
const span = (values, digits = 2) => {
  const [low, mid, high] = [Math.min(...values), median(values), Math.max(...values)].map((value) =>
    value.toFixed(digits),
  );
  return `${mid} (${low} to ${high})`;
};

/** Tables of the raw timings. A time is the request minus an empty request to the same process. */
function report() {
  const lines = read(take("in"));
  const key = (...parts) => parts.join(" ");
  const at = new Map(
    lines.map((line) => [key(line.result, line.seed, line.option, line.page, line.delay), line]),
  );
  const seeds = [...new Set(lines.map((line) => line.seed))].sort((a, b) => a - b);
  const options = [...new Set(lines.map((line) => line.option))].filter((name) => name !== "base");
  const sorted = Object.keys(OPTIONS).filter((name) => options.includes(name));
  const states = ["warm", "cold"].filter((state) => lines.some((line) => line.result === state));
  const delays = Object.keys(DELAYS).map(Number);
  const line = (state, one, option, page, delay) => at.get(key(state, one, option, page, delay));
  const ping = (one, option) => at.get(key("empty", one, option, undefined, undefined)).ping;
  const time = (state, one, option, page, delay) => {
    const found = line(state, one, option, page, delay);
    return (found.p50 ?? found.ms) - ping(one, option);
  };
  const total = (state, one, option, delay) =>
    sum(PAGE_NAMES.map((page) => time(state, one, option, page, delay)));
  const columns = states.flatMap((state) => delays.map((delay) => [state, delay]));
  const heads = columns.map(([state, delay]) => `${state}, +${delay} ms`);

  console.log(`Seeds ${seeds.join(", ")}. Median over seeds, lowest and highest in brackets.\n`);
  console.log("Milliseconds for the six pages together\n");
  table(
    ["option", ...heads],
    ["base", ...sorted].map((option) => [
      option,
      ...columns.map(([state, delay]) =>
        span(
          seeds.map((one) => total(state, one, option, delay)),
          1,
        ),
      ),
    ]),
  );
  console.log("Times faster than base, six pages together\n");
  table(
    ["option", ...heads],
    sorted.map((option) => [
      option,
      ...columns.map(([state, delay]) =>
        span(
          seeds.map((one) => total(state, one, "base", delay) / total(state, one, option, delay)),
        ),
      ),
    ]),
  );
  for (const [state, delay] of columns) {
    console.log(`Times faster than base by page, ${state}, +${delay} ms\n`);
    table(
      ["option", ...PAGE_NAMES],
      sorted.map((option) => [
        option,
        ...PAGE_NAMES.map((page) =>
          span(
            seeds.map(
              (one) =>
                time(state, one, "base", page, delay) / time(state, one, option, page, delay),
            ),
          ),
        ),
      ]),
    );
  }
  console.log("Warm requests of all seeds, +0 ms: p50 / p95 / p99 in ms\n");
  table(
    ["option", ...PAGE_NAMES],
    ["base", ...sorted].map((option) => [
      option,
      ...PAGE_NAMES.map((page) => {
        const all = seeds.flatMap((one) => line("warm", one, option, page, 0).ms);
        return [0.5, 0.95, 0.99].map((share) => percentile(all, share).toFixed(1)).join(" / ");
      }),
    ]),
  );
  console.log("Per page, warm, +0 ms: D1 trips, rows read, SQL ms, CPU ms\n");
  table(
    ["option", ...PAGE_NAMES],
    ["base", ...sorted].map((option) => [
      option,
      ...PAGE_NAMES.map((page) =>
        [
          ["trips", 1],
          ["read", 0],
          ["sqlMs", 1],
          ["cpuMs", 1],
        ]
          .map(([name, digits]) =>
            median(seeds.map((one) => line("warm", one, option, page, 0)[name])).toFixed(digits),
          )
          .join(" / "),
      ),
    ]),
  );
  console.log("The bound of the plan: T round trips, S base ms and s floor ms for a page\n");
  table(
    ["state", "T", "S", "s", "S / s", "larger of T and S / s"],
    states.map((state) => {
      const trips = seeds.map(
        (one) => sum(PAGE_NAMES.map((page) => line("warm", one, "base", page, 0).trips)) / 6,
      );
      const [base, floor] = ["base", "floor"].map((option) =>
        seeds.map((one) => total(state, one, option, 0) / 6),
      );
      const share = base.map((value, n) => value / floor[n]);
      return [
        state,
        span(trips),
        span(base, 1),
        span(floor, 1),
        span(share),
        span(share.map((value, n) => Math.max(value, trips[n]))),
      ];
    }),
  );
  console.log("Resident memory of the process, MB\n");
  table(
    ["option", "MB"],
    ["base", ...sorted].map((option) => [
      option,
      span(
        seeds.map((one) => at.get(key("empty", one, option, undefined, undefined)).rss / 1e6),
        0,
      ),
    ]),
  );
}

function reportCosts() {
  const lines = read(take("in"));
  const seeds = [...new Set(lines.map((line) => line.seed))];
  const costs_ = lines.filter((line) => line.result === "cost");
  const options = [...new Set(costs_.map((line) => line.option))];
  const names = Object.keys(OPTIONS).filter((name) => options.includes(name));
  for (const name of [...new Set(costs_.map((line) => line.work))]) {
    console.log(`${name}\n`);
    const of = (option, field) =>
      seeds.map(
        (one) =>
          costs_.find((line) => line.seed === one && line.option === option && line.work === name)[
            field
          ],
      );
    table(
      ["option", "p50 ms", "to base", "CPU ms", "to base", "trips", "rows read", "rows written"],
      names.map((option) => [
        option,
        span(of(option, "p50"), 1),
        span(of(option, "p50").map((value, n) => value / of("base", "p50")[n])),
        span(of(option, "cpuMs"), 1),
        span(of(option, "cpuMs").map((value, n) => value / of("base", "cpuMs")[n])),
        ...["trips", "read", "written"].map((field) => median(of(option, field)).toFixed(1)),
      ]),
    );
  }
  table(
    ["option", "database MB", "process MB"],
    names.map((option) => {
      const sizes = lines.filter((line) => line.result === "size" && line.option === option);
      return [
        option,
        ...["bytes", "rss"].map((field) =>
          span(
            sizes.map((line) => line[field] / 1e6),
            1,
          ),
        ),
      ];
    }),
  );
}

const COMMANDS = {
  prepare,
  run,
  identity,
  labels: () => labels(),
  costs,
  rollback,
  report,
  reportCosts,
};
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.ok(COMMANDS[command], `unknown command ${command}`);
  await COMMANDS[command]();
}
