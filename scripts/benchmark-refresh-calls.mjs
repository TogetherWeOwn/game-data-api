#!/usr/bin/env node
// How many upstream calls the price refresh makes, and how many it could skip, for #389.
// Runs the real scheduler and queue consumer in workerd on local D1 and R2. Synthetic data, no network.
//
//   node scripts/benchmark-refresh-calls.mjs cold
//   node scripts/benchmark-refresh-calls.mjs prepare --seed 1
//   node scripts/benchmark-refresh-calls.mjs run     --seed 1 --out calls.jsonl [--logs dir]
//   node scripts/benchmark-refresh-calls.mjs timing  --seed 1 --out timing.jsonl
//   node scripts/benchmark-refresh-calls.mjs rollback --seed 1 --out rollback.jsonl
//   node scripts/benchmark-refresh-calls.mjs report  --in calls.jsonl
//   node scripts/benchmark-refresh-calls.mjs unmet   --in calls.jsonl --logs dir
//
// `main` is the source at --base, unpacked beside the working tree. `candidate` is the working tree.
// `main-again` is main a second time, to show the noise. `rolling` plans with main and gives one of
// the two consumers to each version, as during a deploy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { chance, makeWorld } from "./refresh-calls-world.mjs";

const root = resolve(import.meta.dirname, "..");
const [command, ...argv] = process.argv.slice(2);
const take = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? fallback : argv[at + 1];
};
const BASE = take("base", "7dc07bd8f237478bd493aa8f31e3583c868d85e3");
const seed = Number(take("seed", "1"));
const work = resolve(take("work", join(root, ".wrangler/refresh-calls")));
/** Where a run keeps its files. Memory is faster than a disk and no cost is read from it. */
const scratch = take("scratch", existsSync("/dev/shm") ? "/dev/shm" : work);
const HOUR = 3_600_000;
const START = Date.parse("2026-12-09T23:00:00Z");
const TICKS = Number(take("ticks", "12"));

// ----------------------------------------------------------------------------------------- worker

/** The folder that holds an option's `src` and `migrations`. */
export function treeOf(option) {
  if (option === "candidate") return root;
  assert.ok(["main", "main-again", "rolling"].includes(option), `unknown option ${option}`);
  const dir = join(work, `base-${BASE.slice(0, 8)}`);
  if (!existsSync(join(dir, "migrations"))) {
    mkdirSync(dir, { recursive: true });
    const tar = execFileSync("git", ["-C", root, "archive", BASE, "src", "migrations"], {
      maxBuffer: 2 ** 28,
    });
    execFileSync("tar", ["-x", "-C", dir], { input: tar });
  }
  return dir;
}

const migrationsOf = (option) => readdirSync(join(treeOf(option), "migrations")).sort();

async function migrate(mf, names) {
  const db = await mf.getD1Database("DB");
  for (const name of names) {
    const statements = split(readFileSync(join(root, "migrations", name), "utf8"));
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}

const bundles = new Map();
async function bundle(option) {
  if (!bundles.has(option)) {
    const source = join(treeOf(option), "src");
    const other = option === "rolling" ? join(root, "src") : source;
    const { outputFiles } = await build({
      entryPoints: [join(root, "scripts/refresh-calls-worker.mjs")],
      write: false,
      bundle: true,
      format: "esm",
      platform: "neutral",
      logLevel: "error",
      conditions: ["workerd", "worker", "browser"],
      mainFields: ["browser", "module", "main"],
      external: ["cloudflare:*", "node:*"],
      plugins: [
        {
          name: "src",
          setup: (builder) =>
            builder.onResolve({ filter: /^#(src|other)\// }, ({ path }) => ({
              path: `${join(path.startsWith("#src/") ? source : other, path.slice(path.indexOf("/") + 1))}.ts`,
            })),
        },
      ],
    });
    bundles.set(option, outputFiles[0].text);
  }
  return bundles.get(option);
}

