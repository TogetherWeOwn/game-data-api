#!/usr/bin/env node
// Production write ledger for home-line stores (OPT-PROD-HOMELINE-WRITE-LEDGER). For each store it
// runs the real Worker locally (Miniflare, production wrangler config, local D1 and R2, metered
// bindings: scripts/home-line-replay-worker.ts) and the real collector against it. The collector's
// page-read is scripts/page-read-replay.mjs, which answers every home-line read from page-read's
// response cache. Reads the Worker makes itself (a store index) are fetched live and counted.
//
//   node scripts/replay-home-line-ledger.mjs [--cache <page-reader.sqlite>] [--out <file.json>] [--delay-ms 250] <store>...
//
// Phases per store, each one collector run on a fresh lease set: the canary, a cold full sweep
// (first sight of every offer), a no-change full sweep (same answers), a sale-change full sweep
// (every priced offer's current row moved up first, so every answer is a drop), HOT no-change and
// HOT sale-change sweeps where the store has HOT hooks, an idle `due` poll, and the store's daily
// R2 archive. Cloud D1 is never touched.
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_getMiniflareWorkerOptions } from "wrangler";

const run = promisify(execFile);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const argv = process.argv.slice(2);
const take = (name, fallback) => {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const [, value] = argv.splice(index, 2);
  return value;
};
const cache = resolve(take("--cache", join(homedir(), ".cache/page-reader/page-reader.sqlite")));
const out = take("--out", undefined);
// Paced like a home-line collector: one read at a time, each answered after `--delay-ms`.
const delayMs = Number(take("--delay-ms", "250"));
const stores = argv;
if (stores.length === 0) {
  console.error("usage: replay-home-line-ledger.mjs [--cache <sqlite>] [--out <json>] <store>...");
  process.exit(2);
}

const temp = await mkdtemp(join(tmpdir(), "home-line-ledger-"));
const readLog = join(temp, "reads.jsonl");
const pageRead = join(temp, "page-read");
// Single-quoted so the shell expands nothing in a path.
const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
await writeFile(
  pageRead,
  `#!/bin/sh\nexec ${[process.execPath, resolve("scripts/page-read-replay.mjs"), "--cache", cache, "--log", readLog, "--delay-ms", delayMs].map(quote).join(" ")} "$@"\n`,
  { mode: 0o755 },
);

// Ctrl-C or a kill stops the collector, workerd and the temp dir with the run. Miniflare's own signal
// hook exits the process while workerd shuts down, so this runs first and removes the dir synchronously.
const stop = new AbortController();
let running;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.prependOnceListener(signal, () => {
    stop.abort();
    rmSync(temp, { recursive: true, force: true });
    void running?.dispose().finally(() => process.exit(130));
    if (running === undefined) process.exit(130);
  });
}

