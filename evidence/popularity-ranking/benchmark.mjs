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
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { AT, DAY, edge, HOUR, NOW, random, standard } from "./snapshot.mjs";

const here = import.meta.dirname;
const root = resolve(here, "../..");
const work = join(root, ".wrangler/popularity-ranking");
const [command, ...argv] = process.argv.slice(2);
const take = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? fallback : argv[at + 1];
};
const seeds = take("seeds", "1").split(",").map(Number);
const BASE = "545b4ffe";
const REVISIONS = { base: BASE, control: BASE, next: take("next", "tree") };
const OPTIONS = take("options", "base,control").split(",");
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

/** The src folder of a revision. `tree` is the working tree. */
function sourceOf(revision) {
  if (revision === "tree") return join(root, "src");
  const target = join(work, "src", revision);
  if (!existsSync(target)) {
    mkdirSync(target, { recursive: true });
    const archive = execFileSync("git", ["-C", root, "archive", revision, "src"], {
      maxBuffer: 1e9,
    });
    execFileSync("tar", ["-x", "-C", target], { input: archive });
  }
  return join(target, "src");
}

mkdirSync(work, { recursive: true });

const bundles = new Map();
async function bundle(option) {
  if (bundles.has(option)) return bundles.get(option);
  const source = sourceOf(REVISIONS[option]);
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
            path: join(source, "global", `${path.slice("ranking/".length)}.ts`),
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
function start(option, from) {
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
  for (const name of readdirSync(join(root, "migrations")).sort())
    db.exec(readFileSync(join(root, "migrations", name), "utf8"));
  return db;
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

const file = (seed) => join(work, `standard-${seed}.sqlite`);
const RESET = [
  `DELETE FROM global_blend WHERE at = ${AT}`,
  `DELETE FROM global_blend_meta WHERE at = ${AT}`,
  "DELETE FROM job_lease",
  "DELETE FROM global_igdb_popularity",
  "INSERT INTO global_igdb_popularity SELECT * FROM bench_popularity",
  "DELETE FROM global_igdb_popularity_freshness",
  "INSERT INTO global_igdb_popularity_freshness SELECT * FROM bench_freshness",
];

/** A database with eight days of hourly rankings. They are the ranking `main` makes, with other scores. */
async function prepare(seed) {
  const snapshot = standard(seed);
  const db = schema(file(seed));
  db.exec(`BEGIN; ${load(snapshot).join(";")};
    CREATE TABLE bench_popularity AS SELECT * FROM global_igdb_popularity;
    CREATE TABLE bench_freshness AS SELECT * FROM global_igdb_popularity_freshness;
    CREATE TABLE bench_packed (id INTEGER PRIMARY KEY, value TEXT); COMMIT`);
  db.prepare("INSERT INTO bench_packed VALUES (1, ?1), (2, ?1)").run(packedInputs(db, snapshot));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const worker = await start("base", file(seed));
  await worker.send({ op: "lists", lists: snapshot.lists });
  await worker.send({ op: "full" });
  const { answer } = await worker.send({
    op: "sql",
    sql: [`SELECT subject, game_id, steam_appid, score FROM global_blend WHERE at = ${AT}`],
  });
  await worker.stop();
  history(db, answer[0], random(seed + 500_000));
  db.exec("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return snapshot;
}

const packedInputs = (db, { lists }) =>
  JSON.stringify([
    db
      .prepare(
        `SELECT a.appid, a.peak_24h, i.game_id FROM global_app AS a LEFT JOIN game_external_ids AS i
         ON i.provider = 'steam' AND i.external_id = CAST(a.appid AS TEXT)
         ORDER BY a.peak_24h DESC LIMIT 2000`,
      )
      .all()
      .map(Object.values),
    lists,
  ]);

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

const EVENTS = ["instructions:u", "cycles:u", "task-clock"];
const pause = new Int32Array(new SharedArrayBuffer(4));
/** Counts a process with perf, only between `on` and `off`. */
async function counter(pid) {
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
    cycles: Math.round(totals["cycles:u"] / count),
    cpuMs: Number((totals["task-clock"] / count).toFixed(3)),
    ms: Number(median(ms).toFixed(3)),
    ...counts,
  };
}

const TOUCH = [
  "SELECT count(*), max(recent) FROM global_app",
  "SELECT count(*), max(store_game_id) FROM game_external_ids",
  "SELECT count(*) FROM game_external_ids INDEXED BY game_external_ids_game WHERE game_id > ''",
  "SELECT count(*), max(score_7d) FROM global_blend",
  "SELECT count(subject) FROM global_blend INDEXED BY global_blend_subject WHERE subject > ''",
];

const WARMUPS = 30;
async function one({ seed, round, option, op }, lists) {
  const worker = await start(option, file(seed));
  try {
    await worker.send({ op: "sql", sql: TOUCH });
    await worker.send({ op: "lists", lists });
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
  const stubs = take("stubs", "floor,packed,trip,none").split(",").filter(Boolean);
  const rounds = Number(take("rounds", "3"));
  const jobs = [
    ...OPTIONS.flatMap((option) => parts.map((op) => ({ option, op }))),
    ...stubs.map((op) => ({ option: "base", op })),
  ];
  for (const seed of seeds) {
    const { lists } = await prepare(seed);
    const queue = Array.from({ length: rounds }, (_, round) =>
      rotate(jobs, round * 3 + seed).map((job) => ({ seed, round, ...job })),
    ).flat();
    await Promise.all(
      Array.from({ length: Number(take("jobs", "6")) }, async () => {
        for (let job = queue.shift(); job !== undefined; job = queue.shift()) await one(job, lists);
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
const LATEST = STORED.map((sql) =>
  sql.includes("global_blend ") ? sql.replace("ORDER", `WHERE at = ${AT} ORDER`) : sql,
);

async function parity() {
  const count = Number(take("edges", "500"));
  const options = OPTIONS.filter((option) => option !== "control");
  const totals = { places: 0, scoreTies: 0, valueTies: 0, unmapped: 0, empty: 0, noEarlierDay: 0 };
  const differences = Object.fromEntries(options.map((option) => [option, 0]));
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
        assert.deepEqual(stored[option], stored.base);
      } catch (error) {
        differences[option]++;
        console.error(`${label} ${option}: ${error.message.slice(0, 800)}`);
      }
  };
  const hash = createHash("sha256");
  schema(join(work, "empty.sqlite")).close();
  const small = {};
  for (const option of options) small[option] = await start(option, join(work, "empty.sqlite"));
  for (let seed = 1; seed <= count; seed++) {
    const snapshot = edge(seed);
    const stored = {};
    for (const option of options) {
      const { send } = small[option];
      await send({
        op: "sql",
        sql: [...INPUT_TABLES.map((table) => `DELETE FROM ${table}`), ...load(snapshot)],
      });
      await send({ op: "lists", lists: snapshot.lists });
      await send({ op: "full" });
      stored[option] = (await send({ op: "sql", sql: STORED })).answer;
    }
    compare(`edge ${seed}`, stored);
    hash.update(JSON.stringify(stored.base));
  }
  for (const option of options) await small[option].stop();
  emit({ result: "edge", snapshots: count, ...totals, differences, baseHash: hash.digest("hex") });
  for (const seed of seeds) {
    for (const key of Object.keys(totals)) totals[key] = 0;
    const { lists } = await prepare(seed);
    const stored = {};
    for (const option of options) {
      const worker = await start(option, file(seed));
      await worker.send({ op: "lists", lists });
      await worker.send({ op: "full" });
      stored[option] = (await worker.send({ op: "sql", sql: LATEST })).answer;
      await worker.stop();
    }
    compare(`standard ${seed}`, stored);
    const baseHash = createHash("sha256").update(JSON.stringify(stored.base)).digest("hex");
    emit({ result: "standard", seed, ...totals, differences, baseHash });
  }
  assert(
    Object.values(differences).every((n) => n === 0),
    "stored rankings differ",
  );
}

await { run, parity }[command]();