/** One workerd on its own copy of a stored state. `keep` stores the state it leaves. */
export async function start(option, { from, keep } = {}) {
  mkdirSync(work, { recursive: true });
  const dir = mkdtempSync(join(scratch, "refresh-calls-"));
  if (from !== undefined) cpSync(from, dir, { recursive: true });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "replay",
          compatibilityDate: "2026-11-29",
          compatibilityFlags: ["global_fetch_strictly_public"],
          modules: true,
          script: await bundle(option),
          d1Databases: { DB: "replay" },
          r2Buckets: { DATA: "replay" },
          outboundService: () => new Response("refused by the benchmark", { status: 503 }),
        },
      ],
      host: "127.0.0.1",
      port: 0,
      resourcePersistencePath: dir,
      handleRuntimeStdio: (stdout, stderr) => {
        stdout.pipe(process.stderr);
        stderr.pipe(process.stderr);
      },
    }),
  );
  await mf.ready;
  const send = async (body) => {
    const response = await mf.dispatchFetch("http://replay", {
      method: "POST",
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (response.status !== 200) throw new Error(`${option} ${body.op}: ${text.slice(0, 1500)}`);
    return JSON.parse(text);
  };
  const stop = async () => {
    await mf.dispose();
    if (keep !== undefined) {
      rmSync(keep, { recursive: true, force: true });
      cpSync(dir, keep, { recursive: true });
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { mf, send, stop };
}

/** A stored state is only good for the synthetic stores and the source that made it. */
const version = createHash("sha256")
  .update(BASE + readFileSync(join(root, "scripts/refresh-calls-world.mjs"), "utf8"))
  .digest("hex")
  .slice(0, 8);
const stateOf = (temperature) =>
  join(work, `${temperature === "cold" ? "cold" : `warm-${seed}`}-${version}`);

async function cold() {
  if (!existsSync(stateOf("cold"))) {
    const empty = await start("main", { keep: stateOf("cold") });
    await migrate(empty.mf, migrationsOf("main"));
    console.error(await empty.send({ op: "prepare", start: START }));
    await empty.stop();
  }
}

async function prepare() {
  const began = Date.now();
  const warm = await start("main", { from: stateOf("cold"), keep: stateOf("warm") });
  const result = await warm.send({
    op: "replay",
    seed,
    scenario: "clean",
    start: START - 24 * HOUR,
    ticks: 24,
    measured: false,
  });
  await warm.stop();
  console.error({ seed, ms: Date.now() - began, ...result });
}

/** Splits a migration into statements. Triggers hold semicolons, so BEGIN and END count. */
export function split(sql) {
  const statements = [];
  let current = "";
  let depth = 0;
  for (const token of sql.match(
    /--[^\n]*|'(?:[^']|'')*'|"(?:[^"]|"")*"|\b(?:BEGIN|CASE|END)\b|;|[^;'"\-BCEbce]+|[\s\S]/gi,
  )) {
    if (token.startsWith("--")) continue;
    if (/^(?:BEGIN|CASE)$/i.test(token)) depth += 1;
    if (/^END$/i.test(token)) depth -= 1;
    if (token === ";" && depth === 0) {
      if (current.trim()) statements.push(current.trim());
      current = "";
    } else current += token;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

// ------------------------------------------------------------------------------------------- runs

function emit(line, out = take("out")) {
  const text = JSON.stringify(line);
  if (out) appendFileSync(out, `${text}\n`);
  else console.log(text);
}

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

export async function once(
  option,
  temperature,
  scenario,
  { from = stateOf(temperature), keep, begin = START, ticks = TICKS } = {},
) {
  const began = Date.now();
  const worker = await start(option, { from, keep });
  if (["candidate", "rolling"].includes(option)) {
    const db = await worker.mf.getD1Database("DB");
    const had = new Set(migrationsOf("main"));
    const added = migrationsOf("candidate").filter((name) => !had.has(name));
    const { results } = await db.prepare("SELECT name FROM sqlite_schema").all();
    const there = new Set(results.map(({ name }) => name));
    const applied = (file) =>
      [
        ...readFileSync(join(root, "migrations", file), "utf8").matchAll(/CREATE TABLE (\w+)/g),
      ].every(([, table]) => there.has(table));
    await migrate(
      worker.mf,
      added.filter((file) => !applied(file)),
    );
  }
  const cpu = cpuOfWorkerd();
  const replayed = Date.now();
  const result = await worker.send({
    op: "replay",
    seed,
    scenario,
    start: begin,
    ticks,
    macro: argv.includes("--macro"),
    waits: Number(take("waits", "0")),
  });
  const cpuMs = cpuOfWorkerd() - cpu;
  const elapsedMs = Date.now() - replayed;
  const audit = await worker.send({ op: "audit", seed });
  await worker.stop();
  // Every fault is made on purpose. Any other error is a bug in the replay or in the option.
  const made = /^queue_failed:(?:D1_ERROR: D1 DB is overloaded|http_404$|synthetic queue error$)/;
  const unknown = Object.keys(result.events).filter(
    (name) => name.startsWith("queue_failed:") && !made.test(name),
  );
  assert.deepEqual(unknown, [], `${option}, seed ${seed}`);
  return { ...result, audit, cpuMs, elapsedMs, ms: Date.now() - began };
}

/** CPU time of the workerd processes this process started, in ms. */
function cpuOfWorkerd() {
  let ticks = 0;
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name)))
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const [, name, rest] = /^\d+ \((.*)\) (.*)$/s.exec(stat);
      const fields = rest.split(" ");
      if (name === "workerd" && Number(fields[1]) === process.pid)
        ticks += Number(fields[11]) + Number(fields[12]);
    } catch {
      // The process ended while this read it.
    }
  return ticks * 10;
}

