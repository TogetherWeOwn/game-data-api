#!/usr/bin/env node
// Compute of a popularity ranking rebuild, and equality of what it stores. README.md has the commands.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { AT, DAY, edge, HOUR, NOW, random, standard } from "./snapshot.mjs";

const here = import.meta.dirname;
const root = resolve(here, "../..");
const [command, ...argv] = process.argv.slice(2);
const take = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? fallback : argv[at + 1];
};
const cache = join(root, ".wrangler/popularity-ranking");
/** Runs that share a computer at the same time need a folder each. */
const work = resolve(cache, take("work", "work"));
const seeds = take("seeds", "1").split(",").map(Number);
const BASE = "545b4ffe";
const NAMES = { base: BASE, control: BASE, next: take("next", "tree") };
/** `a+b` runs the code of revision a on the schema of revision b. */
const codeOf = (option) => NAMES[option] ?? option.split("+")[0];
const schemaOf = (option) => NAMES[option] ?? option.split("+").at(-1);
const OPTIONS = take("options", "base,control,next").split(",");
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const rotate = (items, by) => items.map((_, n) => items[(n + by) % items.length]);
const emit = (line) => {
  const text = JSON.stringify(line);
  console.log(text);
  if (take("out")) appendFileSync(take("out"), `${text}\n`);
};

/** Edits to the code of `next`, to see that the equality check finds mistakes. */
const PLANTED = {
  "wrong-tie": ["blend.ts", "a.subject < b.subject ? -1 : 1", "a.subject < b.subject ? 1 : -1"],
  "wrong-rank": ["popularity.ts", "key + 1", "key + 2"],
  "wrong-floor": ["blend.ts", "score: floor", "score: null"],
  "wrong-window": ["blend.ts", "at <= ?1 AND at >= ?2", "at < ?1 AND at >= ?2"],
  "wrong-order": ["blend.ts", "|| a[0] - b[0]", "|| b[0] - a[0]"],
  // Not a mistake: D1 may return the packed list in any order, so this one has to stay equal.
  "any-order": ["blend.ts", ".sort((a, b) => b[2]", ".reverse().sort((a, b) => b[2]"],
};

/** A folder with src and migrations of a revision. `tree` is the working tree. */
function sourceOf(revision) {
  if (revision === "tree") return root;
  const target = join(cache, "src", revision);
  if (revision in PLANTED) {
    const [name, right, wrong] = PLANTED[revision];
    rmSync(target, { recursive: true, force: true });
    for (const part of ["src", "migrations"])
      cpSync(join(sourceOf(NAMES.next), part), join(target, part), { recursive: true });
    const path = join(target, "src/global", name);
    const code = readFileSync(path, "utf8");
    assert(code.includes(right), `${revision} has nothing to change`);
    writeFileSync(path, code.replace(right, wrong));
    return target;
  }
  if (!existsSync(target)) {
    // Runs side by side share this folder, so it appears only when it is complete.
    mkdirSync(join(cache, "src"), { recursive: true });
    const partial = mkdtempSync(join(cache, "src", "partial-"));
    const archive = execFileSync("git", ["-C", root, "archive", revision, "src", "migrations"], {
      maxBuffer: 1e9,
    });
    execFileSync("tar", ["-x", "-C", partial], { input: archive });
    try {
      renameSync(partial, target);
    } catch (error) {
      if (!existsSync(target)) throw error;
      rmSync(partial, { recursive: true });
    }
  }
  return target;
}

mkdirSync(work, { recursive: true });

const bundles = new Map();
async function bundle(option) {
  if (bundles.has(option)) return bundles.get(option);
  const source = sourceOf(codeOf(option));
  const { outputFiles } = await build({
    entryPoints: [join(here, "worker.mjs")],
    write: false,
    bundle: true,
    format: "esm",
    platform: "neutral",
    logLevel: "error",
    mainFields: ["module", "main"],
    external: ["cloudflare:*", "node:*"],
    nodePaths: [join(root, "node_modules")],
    plugins: [
      {
        name: "ranking",
        setup: (builder) =>
          builder.onResolve({ filter: /^ranking\// }, ({ path }) => ({
            path: join(source, "src/global", `${path.slice("ranking/".length)}.ts`),
          })),
      },
    ],
  });
  bundles.set(option, outputFiles[0].text);
  return outputFiles[0].text;
}