const bundle = await build({
  entryPoints: ["scripts/home-line-replay-worker.ts"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["browser", "module", "main"],
  external: ["cloudflare:*", "node:*"],
  outfile: join(temp, "worker.mjs"),
  logLevel: "error",
});
if (bundle.errors.length > 0) throw new Error("bundle failed");

const production = unstable_getMiniflareWorkerOptions("wrangler.jsonc", "production").workerOptions;
// The production bindings the ingest path uses. Workers AI and email always reach remote services
// and are left out (the replay counts any AI call); metering is counted in the wrapper.
const workerOptions = Object.fromEntries(
  ["compatibilityDate", "compatibilityFlags", "bindings", "r2Buckets", "d1Databases", "queueProducers", "queueConsumers", "durableObjects", "ratelimits"]
    .map((name) => [name, production[name]]),
);

// Reads the Worker makes itself go live only to public store search indexes (GMG's Algolia index).
// Every other host (storefront pages, webhook receivers, IGDB) gets a 503 and is counted, so a replay
// never reaches a store or a customer endpoint.
const LIVE_HOSTS = [/\.algolia\.net$/, /\.algolianet\.com$/];
const direct = {};
async function outbound(request) {
  const host = new URL(request.url).hostname;
  const count = (direct[host] ??= { reads: 0, statuses: {} });
  count.reads += 1;
  if (!LIVE_HOSTS.some((pattern) => pattern.test(host))) {
    count.statuses.refused = (count.statuses.refused ?? 0) + 1;
    return new Response("refused by the home-line replay", { status: 503 });
  }
  try {
    // Miniflare's Request comes from its own undici: rebuild it for Node's fetch.
    const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
    const response = await fetch(String(request.url), { method: request.method, headers: [...request.headers], body });
    count.statuses[response.status] = (count.statuses[response.status] ?? 0) + 1;
    return response;
  } catch (error) {
    count.statuses.error = (count.statuses.error ?? 0) + 1;
    count.lastError = String(error?.cause ?? error).slice(0, 200);
    throw error;
  }
}

async function startWorker(store, dir) {
  const secret = crypto.randomUUID();
  const key = crypto.randomUUID();
  const mf = (running = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      ...workerOptions,
      name: "home-line-ledger",
      modules: true,
      scriptPath: join(temp, "worker.mjs"),
      modulesRoot: temp,
      bindings: {
        ...workerOptions.bindings,
        // Opened the way a production activation opens a store: listed in INGEST_STORES with its own
        // key and dedicated ticket secret (live deployments never use the shared ticket secret).
        [`INGEST_KEY_${store.toUpperCase()}`]: key,
        [`INGEST_TICKET_SECRET_${store.toUpperCase()}`]: secret,
        INGEST_STORES: store,
        BATTLENET_INGEST: "on",
      },
      outboundService: outbound,
    }],
    host: "127.0.0.1",
    port: 0,
    d1Persist: join(dir, "d1"),
    r2Persist: join(dir, "r2"),
    durableObjectsPersist: join(dir, "do"),
  })));
  const url = await mf.ready;
  const db = await mf.getD1Database("DB");
  for (const migration of await readD1Migrations("migrations")) {
    await db.batch(migration.queries.map((sql) => db.prepare(sql)));
  }
  return { mf, url, db, key };
}

async function control(url, path) {
  const response = await fetch(new URL(path, url));
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

/** Waits until queued work has drained: no counter moves for `quietMs`. */
async function settle(url, quietMs = 8_000) {
  let last = "";
  let since = Date.now();
  for (;;) {
    const meter = await control(url, "/__replay/meter");
    const now = JSON.stringify([meter.d1, meter.r2, meter.queues, meter.queueInvocations]);
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) {
      return control(url, "/__replay/meter?reset=1");
    }
    await new Promise((done) => setTimeout(done, 1_000));
  }
}

function leaseNames(store, plan, now) {
  const names = { canary: [`canary:${store}:${6 * HOUR}:${Math.floor(now / (6 * HOUR))}`], full: [], hot: [] };
  for (const region of plan.regions) {
    if (plan.sweepEveryMs) names.full.push(`full:${store}:${region}:${Math.floor(now / plan.sweepEveryMs)}`);
    if (plan.hotSweepEveryMs) names.hot.push(`hot:${store}:${region}:${Math.floor(now / plan.hotSweepEveryMs)}`);
  }
  return names;
}

async function readsSince(offset) {
  const text = await readFile(readLog, "utf8").catch(() => "");
  const lines = text.slice(offset).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { offset: text.length, reads: lines.length, misses: lines.filter((line) => !line.hit).length };
}