/** CPU and elapsed time of the same clean ticks. Run it alone on the machine. */
async function timing() {
  const options = ["main", "candidate", "main-again"];
  for (let round = 0; round < Number(take("rounds", "7")); round += 1)
    for (let n = 0; n < options.length; n += 1) {
      const option = options[(n + round) % options.length];
      const { outcomes, calls, cpuMs, elapsedMs } = await once(option, "warm", "clean", {
        ticks: 4,
      });
      emit({
        timing: option,
        seed,
        round,
        order: n,
        messages: outcomes.acked,
        calls,
        cpuMs,
        elapsedMs,
      });
      console.error(round, option, cpuMs, elapsedMs);
    }
}

/** A run without the lists that only the comparison needs. */
function totals(result) {
  const lists = ["log", "obliged", "pagesRead", "backingOff"];
  return {
    ...Object.fromEntries(Object.entries(result).filter(([name]) => !lists.includes(name))),
    unmet: result.unmet.length,
  };
}

/** Each version on the state the other one leaves after a mixed run, then both on one queue. */
async function rollback() {
  const next = START + TICKS * HOUR;
  for (const [before, after] of [
    ["candidate", "main"],
    ["main", "candidate"],
  ]) {
    const keep = join(work, `left-${seed}-${before}`);
    await once(before, "warm", "mixed", { keep });
    const result = await once(after, "warm", "clean", { from: keep, begin: next });
    rmSync(keep, { recursive: true, force: true });
    emit({ rollback: `${after} after ${before}`, seed, ...totals(result) });
  }
  for (const scenario of ["clean", "mixed"])
    emit({
      rollback: `rolling ${scenario}`,
      seed,
      ...totals(await once("rolling", "warm", scenario)),
    });
}