const workerPids = () =>
  execFileSync("ps", ["-o", "pid=,comm=", "--ppid", String(process.pid)], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes("workerd"))
    .map((line) => Number.parseInt(line, 10));

let d1File;
let starting = Promise.resolve();
/** One start at a time, because a new process is found by comparing the list of children. */
export function start(option, from) {
  const started = starting.then(() => startNow(option, from));
  starting = started.catch(() => {});
  return started;
}
async function startNow(option, from) {
  const script = await bundle(option);
  const dir = mkdtempSync(join(work, "run-"));
  const before = workerPids();
  const options = () =>
    convertV4MiniflareOptions({
      workers: [
        {
          name: "bench",
          compatibilityDate: "2026-11-29",
          modules: true,
          script,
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
  const mf = new Miniflare(options());
  await mf.ready;
  const pids = workerPids().filter((pid) => !before.includes(pid));
  assert.equal(pids.length, 1, "expected one new workerd process");
  const url = await mf.unsafeGetDirectURL("bench");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const send = (body) =>
    new Promise((done, fail) => {
      const started = process.hrtime.bigint();
      const request = http.request(url, { agent, method: "POST" }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", fail);
        response.on("end", () => {
          const ms = Number(process.hrtime.bigint() - started) / 1e6;
          const text = Buffer.concat(chunks).toString();
          if (response.statusCode !== 200)
            fail(new Error(`${option} ${body.op}: ${response.statusCode} ${text.slice(0, 600)}`));
          else done({ ms, ...JSON.parse(text) });
        });
      });
      request.on("error", fail);
      request.end(JSON.stringify(body));
    });
  const stop = async () => {
    agent.destroy();
    await mf.dispose();
    rmSync(dir, { recursive: true, force: true });
  };
  return { send, stop, pid: pids[0] };
}

// ------------------------------------------------------------------------------------- database

function schema(path) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA page_size = 4096");
  for (const name of migrationsOf("base")) db.exec(readFileSync(name, "utf8"));
  return db;
}
const migrationsOf = (option) => {
  const folder = join(sourceOf(schemaOf(option)), "migrations");
  return readdirSync(folder)
    .toSorted()
    .map((name) => join(folder, name));
};

/** The same data for every option. An option with newer migrations applies them to a copy. */
function finish(path) {
  const done = new Set(migrationsOf("base").map((name) => basename(name)));
  for (const option of new Set(["base", ...OPTIONS])) {
    copyFileSync(path, `${path}.${option}`);
    const db = new DatabaseSync(`${path}.${option}`);
    for (const name of migrationsOf(option))
      if (!done.has(basename(name))) db.exec(readFileSync(name, "utf8"));
    db.exec("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  }
}

const quote = (value) =>
  value === null || value === undefined
    ? "NULL"
    : typeof value === "number"
      ? String(value)
      : `'${String(value).replaceAll("'", "''")}'`;
const INPUT_TABLES = [
  "global_blend",
  "global_blend_meta",
  "global_igdb_popularity",
  "global_igdb_popularity_freshness",
  "global_app",
  "game_external_ids",
  "games",
  "job_lease",
];

/** The statements that load a snapshot, for a database file or for a running Worker. */
function load({ games, ids, apps, yesterday, ages = {}, rowAges = {}, fresh = {}, past = [] }) {
  const insert = (table, columns, rows) => {
    const statements = [];
    for (let at = 0; at < rows.length; at += 200)
      statements.push(
        `INSERT INTO ${table} (${columns}) VALUES ${rows
          .slice(at, at + 200)
          .map((row) => `(${row.map(quote).join(",")})`)
          .join(",")}`,
      );
    return statements;
  };
  const types = Object.keys(yesterday).map(Number);
  return [
    ...insert(
      "games",
      "id, slug, display_name, search_name, display_source",
      games.map((row) => [row.id, row.slug, row.display_name, row.search_name, "igdb"]),
    ),
    ...insert("game_external_ids", "provider, external_id, game_id, store_game_id", ids),
    ...insert(
      "global_app",
      "appid, tier, sampled_at, peak_24h, recent",
      apps.map((row) => [row.appid, row.tier, row.sampled_at, row.peak_24h, row.recent]),
    ),
    ...insert(
      "global_igdb_popularity",
      "igdb_id, popularity_type, value, rank, updated_at",
      types.flatMap((type) =>
        yesterday[type].map(({ igdb_id, value }, n) => [
          igdb_id,
          type,
          value,
          n + 1,
          NOW - (rowAges[type] ?? DAY),
        ]),
      ),
    ),
    ...insert(
      "global_igdb_popularity_freshness",
      "popularity_type, fetched_at",
      types
        .filter((type) => fresh[type] !== false)
        .map((type) => [type, NOW - (ages[type] ?? DAY)]),
    ),
    ...insert(
      "global_blend",
      "at, rank, subject, game_id, steam_appid, score",
      past.map((row) => [row.at, row.rank, row.subject, row.game_id, row.steam_appid, row.score]),
    ),
  ];
}

const made = (seed) => join(work, `standard-${seed}.sqlite`);
export const file = (seed, option = "base") => `${made(seed)}.${option}`;
export const RESET = [
  `DELETE FROM global_blend WHERE at = ${AT}`,
  `DELETE FROM global_blend_meta WHERE at = ${AT}`,
  "DELETE FROM job_lease",
  "DELETE FROM global_igdb_popularity",
  "INSERT INTO global_igdb_popularity SELECT * FROM bench_popularity",
  "DELETE FROM global_igdb_popularity_freshness",
  "INSERT INTO global_igdb_popularity_freshness SELECT * FROM bench_freshness",
];

/** A database with eight days of hourly rankings. They are the ranking `main` makes, with other scores. */
export async function prepare(seed) {
  const snapshot = standard(seed);
  const db = schema(made(seed));
  db.exec(`BEGIN; ${load(snapshot).join(";")};
    CREATE TABLE bench_popularity AS SELECT * FROM global_igdb_popularity;
    CREATE TABLE bench_freshness AS SELECT * FROM global_igdb_popularity_freshness;
    CREATE TABLE bench_packed (id INTEGER PRIMARY KEY, value TEXT); COMMIT`);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const worker = await start("base", made(seed));
  await worker.send({ op: "lists", lists: snapshot.lists });
  await worker.send({ op: "full" });
  const { answer } = await worker.send({
    op: "sql",
    sql: [`SELECT subject, game_id, steam_appid, score FROM global_blend WHERE at = ${AT}`],
  });
  await worker.stop();
  history(db, answer[0], random(seed + 500_000));
  const inputs = inputsOf(db);
  db.prepare("INSERT INTO bench_packed VALUES (1, ?1), (2, ?1)").run(packedInputs(inputs));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  finish(made(seed));
  return { lists: snapshot.lists, inputs };
}

/** What `blend` gets once the inputs are out of D1. */
const inputsOf = (db) => [
  db
    .prepare(
      `SELECT a.appid, i.game_id FROM global_app AS a LEFT JOIN game_external_ids AS i
       ON i.provider = 'steam' AND i.external_id = CAST(a.appid AS TEXT)
       WHERE a.peak_24h > 0 AND a.sampled_at >= ? ORDER BY a.peak_24h DESC, a.appid LIMIT 2000`,
    )
    .all(NOW - 26 * HOUR)
    .map((row, n) => ({ ...row, rank: n + 1 })),
  db
    .prepare(
      `SELECT p.popularity_type, p.rank, i.game_id FROM global_igdb_popularity AS p
       JOIN game_external_ids AS i ON i.provider = 'igdb' AND i.external_id = CAST(p.igdb_id AS TEXT)`,
    )
    .all(),
];

/** The least a redesign could keep: for each source, the game numbers in rank order. */
function packedInputs([steam, igdb]) {
  const numbers = new Map();
  const numberOf = (key) => numbers.get(key) ?? (numbers.set(key, numbers.size), numbers.size - 1);
  const sources = [steam.map((row) => numberOf(row.game_id ?? row.appid))];
  for (const type of [1, 2, 3, 4])
    sources.push(
      igdb
        .filter((row) => row.popularity_type === type)
        .toSorted((a, b) => a.rank - b.rank)
        .map((row) => numberOf(row.game_id)),
    );
  return JSON.stringify([numbers.size, sources]);
}

/** Every hour of the last eight days: scores move by up to a tenth, and some games had another name. */
function history(db, ranking, rng) {
  const add = db.prepare("INSERT INTO global_blend VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const meta = db.prepare("INSERT INTO global_blend_meta VALUES (?, ?, ?)");
  const newcomers = new Set(ranking.filter(() => rng.chance(0.1)));
  const unmapped = new Set(ranking.filter((row) => row.steam_appid !== null && rng.chance(0.03)));
  const moved = (score) =>
    Math.min(100, Math.round(1_000 * score * (0.9 + 0.2 * rng.next())) / 1_000);
  db.exec("BEGIN");
  for (let at = AT - 8 * DAY; at < AT; at += HOUR) {
    ranking
      .map((row) =>
        newcomers.has(row)
          ? {
              subject: `steam:${9_000_000 + rng.below(1e9)}`,
              game_id: null,
              steam_appid: 1,
              score: row.score,
            }
          : unmapped.has(row)
            ? { ...row, subject: `steam:${row.steam_appid}`, game_id: null }
            : row,
      )
      .map((row) => ({ ...row, score: moved(row.score) }))
      .toSorted((a, b) => b.score - a.score)
      .forEach(({ subject, game_id, steam_appid, score }, n) =>
        add.run(
          at,
          n + 1,
          subject,
          game_id,
          steam_appid,
          score,
          n + 1,
          moved(score),
          n + 1,
          moved(score),
        ),
      );
    meta.run(at, at - DAY, at - 7 * DAY);
  }
  db.exec("COMMIT");
}

// ------------------------------------------------------------------------------------- counters

const EVENTS = ["instructions:u", "instructions:k", "task-clock"];
const pause = new Int32Array(new SharedArrayBuffer(4));
/** Counts a process with perf, only between `on` and `off`. */
export async function counter(pid) {
  const dir = mkdtempSync(join(work, "perf-"));
  const [control, reply, output] = ["control", "reply", "output"].map((name) => join(dir, name));
  execFileSync("mkfifo", [control, reply]);
  const ctl = openSync(control, "r+");
  const ack = openSync(reply, constants.O_RDWR | constants.O_NONBLOCK);
  const perf = spawn(
    "sudo",
    // prettier-ignore
    ["-n", "perf", "stat", "-x", ",", "-e", EVENTS.join(","), "-D", "-1", "--control", `fifo:${control},${reply}`, "-o", output, "-p", String(pid)],
    { stdio: "ignore" },
  );
  const ended = new Promise((done) => perf.on("exit", done));
  const buffer = Buffer.alloc(16);
  const tell = (word) => {
    writeSync(ctl, `${word}\n`);
    for (const deadline = Date.now() + 10_000; ; Atomics.wait(pause, 0, 0, 0.1))
      try {
        if (readSync(ack, buffer) > 0) return;
      } catch (error) {
        if (error.code !== "EAGAIN") throw error;
        assert(Date.now() < deadline, `perf did not answer ${word}`);
      }
  };
  const close = async () => {
    // perf acknowledges `stop` but runs on until SIGINT.
    execFileSync("sudo", ["-n", "pkill", "-INT", "-P", String(perf.pid)]);
    await ended;
    closeSync(ctl);
    closeSync(ack);
    const text = readFileSync(output, "utf8").split("\n");
    rmSync(dir, { recursive: true, force: true });
    return text;
  };
  tell("ping");
  return {
    on: () => tell("enable"),
    off: () => tell("disable"),
    async stop() {
      const lines = await close();
      return Object.fromEntries(
        EVENTS.map((event) => {
          const value = Number(lines.find((line) => line.includes(event)).split(",")[0]);
          assert(value > 0, `${event} was not counted`);
          return [event, value];
        }),
      );
    },
  };
}

/** Instructions, CPU and elapsed time of `count` runs of one part, without the resets between them. */
async function measure(worker, op, count) {
  const perf = await counter(worker.pid);
  const ms = [];
  let counts;
  for (let n = 0; n < count; n++) {
    await worker.send({ op: "sql", sql: RESET });
    perf.on();
    const result = await worker.send({ op });
    perf.off();
    ms.push(result.ms);
    ({ counts } = result);
  }
  const totals = await perf.stop();
  return {
    runs: count,
    instructions: Math.round(totals["instructions:u"] / count),
    kernel: Math.round(totals["instructions:k"] / count),
    cpuMs: Number((totals["task-clock"] / count).toFixed(3)),
    ms: Number(median(ms).toFixed(3)),
    ...counts,
  };
}

export const TOUCH = [
  "SELECT count(*), max(recent) FROM global_app",
  "SELECT count(*), max(store_game_id) FROM game_external_ids",
  "SELECT count(*) FROM game_external_ids INDEXED BY game_external_ids_game WHERE game_id > ''",
  "SELECT count(*), max(score_7d) FROM global_blend",
  "SELECT count(subject) FROM global_blend INDEXED BY global_blend_subject WHERE subject > ''",
];

const WARMUPS = 30;
async function one({ seed, round, option, op }, given) {
  const worker = await start(option, file(seed, option));
  try {
    await worker.send({ op: "sql", sql: TOUCH });
    await worker.send({ op: "lists", ...given });
    emit({ seed, round, option, op, state: "cold", ...(await measure(worker, op, 1)) });
    for (let n = 0; n < WARMUPS; n++) {
      await worker.send({ op: "sql", sql: RESET });
      await worker.send({ op });
    }
    emit({ seed, round, option, op, state: "warm", ...(await measure(worker, op, 10)) });
  } finally {
    await worker.stop();
  }
}

/** `--jobs 1` for elapsed time. Instruction counts can run side by side. */
async function run() {
  const parts = take("parts", "full,store,blend").split(",").filter(Boolean);
  const stubs = take("stubs", "floor,packed,score,trip,none").split(",").filter(Boolean);
  const rounds = take("rounds", "0,1,2").split(",").map(Number);
  const jobs = [
    ...OPTIONS.flatMap((option) => parts.map((op) => ({ option, op }))),
    ...stubs.map((op) => ({ option: OPTIONS.at(-1), op })),
  ];
  for (const seed of seeds) {
    const given = await prepare(seed);
    const queue = rounds.flatMap((round) =>
      rotate(jobs, round * 3 + seed).map((job) => ({ seed, round, ...job })),
    );
    await Promise.all(
      Array.from({ length: Number(take("jobs", "6")) }, async () => {
        for (let job = queue.shift(); job !== undefined; job = queue.shift()) await one(job, given);
      }),
    );
  }
}

// ------------------------------------------------------------------------------------- equality

const STORED = [
  "SELECT * FROM global_igdb_popularity ORDER BY popularity_type, rank, igdb_id",
  "SELECT * FROM global_igdb_popularity_freshness ORDER BY popularity_type",
  "SELECT * FROM global_blend ORDER BY at, rank",
  "SELECT * FROM global_blend_meta ORDER BY at",
  "SELECT * FROM job_lease ORDER BY name",
];

/** Row by row, because the message of one failed deepEqual over all stored hours takes 8 GB. */
function same(stored, base) {
  assert.equal(stored.length, base.length);
  base.forEach((rows, table) => {
    assert.equal(stored[table].length, rows.length);
    rows.forEach((row, n) => assert.deepEqual(stored[table][n], row));
  });
}

async function parity() {
  const count = Number(take("edges", "500"));
  const first = Number(take("from", "1"));
  const options = OPTIONS.filter((option) => option !== "control");
  assert(options.includes("base") && options.length > 1, "--options needs base and another one");
  const totals = { places: 0, scoreTies: 0, valueTies: 0, unmapped: 0, empty: 0, noEarlierDay: 0 };
  let differences = Object.fromEntries(options.map((option) => [option, 0]));
  let failed = false;
  const compare = (label, stored) => {
    const [popularity, , all, meta] = stored.base;
    const ranking = all.filter((row) => row.at === AT);
    totals.places += ranking.length;
    totals.scoreTies += ranking.filter(
      (row, n) => n > 0 && row.score === ranking[n - 1].score,
    ).length;
    totals.valueTies += popularity.filter(
      (row, n) =>
        n > 0 &&
        row.popularity_type === popularity[n - 1].popularity_type &&
        row.value === popularity[n - 1].value,
    ).length;
    totals.unmapped += ranking.filter((row) => row.game_id === null).length;
    totals.empty += ranking.length === 0 ? 1 : 0;
    totals.noEarlierDay += meta.some((row) => row.at === AT && row.at_24h === null) ? 1 : 0;
    for (const option of options)
      try {
        same(stored[option], stored.base);
      } catch (error) {
        differences[option]++;
        failed = true;
        console.error(`${label} ${option}: ${error.message.slice(0, 800)}`);
      }
  };
  const hash = createHash("sha256");
  const empty = join(work, "empty.sqlite");
  schema(empty).close();
  finish(empty);
  const small = {};
  for (const option of options) small[option] = await start(option, `${empty}.${option}`);
  for (let seed = first; seed < first + count; seed++) {
    const snapshot = edge(seed);
    const stored = {};
    await Promise.all(
      options.map(async (option) => {
        const { send } = small[option];
        await send({
          op: "sql",
          sql: [...INPUT_TABLES.map((table) => `DELETE FROM ${table}`), ...load(snapshot)],
        });
        await send({ op: "lists", lists: snapshot.lists });
        await send({ op: "full" });
        stored[option] = (await send({ op: "sql", sql: STORED })).answer;
      }),
    );
    compare(`edge ${seed}`, stored);
    hash.update(JSON.stringify(stored.base));
  }
  for (const option of options) await small[option].stop();
  emit({
    result: "edge",
    first,
    snapshots: count,
    ...totals,
    differences,
    baseHash: hash.digest("hex"),
  });
  for (const seed of seeds) {
    for (const key of Object.keys(totals)) totals[key] = 0;
    differences = Object.fromEntries(options.map((option) => [option, 0]));
    const { lists } = await prepare(seed);
    const stored = {};
    for (const option of options) {
      const worker = await start(option, file(seed, option));
      await worker.send({ op: "lists", lists });
      await worker.send({ op: "full" });
      stored[option] = (await worker.send({ op: "sql", sql: STORED })).answer;
      await worker.stop();
    }
    compare(`standard ${seed}`, stored);
    const baseHash = createHash("sha256").update(JSON.stringify(stored.base)).digest("hex");
    emit({ result: "standard", seed, ...totals, differences, baseHash });
  }
  assert(!failed, "stored rankings differ");
}

// --------------------------------------------------------------------------------------- report

/** Tables of the medians and ranges in a result file, and of `base` over each option in the same round. */
function report() {
  const rows = readFileSync(take("in"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const samples = rows.map((row) => [row.seed, row.round, row.op, row.state, row.option].join());
  assert.equal(new Set(samples).size, rows.length, "the file holds the same run twice");
  const keys = take("keys", "instructions,kernel").split(",");
  const scale = (key) => (["instructions", "kernel"].includes(key) ? 1e6 : 1);
  const show = (values, digits) =>
    `${median(values).toFixed(digits)} (${Math.min(...values).toFixed(digits)} to ${Math.max(...values).toFixed(digits)})`;
  const total = (row, key) => (key === "all" ? row.instructions + row.kernel : row[key]);
  const names = [...new Set(rows.map((row) => `${row.state} ${row.op} ${row.option}`))];
  const head = [...keys, "base / this, user", "base / this, all"];
  console.log(`| Run | ${head.join(" | ")} | trips | read | written |`);
  console.log(`| --- |${" ---: |".repeat(head.length + 3)}`);
  for (const name of names.toSorted()) {
    const mine = rows.filter((row) => `${row.state} ${row.op} ${row.option}` === name);
    const against = (key) =>
      mine.map((row) => {
        const op = ["full", "store", "blend"].includes(row.op) ? row.op : "full";
        const base = rows.find(
          (other) =>
            other.option === "base" &&
            other.op === op &&
            other.state === row.state &&
            other.seed === row.seed &&
            other.round === row.round,
        );
        return total(base, key) / total(row, key);
      });
    const cells = keys.map((key) =>
      show(
        mine.map((row) => row[key] / scale(key)),
        1,
      ),
    );
    const [{ trips, read, written }] = mine;
    console.log(
      `| ${[name, ...cells, show(against("instructions"), 2), show(against("all"), 2), trips, read, written].join(" | ")} |`,
    );
  }
}

// A second run in the same file would be compared with the `base` of the first.
if (command !== "report" && take("out")) writeFileSync(take("out"), "", { flag: "wx" });
if (import.meta.main) await { run, parity, report }[command]();