async function phase(ctx, label, only, prepare) {
  const { store, plan, url, db, key } = ctx;
  const now = Date.now();
  const names = leaseNames(store, plan, now);
  // Free the store's slot leases only: used tickets are leases too (`ingest-ticket:`) and stay used.
  await db.prepare("DELETE FROM job_lease WHERE name GLOB 'canary:*' OR name GLOB 'full:*' OR name GLOB 'hot:*'").run();
  // Pages left unsettled by an earlier phase (a read missing from the cache) are not this phase's work.
  await db.prepare("UPDATE ingest_followup SET settled_at = ?1 WHERE settled_at IS NULL").bind(now).run();
  const blocked = Object.entries(names).filter(([kind]) => !only.includes(kind)).flatMap(([, list]) => list);
  for (const name of blocked) {
    await db.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)").bind(name, now + DAY).run();
  }
  if (prepare) await prepare(db, now);
  await settle(url, 2_000);
  const before = await readsSince(0);
  const started = performance.now();
  const { stdout, stderr } = await run(process.execPath, [resolve("scripts/collect-home-line.mjs"), store], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: ctx.dir, GDA_INGEST_URL: url.href, GDA_INGEST_KEY: key, PAGE_READ: pageRead, COLLECTOR_CONCURRENCY: "1" },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 3 * HOUR,
    signal: stop.signal,
  }).catch((error) => ({ stdout: error.stdout ?? "", stderr: `${error.stderr ?? ""}\nexit ${error.code}` }));
  const seconds = (performance.now() - started) / 1000;
  const meter = await settle(url);
  const after = await readsSince(before.offset);
  // A block signal (a parse-rate drop on a recorded page) backs the store off. It is recorded, then
  // cleared, so the next phase still replays its sweep.
  const health = await db.prepare("SELECT state, last_signal FROM store_health WHERE store = ?1").bind(store).first();
  await db.prepare("DELETE FROM store_health WHERE store = ?1").bind(store).run();
  const summary = stdout.split("\n").filter((line) => line.includes('"collector_run"')).map((line) => JSON.parse(line)).at(-1) ?? null;
  const failures = stderr.split("\n").filter((line) => line.includes("collector_read_failed")).length;
  const homeReads = Object.values(summary?.homeReadsByDay ?? {}).reduce((sum, count) => sum + count, 0);
  const result = { label, seconds: Math.round(seconds), health, summary, homeReads, cacheReads: after.reads, cacheMisses: after.misses, readFailures: failures, meter };
  console.error(JSON.stringify({ store, label, seconds: result.seconds, pages: summary?.pages, changes: summary?.changes, homeReads, misses: after.misses, rowsWritten: meter.d1.rowsWritten, rejections: meter.rejections, health: health?.state }));
  if (!summary) console.error(stderr.slice(-2_000));
  return result;
}

/** Every priced offer's current row moved up (and its low with it), so the next read of it is a new, lower price. */
async function priceDrop(store) {
  return (db, now) => db.prepare(
    `UPDATE price_current SET final_minor = final_minor + 100, initial_minor = max(initial_minor, final_minor + 100),
       low_minor = low_minor + 100, state_key = state_key || '|replay', changed_at = min(changed_at, ?2 - 1)
     WHERE store = ?1 AND status = 'priced'`,
  ).bind(store, now).run();
}

async function replay(store) {
  const dir = await mkdtemp(join(temp, `${store}-`));
  const { mf, url, db, key } = await startWorker(store, dir);
  try {
    const plan = await control(url, `/__replay/plan?store=${store}`);
    if (plan.fetchStep !== "home_proxy" || plan.mode !== "listing") throw new Error(`${store} is not a home-line listing store`);
    const now = Date.now();
    if (plan.canary) {
      // The production gate is open: six passes in a row, the last one an hour ago.
      await db.prepare(
        `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at, streak_runs, streak_slot, streak_hour)
         VALUES (?1, ?2, ?3, ?3, 6, 6, ?3, 6, ?4, ?4)`,
      ).bind(store, now - 36 * HOUR, now - HOUR, Math.floor((now - HOUR) / HOUR)).run();
    }
    const ctx = { store, plan, url, db, key, dir };
    const phases = [];
    if (plan.canary) phases.push(await phase(ctx, "canary", ["canary"]));
    phases.push(await phase(ctx, "full-cold", ["full"]));
    phases.push(await phase(ctx, "full-nochange", ["full"]));
    phases.push(await phase(ctx, "full-sale", ["full"], await priceDrop(store)));
    if (plan.hotSweepEveryMs) {
      phases.push(await phase(ctx, "hot-nochange", ["hot"]));
      phases.push(await phase(ctx, "hot-sale", ["hot"], await priceDrop(store)));
    }
    phases.push(await phase(ctx, "idle", []));
    const day = new Date().toISOString().slice(0, 10);
    const archive = await control(url, `/__replay/archive?store=${store}&day=${day}`);
    const archiveMeter = await settle(url, 2_000);
    const offers = await db.prepare("SELECT count(*) AS n, sum(status = 'priced') AS priced FROM price_current WHERE store = ?1").bind(store).first();
    return { store, plan, offers, phases, archive: { totals: archive, meter: archiveMeter } };
  } finally {
    running = undefined;
    await mf.dispose();
  }
}

const results = [];
try {
  for (const store of stores) results.push(await replay(store));
} finally {
  const output = JSON.stringify({ generatedAt: new Date().toISOString(), cache, direct, results }, null, 2);
  if (out) await writeFile(out, output);
  else console.log(output);
  await rm(temp, { recursive: true, force: true });
}