async function run() {
  const scenarios = take("scenarios", "clean,mixed,backlog").split(",");
  const options = take("options", "main,candidate").split(",");
  const logs = take("logs");
  if (logs) mkdirSync(logs, { recursive: true });
  let pair = seed;
  for (const scenario of scenarios)
    for (const temperature of take("states", "cold,warm").split(",")) {
      const order = pair++ % 2 ? options : options.toReversed();
      const waits = Number(take("waits", "0"));
      const label = `${scenario}-${temperature}-${seed}${waits ? `-waits${waits}` : ""}`;
      const runs = {};
      for (const option of order) {
        const result = await once(option, temperature, scenario);
        const { log, obliged, pagesRead, backingOff } = result;
        runs[option] = { obliged, pagesRead, backingOff };
        const name = `${label}-${option}`;
        if (logs)
          writeFileSync(
            join(logs, `${name}.jsonl.gz`),
            gzipSync(log.map((call) => JSON.stringify(call)).join("\n")),
          );
        emit({
          seed,
          waits,
          scenario,
          state: temperature,
          option,
          order: order.indexOf(option),
          log: hash(log),
          ...totals(result),
        });
        console.error(name, result.calls, result.redundant, `${result.ms} ms`);
      }
      if (runs.main && runs.candidate) emit(compare(scenario, temperature, runs));
      if (logs)
        writeFileSync(join(logs, `${label}-obligations.json.gz`), gzipSync(JSON.stringify(runs)));
    }
}

/** What happened under `candidate` to each obligation that `main` met. */
function metBy(main, candidate) {
  const waits = new Map();
  for (const { name, wait } of candidate.obliged)
    waits.set(name, Math.max(wait ?? Infinity, waits.get(name) ?? -Infinity));
  // Another message may read the same page. That meets the obligation as well.
  const readBy = ({ page, due }) => candidate.pagesRead[page]?.some((at) => at >= due) === true;
  const met = main.obliged.filter(({ wait }) => wait !== null);
  const elsewhere = met.filter((one) => !waits.has(one.name) && readBy(one));
  // The scheduler plans nothing for a store that is backing off.
  const unplanned = ({ name }) => {
    const [, store, , , , due] = name.split("|");
    return candidate.backingOff[due]?.includes(store) === true;
  };
  const missing = met.filter((one) => !waits.has(one.name) && !readBy(one));
  // A page or product nobody queued, because the back-off dropped the page before it.
  const sweepOf = (name) => {
    const [, store, region, , , at] = name.split("|");
    return `${store}|${region}|${at}`;
  };
  const droppedSweeps = new Set(
    candidate.obliged.filter(({ backedOff }) => backedOff).map(({ name }) => sweepOf(name)),
  );
  const unexplained = missing.filter(
    (one) => !unplanned(one) && !droppedSweeps.has(sweepOf(one.name)),
  );
  const lost = met.filter(({ name }) => waits.get(name) === Infinity);
  const why = new Map(candidate.obliged.map(({ name, why }) => [name, why]));
  const later = met
    .filter(({ name }) => waits.has(name) && waits.get(name) < Infinity)
    .map(({ name, wait }) => waits.get(name) - wait)
    .sort((a, b) => a - b);
  return { met, elsewhere, missing, unexplained, lost, why, later };
}

function compare(scenario, state, { main, candidate }) {
  const { met, elsewhere, missing, unexplained, lost, why, later } = metBy(main, candidate);
  const back = metBy(candidate, main);
  return {
    seed,
    waits: Number(take("waits", "0")),
    scenario,
    state,
    compare: "candidate against main",
    met: met.length,
    elsewhere: elsewhere.length,
    missing: missing.length,
    missingWithoutBackoff: unexplained.length,
    lost: lost.length,
    lostWithoutBackoff: lost.filter(({ name }) => why.get(name) !== "back-off").length,
    // The same question the other way round.
    gained: back.missing.length + back.lost.length,
    // How much later than main the candidate met the same obligation, in ms.
    laterP05: later[Math.floor(later.length * 0.05)],
    laterP50: later[Math.floor(later.length * 0.5)],
    laterP95: later[Math.floor(later.length * 0.95)],
    laterMean: later.reduce((sum, ms) => sum + ms, 0) / (later.length || 1),
    minutesLater: later.filter((ms) => ms > 60_000).length,
    minutesEarlier: later.filter((ms) => ms < -60_000).length,
    hoursLater: later.filter((ms) => ms > HOUR).length,
    hoursEarlier: later.filter((ms) => ms < -HOUR).length,
    examples: {
      missing: unexplained.slice(0, 5).map(({ name }) => name),
      lost: lost
        .filter(({ name }) => why.get(name) !== "back-off")
        .slice(0, 5)
        .map(({ name }) => `${name} ${why.get(name)}`),
    },
  };
}

/** Why the candidate did not meet the obligations that `compare` could not put down to a back-off. */
function unmet() {
  const logs = take("logs");
  const callsOf = (label, option) =>
    gunzipSync(readFileSync(join(logs, `${label}-${option}.jsonl.gz`)))
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const minute = (ms) => (ms / 60_000).toFixed(1);
  const head =
    "scenario state seed waits page region main_asked_min asked_by price_changed_min candidate_read_min why";
  console.log(head.replaceAll(" ", "\t"));
  for (const row of rowsIn().filter((one) => one.compare && one.missingWithoutBackoff > 0)) {
    const label = `${row.scenario}-${row.state}-${row.seed}${row.waits ? `-waits${row.waits}` : ""}`;
    const [main, candidate] = [callsOf(label, "main"), callsOf(label, "candidate")];
    assert.equal(row.examples.missing.length, row.missingWithoutBackoff, label);
    const print = (...cells) =>
      console.log([row.scenario, row.state, row.seed, row.waits, ...cells].join("\t"));
    for (const name of row.examples.missing) {
      const [kind, store, region, , key, sweepAt] = name.split("|");
      const sweep = Number(sweepAt) - START;
      const during = ({ due }) => due >= sweep && due < sweep + HOUR;
      // The page before it went unread or unsent, because its delivery came during the back-off.
      const block = candidate.find((call) => call.store === store && !call.valid && during(call));
      const dropped =
        block &&
        `the candidate backed off after a block at ${minute(block.at)}, before this page was queued`;
      if (kind !== "price.detail") {
        print(key, region, minute(sweep), "", "", "", dropped ?? "UNEXPLAINED");
        continue;
      }
      const of = (calls) => calls.filter((call) => call.kind === kind && call.key === key);
      const asked = of(main).filter(during);
      for (const { due, arrived } of new Map(asked.map((call) => [call.due, call])).values()) {
        // A listing asks for a product page at the moment its own answer arrives.
        const listings = main.filter(
          (call) =>
            call.kind === "price.listing" &&
            call.covers.startsWith(`${store}|${region}|`) &&
            call.arrived === due,
        );
        const repeat = listings.length > 0 && listings.every((call) => call.redundant);
        const id = key.split(":").at(-1);
        const changed = makeWorld(row.seed).changedAt(store, id, START + due) - START;
        const read = of(candidate).find((call) => call.valid && call.arrived >= changed);
        const first = read !== undefined && read.arrived <= arrived;
        const before = candidate.find(
          (call) =>
            call.valid &&
            during(call) &&
            call.arrived < changed &&
            listings.some(({ covers }) => covers === call.covers),
        );
        print(
          id,
          region,
          minute(due),
          repeat ? "repeat" : "necessary call",
          minute(changed),
          read === undefined ? "" : minute(read.arrived),
          first
            ? "the candidate had read the new price before main did"
            : repeat
              ? "only a redundant call of main asked for it"
              : before
                ? `the candidate had read the listing at ${minute(before.arrived)}, before the price changed`
                : (dropped ?? "UNEXPLAINED"),
        );
      }
    }
  }
}

// ------------------------------------------------------------------------------------------ report

/** List prices in dollars for each million, from docs/cost-performance.md. */
const PRICES = { rowsRead: 0.001, rowsWritten: 1, r2Writes: 4.5, r2Reads: 0.36, queueOps: 0.4 };
const dollars = (costs) =>
  Object.entries(PRICES).reduce((sum, [name, price]) => sum + (costs[name] * price) / 1e6, 0);
const sum = (rows, of) => rows.reduce((total, row) => total + of(row), 0);
/** The change of the total for 95% of 2,000 draws of the seeds. The runs of one seed stay together. */
function interval(pairs, of) {
  const bySeed = Map.groupBy(pairs, ([row]) => row.seed);
  const seeds = [...bySeed.values()].map((list) => [
    sum(list, ([main]) => of(main)),
    sum(list, ([, candidate]) => of(candidate)),
  ]);
  const draws = [];
  for (let draw = 0; draw < 2_000; draw += 1) {
    const drawn = seeds.map((_, n) => seeds[Math.floor(chance("draw", draw, n) * seeds.length)]);
    const from = sum(drawn, ([main]) => main);
    if (from > 0) draws.push((sum(drawn, ([, candidate]) => candidate) / from - 1) * 100);
  }
  if (draws.length === 0) return "";
  draws.sort((a, b) => a - b);
  return `${draws[Math.floor(draws.length * 0.025)].toFixed(1)} to ${draws[Math.floor(draws.length * 0.975)].toFixed(1)}%`;
}
const change = (from, to) =>
  from === 0
    ? to === 0
      ? "same"
      : "new"
    : `${to >= from ? "+" : "−"}${Math.abs((to / from - 1) * 100).toFixed(1)}%`;

const rowsIn = () =>
  readFileSync(take("in"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

function report() {
  const rows = rowsIn();
  const table = (head, lines) =>
    console.log(
      [head, head.map((_, n) => (n === 0 ? "---" : "---:")), ...lines]
        .map((cells) => `| ${cells.join(" | ")} |`)
        .join("\n") + "\n",
    );
  const runs = rows.filter((row) => row.calls !== undefined && row.option);
  for (const scenario of [...new Set(runs.map((row) => row.scenario))])
    for (const state of [...new Set(runs.map((row) => row.state))]) {
      const of = (option) =>
        runs
          .filter(
            (row) => row.scenario === scenario && row.state === state && row.option === option,
          )
          .sort((a, b) => a.seed - b.seed || a.waits - b.waits);
      const others = of("candidate");
      const pairs = of("main")
        .map((row) => [
          row,
          others.find((other) => other.seed === row.seed && other.waits === row.waits),
        ])
        .filter(([, other]) => other !== undefined);
      if (pairs.length === 0) continue;
      const [main, candidate] = [pairs.map(([row]) => row), pairs.map(([, row]) => row)];
      console.log(`### ${scenario}, ${state}, ${pairs.length} pairs\n`);
      const line = (name, get, digits = 0) => {
        const [a, b] = [sum(main, get), sum(candidate, get)];
        const each = pairs.map(([x, y]) => (get(x) === 0 ? 0 : (get(y) / get(x) - 1) * 100));
        const spread = `${Math.min(...each).toFixed(1)} to ${Math.max(...each).toFixed(1)}%`;
        return [
          name,
          a.toFixed(digits),
          b.toFixed(digits),
          change(a, b),
          interval(pairs, get),
          spread,
        ];
      };
      const causes = [...new Set(main.flatMap((row) => Object.keys(row.redundant)))].sort();
      table(
        [
          "Total over the pairs",
          "Main",
          "Candidate",
          "Change",
          "95% interval",
          "Range of the pairs",
        ],
        [
          line("Store calls", (row) => row.calls),
          line("Redundant calls", (row) => row.redundantCalls),
          ...causes.map((cause) => line(`… ${cause}`, (row) => row.redundant[cause] ?? 0)),
          line("Complete answers", (row) => row.valid),
          line("Answers lost with their process", (row) => row.lostAnswers),
          line("Retries", (row) => row.outcomes.retried),
          line("Dropped messages", (row) => row.outcomes.dropped),
          line("Obligations", (row) => row.obligations),
          line("Obligations met", (row) => row.met),
          line("Overdue, sum of the hourly counts", (row) =>
            sum(row.samples, ({ overdue }) => overdue),
          ),
          line(
            "Overdue share of what was due, %",
            (row) =>
              (100 * sum(row.samples, ({ overdue }) => overdue)) /
              sum(row.samples, ({ due }) => due) /
              main.length,
            2,
          ),
          line("Saved more than an hour after due", (row) => row.metAfterAnHour),
          line("Back-offs", (row) => row.events.store_blocked ?? 0),
          line("Prices stored at the end", (row) => row.audit.prices),
          line("Wrong stored prices", (row) => row.audit.wrong),
          line("Due to saved, median s", (row) => row.waitP50 / 1000 / main.length, 1),
          line("Due to saved, p95 s", (row) => row.waitP95 / 1000 / main.length, 1),
          line("Price change to shown, median min", (row) => row.lagP50 / 60_000 / main.length, 1),
          line(
            "… without the redundant answers",
            (row) => row.lagP50WithoutRepeats / 60_000 / main.length,
            1,
          ),
          line("Price change to shown, p95 min", (row) => row.lagP95 / 60_000 / main.length, 1),
          line(
            "Age of shown prices, mean min",
            (row) =>
              sum(row.samples, ({ ageMean }) => ageMean) /
              60_000 /
              row.samples.length /
              main.length,
            1,
          ),
          line("D1 round trips", (row) => row.costs.trips),
          line("D1 rows read", (row) => row.costs.rowsRead),
          line("D1 rows written", (row) => row.costs.rowsWritten),
          line("R2 writes", (row) => row.costs.r2Writes),
          line("R2 reads", (row) => row.costs.r2Reads),
          line("Queue operations", (row) => row.costs.queueOps),
          line("List price, $", (row) => dollars(row.costs), 4),
        ],
      );
      const verdicts = rows.filter(
        (row) => row.compare && row.scenario === scenario && row.state === state,
      );
      const total = (name) => sum(verdicts, (row) => row[name]);
      console.log(
        `Of ${total("met")} obligations main met, ${total("elsewhere")} were met by another message, ` +
          `${total("missing") + total("lost")} were not met (${total("missingWithoutBackoff") + total("lostWithoutBackoff")} without a back-off), ` +
          `and ${total("gained")} were met only by the candidate. ` +
          `The candidate met ${total("minutesEarlier")} more than a minute earlier than main and ${total("minutesLater")} more than a minute later.\n`,
      );
    }
  const timed = rows.filter((row) => row.timing);
  if (timed.length > 0) {
    const rounds = Object.values(Object.groupBy(timed, ({ seed: of, round }) => `${of}|${round}`));
    const each = (option, name) =>
      rounds.map((round) => {
        const row = round.find(({ timing: ran }) => ran === option);
        return row[name] / row.messages;
      });
    const middle = (list) => list.toSorted((x, y) => x - y)[list.length >> 1];
    // Each version against the main of the same round.
    const against = (option, name) => {
      const main = each("main", name);
      const changes = each(option, name).map((ms, n) => (ms / main[n] - 1) * 100);
      return `${middle(changes).toFixed(1)}% (${Math.min(...changes).toFixed(1)} to ${Math.max(...changes).toFixed(1)}%)`;
    };
    table(
      [
        `Median of ${rounds.length} rounds, ms for each message`,
        "Main",
        "Candidate",
        "Main again",
        "Candidate against main",
        "Main again against main",
      ],
      ["cpuMs", "elapsedMs"].map((name) => [
        name,
        ...["main", "candidate", "main-again"].map((option) =>
          middle(each(option, name)).toFixed(3),
        ),
        against("candidate", name),
        against("main-again", name),
      ]),
    );
  }
  for (const { rollback: name, seed: of, ...row } of rows.filter((one) => one.rollback))
    console.log(
      `- ${name}, seed ${of}: ${row.calls} calls, ${row.redundantCalls} redundant, ${row.met} of ${row.obligations} obligations met, ${row.audit.wrong} wrong prices, ${row.outcomes.dropped} dropped`,
    );
}

assert.ok(command, "say cold, prepare, run, timing, rollback, report or unmet");
const commands = { cold, prepare, run, timing, rollback, report, unmet };
await commands[command]?.();
