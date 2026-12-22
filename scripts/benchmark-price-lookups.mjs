#!/usr/bin/env node
// Successful price lookups per CPU second, over HTTP through the whole Worker: key check, quota,
// metering, read cache and D1. Synthetic offers only; the Worker's outbound requests are refused.
//
//   node scripts/benchmark-price-lookups.mjs prepare --work <dir> base=<rev> candidate=.
//   node scripts/benchmark-price-lookups.mjs cpu     --work <dir> --seeds 1,2,3 --scenarios cold,warm,mixed <build>...
//   node scripts/benchmark-price-lookups.mjs counts  --work <dir> --seeds 1 <build>...
//   node scripts/benchmark-price-lookups.mjs parity  --work <dir> --seeds 1,2,3 base candidate
//
// `cpu` plays every named build side by side. Name one revision twice to see the noise. `--only gog-one`
// keeps one class of lookup, `--perf` also counts instructions, `--profile <file>` writes a V8 profile of
// each build and `--out <file>` appends the raw rows.
//
// `<build>-gateway`, `<build>-point` and `<build>-http` are bounds made from a prepared build. They
// answer with that build's own bodies: free after the key and quota checks, after one indexed D1
// read, and with no application code at all.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { open } from "node:fs/promises";
import http from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_getMiniflareWorkerOptions } from "wrangler";

const [command, ...argv] = process.argv.slice(2);
const take = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? fallback : argv.splice(at, 2)[1];
};
const work = resolve(take("work", "/dev/shm/price-lookups"));
const seeds = take("seeds", "1").split(",").map(Number);
const scenarios = take("scenarios", "cold,warm,mixed").split(",");
const out = take("out", undefined);
const profile = take("profile", undefined);
/** Also counts instructions with `perf`, which a busy shared machine moves far less than CPU time.
 *  Needs `sysctl kernel.perf_event_paranoid` at 1 or lower. */
const perf = argv.includes("--perf") && Boolean(argv.splice(argv.indexOf("--perf"), 1));
/** Keeps one class of lookup, to see where the time goes. */
const only = take("only", undefined);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 22, 12);
const STALE_AFTER_MS = 72 * HOUR;
const PRODUCTS = 10_000;
/** 1,100 requests a minute, the tested planning rate in docs/cost-performance.md. */
const STEP_MS = 60_000 / 1_100;
const KEYS = 8;
const BATCH = 25;
const CLASSES = ["steam-one", "gog-one", "steam-batch", "gog-batch"];
const CURRENCY = { us: "USD", gb: "GBP", de: "EUR", jp: "JPY", br: "BRL", ca: "CAD" };

const hash = (...parts) =>
  createHash("sha256").update(parts.join("\u0000")).digest().readUInt32BE(0);
const random = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};
const productId = (store, index) => String((store === "steam" ? 1_000 : 1_207_600_000) + index * 7);

// ---------------------------------------------------------------------------------------- fixture

/** Positions in each 400 products that hold an unusual offer. */
const ODD = {
  noPrice: 7,
  unavailable: 11,
  unsellable: 5,
  saleEnded: 3,
  saleEnding: 4,
  unconfirmed: 2,
  old: 1,
};

/** GOG's listing pages that hold a product: its own, and for a third the page it was on before. */
const gogPages = (index) => [
  `gog:us:game:${1 + Math.floor(index / 100)}`,
  ...(index % 3 === 0 ? [`gog:us:pack:${1 + Math.floor(((index * 21) % PRODUCTS) / 100)}`] : []),
];
/** A successful read confirms its whole page at one time. */
const readAt = (...page) => NOW - (1 + (hash("page", ...page) % 300)) * 60_000;
const steamReadAt = (region) => readAt("steam", region);

/** One product in one region. The oracle reads these fields and never the Worker's own code. */
function product(store, index, region) {
  const id = productId(store, index);
  const odd = index % 400;
  const pick = hash("product", store, id, region);
  const changes = region === "us" ? 1 + (pick % 36) : 1 + (pick % 7);
  const full = 499 + (pick % 90) * 100;
  const last = NOW - (1 + (pick % 1_400)) * HOUR;
  const history = [];
  for (let n = 0; n < changes; n++) {
    const roll = hash("change", id, region, n);
    const discount = n % 2 === 0 ? 0 : 10 + (roll % 8) * 10;
    history.push({
      at: last - (changes - 1 - n) * (9 + (pick % 23)) * DAY - (n === changes - 1 ? 0 : roll % DAY),
      status: "priced",
      initial: full,
      final: Math.round((full * (100 - discount)) / 100),
      discount,
      sellable: 1,
      saleEndsAt: null,
    });
  }
  const current = history.at(-1);
  if (odd === ODD.noPrice) Object.assign(current, { status: "no_price" });
  if (odd === ODD.unavailable) Object.assign(current, { status: "unavailable" });
  if (changes > 2 && odd === ODD.unsellable) history[0].sellable = 0;
  if (current.status === "priced" && odd === ODD.saleEnded) current.saleEndsAt = NOW - HOUR;
  if (current.status === "priced" && odd === ODD.saleEnding)
    current.saleEndsAt = NOW + 10_000 + (pick % 80_000);
  const unconfirmed = odd === ODD.unconfirmed;
  // A read that rejects a product keeps the product's earlier time.
  const rejected = odd === ODD.old;
  const confirmedAt = rejected
    ? NOW - STALE_AFTER_MS - HOUR
    : store === "steam"
      ? steamReadAt(region)
      : Math.max(...gogPages(index).map((page) => readAt(page)));
  let low = null;
  for (const [n, change] of history.entries()) {
    if (change.status !== "priced") continue;
    const before = history[n - 1];
    const continues = before?.status === "priced" && before.final === change.final;
    if (low === null || change.final < low.final || (change.final === low.final && !continues))
      low = { final: change.final, at: change.at };
  }
  return { store, id, region, history, current, confirmedAt, rejected, unconfirmed, low };
}

const populated = (store) => (store === "steam" ? Object.keys(CURRENCY) : ["us"]);

async function migrate(db) {
  for (const migration of await readD1Migrations("migrations"))
    await db.batch(migration.queries.map((sql) => db.prepare(sql)));
}

async function insertRows(db, sql, rows) {
  const statements = [];
  for (let at = 0; at < rows.length; at += 1_000)
    statements.push(db.prepare(sql).bind(JSON.stringify(rows.slice(at, at + 1_000))));
  for (let at = 0; at < statements.length; at += 8) await db.batch(statements.slice(at, at + 8));
}

const fields = (count) => Array.from({ length: count }, (_, n) => `value ->> ${n}`).join(", ");

async function seedDatabase(db, { formatKey, sha256Hex, steamCheckKeys }) {
  await migrate(db);
  // The seed writes the finished history, so the per-change triggers have nothing to maintain.
  const { results: triggers } = await db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN ('price_current', 'game_price_snapshot')",
    )
    .all();
  await db.batch(triggers.map(({ name }) => db.prepare(`DROP TRIGGER ${name}`)));
  const current = [];
  const snapshots = [];
  const slugs = [];
  const checks = new Map();
  const confirm = (store, region, key, id, at) => {
    const name = JSON.stringify([store, region, key]);
    if (!checks.has(name)) checks.set(name, {});
    checks.get(name)[id] = at;
  };
  for (const store of ["steam", "gog"]) {
    for (const region of populated(store)) {
      for (let index = 0; index < PRODUCTS; index++) {
        const row = product(store, index, region);
        const amounts = (change) =>
          change.status === "priced"
            ? [CURRENCY[region], change.initial, change.final, change.discount]
            : [null, null, null, null];
        for (const change of row.history)
          snapshots.push([
            ...[store, row.id, region, change.at, change.status, ...amounts(change)],
            ...[
              change.saleEndsAt,
              `${change.status}:${change.final}:${change.at}`,
              change.sellable,
            ],
          ]);
        current.push([
          ...[store, row.id, region, row.current.at, row.current.status, ...amounts(row.current)],
          ...[row.current.saleEndsAt, `${row.current.status}:${row.current.final}`, 1],
          row.history[0].at,
          ...(row.low ? [CURRENCY[region], row.low.final, row.low.at] : [null, null, null]),
        ]);
        if (store === "gog" && index % 2 === 0) slugs.push([store, row.id, `game_${index}`, NOW]);
        if (row.unconfirmed) continue;
        const at = (time) => (row.rejected ? row.confirmedAt : time);
        if (store === "steam") {
          const [cold, ...hot] = steamCheckKeys(row.id);
          confirm(store, region, cold, row.id, at(steamReadAt(region)));
          if (index < 500)
            for (const key of hot.slice(0, 5))
              confirm(store, region, key, row.id, at(steamReadAt(region) - HOUR));
        } else {
          for (const page of gogPages(index))
            confirm(store, region, page, row.id, at(readAt(page)));
        }
      }
    }
  }
  await insertRows(
    db,
    `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
       final_minor, discount_percent, sale_ends_at, state_key, api_sellable, source_route, fetch_step, source_ref)
     SELECT ${fields(12)}, 'store_api', 'direct', 'synthetic' FROM json_each(?1)`,
    snapshots,
  );
  await insertRows(
    db,
    `INSERT INTO price_current (store, product_id, region, changed_at, status, currency, initial_minor, final_minor,
       discount_percent, sale_ends_at, state_key, api_sellable, first_seen_at, low_currency, low_minor, low_since,
       source_route, fetch_step, source_ref)
     SELECT ${fields(16)}, 'store_api', 'direct', 'synthetic' FROM json_each(?1)`,
    current,
  );
  await insertRows(
    db,
    `INSERT INTO store_product_slug (store, product_id, slug, observed_at) SELECT ${fields(4)} FROM json_each(?1)`,
    slugs,
  );
  for (const [name, confirmed] of checks) {
    const times = Object.values(confirmed);
    await db
      .prepare(
        `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6)`,
      )
      .bind(...JSON.parse(name), Math.max(...times), JSON.stringify(confirmed), times.length)
      .run();
  }
  await db.batch(triggers.map(({ sql }) => db.prepare(sql)));

  const keys = {};
  const account = async (name, plan, extra = {}) => {
    const id = createHash("sha256")
      .update(name)
      .digest("hex")
      .replace(/[^a-f2-7]/g, "a")
      .slice(0, 16);
    const plaintext = formatKey(
      "test",
      id,
      createHash("sha256").update(`secret:${name}`).digest("hex").slice(0, 32),
    );
    await db.batch([
      db
        .prepare(
          `INSERT INTO accounts (id, name, plan, status, rpm_override, quota_override, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
        )
        .bind(
          `acct_${id}`,
          name,
          plan,
          extra.suspended ? "suspended" : "active",
          extra.rpm ?? null,
          extra.quota ?? null,
          new Date(NOW - 30 * DAY).toISOString(),
        ),
      db
        .prepare(
          `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at, expires_at)
           VALUES (?1, ?2, 'default', ?3, ?4, ?5, ?6, ?7)`,
        )
        .bind(
          id,
          `acct_${id}`,
          await sha256Hex(plaintext),
          plaintext.slice(-4),
          extra.revoked ? "revoked" : "active",
          new Date(NOW - 30 * DAY).toISOString(),
          extra.expiresAt ? new Date(extra.expiresAt).toISOString() : null,
        ),
    ]);
    keys[name] = plaintext;
  };
  for (let n = 0; n < KEYS; n++) await account(`pro-${n}`, "pro");
  await account("free", "free");
  await account("starter", "starter");
  await account("small-quota", "pro", { quota: 5 });
  await account("suspended", "pro", { suspended: true });
  await account("revoked", "pro", { revoked: true });
  await account("expiring", "pro", { expiresAt: NOW + 20_000 });
  return {
    keys,
    rows: { current: current.length, snapshots: snapshots.length, checks: checks.size },
  };
}

// ----------------------------------------------------------------------------------------- builds

/** The clock moves only when a request says so, so every build sees the same time for a request. */
const CLOCK = `
globalThis.__bench = { now: ${NOW} };
Date.now = () => globalThis.__bench.now;
`;

const entry = (source, body) => `
import "bench:clock";
import worker from ${JSON.stringify(join(source, "src/index.ts"))};
export { AccountLimiter, IgdbImageMirror } from ${JSON.stringify(join(source, "src/index.ts"))};
const advance = (request) => {
  const at = Number(request.headers.get("x-bench-now"));
  if (at > globalThis.__bench.now) globalThis.__bench.now = at;
};
${body}
`;

const PLAIN = `
export default {
  fetch(request, env, ctx) { advance(request); return worker.fetch(request, env, ctx); },
};`;

const HTTP_ONLY = `
const memo = new Map();
export default {
  async fetch(request, env, ctx) {
    advance(request);
    const body = memo.get(request.url);
    if (body !== undefined) return new Response(body, { headers: { "Content-Type": "application/json" } });
    const response = await worker.fetch(request, env, ctx);
    if (response.status === 200) memo.set(request.url, await response.clone().text());
    return response;
  },
};`;

/** Counts downstream work and records metering. Never used for a CPU number. */
const COUNTED = `
const fresh = () => ({ d1Trips: 0, d1Statements: 0, d1RowsRead: 0, d1RowsWritten: 0, d1Bytes: 0, limiterCalls: 0,
  digests: 0, cacheMatches: 0, cachePuts: 0, meterPoints: 0 });
let counts = fresh();
let meters = [];
const encoder = new TextEncoder();
const seen = (results) => {
  counts.d1Trips++;
  for (const { results: rows, meta } of results) {
    counts.d1Statements++;
    counts.d1RowsRead += meta.rows_read;
    counts.d1RowsWritten += meta.rows_written;
    counts.d1Bytes += encoder.encode(JSON.stringify(rows)).byteLength;
  }
};
class Statement {
  constructor(target) { this.target = target; }
  bind(...values) { return new Statement(this.target.bind(...values)); }
  async all() { const result = await this.target.all(); seen([result]); return result; }
  async run() { const result = await this.target.run(); seen([result]); return result; }
  async first(name) {
    const result = await this.all();
    const row = result.results[0];
    return row === undefined ? null : name === undefined ? row : row[name];
  }
}
const countDb = (db) => ({
  prepare: (sql) => new Statement(db.prepare(sql)),
  async batch(statements) {
    const results = await db.batch(statements.map(({ target }) => target));
    seen(results);
    return results;
  },
  withSession: (mode) => countDb(db.withSession(mode)),
});
const digest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = (...args) => { counts.digests++; return digest(...args); };
const open = caches.open.bind(caches);
caches.open = async (name) => {
  const cache = await open(name);
  return {
    match: (request) => { counts.cacheMatches++; return cache.match(request); },
    put: (request, response) => { counts.cachePuts++; return cache.put(request, response); },
  };
};
let wrapped;
const wrap = (env) => (wrapped ??= {
  ...env,
  DB: countDb(env.DB),
  LIMITER: {
    idFromName: (name) => env.LIMITER.idFromName(name),
    get(id) {
      const stub = env.LIMITER.get(id);
      return {
        acquire: (request) => { counts.limiterCalls++; return stub.acquire(request); },
        returnUnits: (...args) => { counts.limiterCalls++; return stub.returnUnits(...args); },
      };
    },
  },
  METERING: { writeDataPoint(point) { counts.meterPoints++; meters.push(point); } },
});
export default {
  async fetch(request, env, ctx) {
    advance(request);
    const { pathname } = new URL(request.url);
    if (pathname === "/__bench/take") {
      const taken = { counts, meters };
      counts = fresh();
      meters = [];
      return Response.json(taken);
    }
    if (pathname === "/__bench/sql") {
      const { sql, values } = await request.json();
      return Response.json((await env.DB.prepare(sql).bind(...values).run()).meta);
    }
    return worker.fetch(request, wrap(env), ctx);
  },
};`;

const CLIENT_HEADERS = `{ "Content-Type": "application/json", "Cache-Control": "private, no-store", "X-Read-Cache": "isolate" }`;

/** A price handler that costs nothing once it has answered a URL. */
const FREE_HANDLER = `
const memo = new Map();
const bounded = (handler) => async (c) => {
  const body = memo.get(c.url.href);
  if (body !== undefined) return new Response(body, { headers: ${CLIENT_HEADERS} });
  const response = await handler(c);
  if (response.status === 200) memo.set(c.url.href, await response.clone().text());
  return response;
};`;

/** A price handler that makes one indexed read of a finished body. */
const POINT_HANDLER = `
const bounded = (handler) => async (c) => {
  const row = await c.db.prepare("SELECT body FROM bench_body WHERE url = ?1").bind(c.url.href).first();
  if (row !== null) return new Response(row.body, { headers: ${CLIENT_HEADERS} });
  const response = await handler(c);
  if (response.status === 200)
    await c.env.DB.prepare("INSERT INTO bench_body VALUES (?1, ?2) ON CONFLICT DO NOTHING")
      .bind(c.url.href, await response.clone().text()).run();
  return response;
};`;

const boundPlugin = (source, handler) => ({
  name: "bound",
  setup(builder) {
    builder.onLoad({ filter: /src\/prices\/read\.ts$/ }, ({ path }) => {
      const text = readFileSync(path, "utf8");
      const renamed = text.replace("export const priceHandlers = {", "const realPriceHandlers = {");
      assert.notEqual(renamed, text, `${source}: priceHandlers moved`);
      return {
        loader: "ts",
        contents: `${renamed}\n${handler}\nexport const priceHandlers = { ...realPriceHandlers,
          list: bounded(realPriceHandlers.list), product: bounded(realPriceHandlers.product) } as any;`,
      };
    });
  },
});

async function bundle(source, body, outfile, plugins = []) {
  await build({
    stdin: { contents: entry(source, body), resolveDir: source, loader: "ts" },
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    external: ["cloudflare:*", "node:*"],
    nodePaths: [resolve("node_modules")],
    outfile,
    logLevel: "error",
    plugins: [
      {
        name: "clock",
        setup(builder) {
          builder.onResolve({ filter: /^bench:clock$/ }, () => ({
            path: "clock",
            namespace: "bench",
          }));
          builder.onLoad({ filter: /.*/, namespace: "bench" }, () => ({ contents: CLOCK }));
        },
      },
      ...plugins,
    ],
  });
}

const BUNDLED = ["src", "package.json", "packages/client/package.json"];

async function prepare(specs) {
  mkdirSync(work, { recursive: true });
  const info = { builds: {} };
  for (const spec of specs) {
    const [name, rev] = spec.split("=");
    const source = join(work, "source", name);
    rmSync(source, { recursive: true, force: true });
    mkdirSync(source, { recursive: true });
    if (rev === ".")
      for (const path of BUNDLED) cpSync(path, join(source, path), { recursive: true });
    else {
      const archive = join(work, `${name}.tar`);
      execFileSync("git", ["archive", "--output", archive, rev, ...BUNDLED]);
      execFileSync("tar", ["-xf", archive, "-C", source]);
      rmSync(archive);
    }
    const digest = createHash("sha256");
    for (const file of readdirSync(join(source, "src"), { recursive: true }).sort()) {
      const path = join(source, "src", file);
      if (/\.\w+$/.test(file)) digest.update(file).update(readFileSync(path));
    }
    info.builds[name] = {
      revision:
        rev === "."
          ? "working tree"
          : execFileSync("git", ["rev-parse", rev], { encoding: "utf8" }).trim(),
      sourceSha256: digest.digest("hex"),
    };
    await Promise.all([
      bundle(source, PLAIN, join(work, `${name}.mjs`)),
      bundle(source, COUNTED, join(work, `${name}.counted.mjs`)),
      bundle(source, HTTP_ONLY, join(work, `${name}-http.mjs`)),
      bundle(source, PLAIN, join(work, `${name}-gateway.mjs`), [boundPlugin(source, FREE_HANDLER)]),
      bundle(source, PLAIN, join(work, `${name}-point.mjs`), [boundPlugin(source, POINT_HANDLER)]),
    ]);
  }
  if (!existsSync(join(work, "keys.json"))) {
    const helpers = join(work, "helpers.mjs");
    const source = join(work, "source", specs[0].split("=")[0]);
    await build({
      stdin: {
        contents: `export { formatKey, sha256Hex } from "./src/keys.ts"; export { steamCheckKeys } from "./src/prices/heat.ts";`,
        resolveDir: source,
      },
      bundle: true,
      format: "esm",
      platform: "node",
      external: ["cloudflare:*"],
      nodePaths: [resolve("node_modules")],
      outfile: helpers,
      logLevel: "error",
    });
    const worker = await start("seed", {
      script: "export default { fetch: () => new Response() }",
    });
    try {
      const { keys, rows } = await seedDatabase(
        await worker.mf.getD1Database("DB"),
        await import(pathToFileURL(helpers).href),
      );
      await (
        await worker.mf.getD1Database("DB")
      )
        .prepare("CREATE TABLE bench_body (url TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID")
        .run();
      writeFileSync(join(work, "keys.json"), JSON.stringify(keys));
      info.rows = rows;
    } finally {
      await worker.stop();
    }
  }
  console.log(JSON.stringify(info));
  return info;
}

// ----------------------------------------------------------------------------------------- worker

const workerPids = () =>
  execFileSync("ps", ["-o", "pid=,comm=", "--ppid", String(process.pid)], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes("workerd"))
    .map((line) => Number.parseInt(line, 10));

/** Each run gets new limiter and cache storage. Only the D1 files come from `database`. */
async function start(name, { script, database = "seed", inspector = false } = {}) {
  const d1 = join(work, "db", database);
  mkdirSync(d1, { recursive: true });
  const root = mkdtempSync(join(work, "run-"));
  const before = workerPids();
  symlinkSync(d1, join(root, "d1"));
  const local = unstable_getMiniflareWorkerOptions("wrangler.jsonc").workerOptions;
  const names = [
    "compatibilityDate",
    "compatibilityFlags",
    "bindings",
    "r2Buckets",
    "queueProducers",
    "durableObjects",
  ];
  const options =
    script === undefined ? Object.fromEntries(names.map((key) => [key, local[key]])) : {};
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "bench",
          compatibilityDate: local.compatibilityDate,
          ...options,
          modules: true,
          script: script ?? readFileSync(join(work, `${name}.mjs`), "utf8"),
          d1Databases: { DB: "bench" },
          ...(script === undefined && {
            analyticsEngineDatasets: { METERING: { dataset: "bench" } },
            ratelimits: {
              AUTH_LIMITER: { namespace_id: "1", simple: { limit: 1_000_000, period: 10 } },
              IMAGE_LIMITER: { namespace_id: "2", simple: { limit: 1_000_000, period: 10 } },
              SIGNUP_LIMITER: { namespace_id: "3", simple: { limit: 1_000_000, period: 60 } },
            },
          }),
          outboundService: () => new Response("refused by the benchmark", { status: 503 }),
          unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }],
        },
      ],
      host: "127.0.0.1",
      port: 0,
      resourcePersistencePath: root,
      handleRuntimeStdio: (stdout, stderr) => {
        stdout.resume();
        stderr.pipe(process.stderr);
      },
      ...(inspector && { inspectorPort: 0 }),
    }),
  );
  await mf.ready;
  const pids = workerPids().filter((pid) => !before.includes(pid));
  assert.equal(pids.length, 1, "expected one new workerd process");
  const url = script === undefined ? await mf.unsafeGetDirectURL("bench") : undefined;
  const stop = async () => {
    await mf.dispose();
    rmSync(root, { recursive: true, force: true });
  };
  return { mf, url, pid: pids[0], stop };
}

/** Nanoseconds the Worker process has spent on a CPU, over all of its threads. */
function cpuNanoseconds(pid) {
  let total = 0;
  for (const task of readdirSync(`/proc/${pid}/task`))
    total += Number(readFileSync(`/proc/${pid}/task/${task}/schedstat`, "utf8").split(" ")[0]);
  return total;
}

/** The same total from the kernel's 10 ms ticks, which also covers threads that ended. */
function cpuTicks(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const [user, system] = stat
    .slice(stat.lastIndexOf(")") + 2)
    .split(" ")
    .slice(11, 13);
  return (Number(user) + Number(system)) * 10_000_000;
}

function client(url) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let sequence = 0;
  const send = ({ path, key, now, method = "GET", headers = {}, body }) =>
    new Promise((done, fail) => {
      const started = process.hrtime.bigint();
      const request = http.request(
        new URL(path, url),
        {
          agent,
          method,
          headers: {
            Host: "game-data-api.test",
            ...(key && { Authorization: `Bearer ${key}` }),
            "CF-Connecting-IP": "192.0.2.1",
            "CF-Ray": (++sequence).toString(16).padStart(16, "0"),
            "x-bench-now": String(Math.floor(now)),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("error", fail);
          response.on("end", () =>
            done({
              status: response.statusCode,
              headers: response.headers,
              body: Buffer.concat(chunks).toString("utf8"),
              ms: Number(process.hrtime.bigint() - started) / 1e6,
            }),
          );
        },
      );
      request.on("error", fail);
      request.end(body);
    });
  return { send, close: () => agent.destroy() };
}

// --------------------------------------------------------------------------------------- workload

const PRODUCT_INDEXES = Array.from({ length: PRODUCTS }, (_, index) => index);

const pathFor = (kind, indexes) => {
  const [store, shape] = kind.split("-");
  const ids = indexes.map((index) => productId(store, index));
  return shape === "one"
    ? `/v1/prices/${store}/${ids[0]}?region=us`
    : `/v1/prices/${store}?region=us&ids=${ids.join(",")}`;
};

/** `count` lookups of one class that share no product with each other. */
function distinct(kind, count, next, products = PRODUCT_INDEXES) {
  const size = kind.endsWith("batch") ? BATCH : 1;
  const order = [...products];
  for (let at = 0; at < count * size; at++) {
    const other = at + Math.floor(next() * (order.length - at));
    [order[at], order[other]] = [order[other], order[at]];
  }
  return Array.from({ length: count }, (_, at) => {
    const indexes = order.slice(at * size, (at + 1) * size);
    return { kind, indexes, path: pathFor(kind, indexes) };
  });
}

/**
 * cold: a new process asks for each product once, so every read cache misses.
 * warm: 96 popular lookups repeat inside their 60 s cache life, so every read cache hits.
 * mixed: three of four lookups are popular and one is new, across several cache lives.
 */
function workload(scenario, seed) {
  const { windows } = everyClass(scenario, seed);
  const keep = (requests) => requests.filter(({ kind }) => only === undefined || kind === only);
  return {
    windows: windows.map(({ prime, requests }) => ({
      prime: keep(prime),
      requests: keep(requests),
    })),
  };
}

function everyClass(scenario, seed) {
  const next = random(hash("workload", scenario, seed));
  const popular = CLASSES.map((kind) =>
    distinct(kind, 24, next, scenario === "warm" ? cacheable(kind.split("-")[0]) : undefined),
  );
  const tail = CLASSES.map((kind) => distinct(kind, 150, next));
  const requests = [];
  if (scenario === "cold") {
    for (let n = 0; n < 150; n++) for (const list of tail) requests.push(list[n]);
    return { windows: [{ prime: [], requests }] };
  }
  if (scenario === "warm") {
    const windows = Array.from({ length: 4 }, () => ({
      prime: popular.flat(),
      requests: Array.from({ length: 900 }, (_, n) => popular[n % 4][Math.floor(next() * 24)]),
    }));
    return { windows };
  }
  for (let n = 0; n < 2_400; n++) {
    const kind = n % 4;
    requests.push(
      Math.floor(n / 4) % 4 === 3
        ? tail[kind][Math.floor(n / 16)]
        : popular[kind][Math.floor(next() * 24)],
    );
  }
  return { windows: [{ prime: popular.flat(), requests }] };
}

/** A response with a stale or ending offer is not cached for its full life, so these always can be. */
const cacheable = (store) =>
  PRODUCT_INDEXES.filter(
    (index) => expected(product(store, index, "us"), NOW).expiresAt > NOW + 30 * 60_000,
  );

const iso = (at) => (at === null ? null : new Date(at).toISOString());

/** What the fixture says a price must be. `at` is when the cached body was produced. */
function expected(row, at) {
  const confirmed = Math.max(row.unconfirmed ? 0 : row.confirmedAt, row.current.at);
  const expiresAt = Math.min(confirmed + STALE_AFTER_MS + 1, row.current.saleEndsAt ?? Infinity);
  const stale = expiresAt <= at;
  return {
    status: stale ? "stale" : row.current.status,
    final: stale || row.current.status !== "priced" ? null : row.current.final,
    changedAt: iso(row.current.at),
    checkedAt: iso(confirmed),
    age: Math.max(0, Math.floor((at - confirmed) / 1000)),
    expiresAt,
  };
}

/** Counts the prices in a response that match the fixture. A wrong or missing price throws. */
function successfulLookups({ kind, indexes, path }, response, now) {
  assert.equal(response.status, 200, `${path}: ${response.status} ${response.body}`);
  const body = JSON.parse(response.body);
  const [store, shape] = kind.split("-");
  const items = shape === "one" ? [body] : body.items;
  assert.equal(items.length, indexes.length, path);
  for (const [position, index] of indexes.entries()) {
    const row = product(store, index, "us");
    const item = items[position];
    assert.equal(item.productId, row.id, path);
    const [price] = item.prices;
    const producedAt = Date.parse(price.checkedAt) + price.checked_ago_seconds * 1000;
    // A cached body may be up to 60 s old and may not outlive a sale end or the 72 h limit.
    assert.ok(
      now - producedAt < 61_000 && producedAt <= now + 1,
      `${path}: ${price.checked_ago_seconds}`,
    );
    const want = expected(row, now);
    assert.deepEqual(
      [price.status, price.price?.finalMinor ?? null, price.changedAt, price.checkedAt],
      [want.status, want.final, want.changedAt, want.checkedAt],
      `${path} at ${iso(now)}`,
    );
  }
  return indexes.length;
}

const percentile = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
const isBound = (name) => /-(gateway|point|http)$/.test(name);

/** Counts one process's instructions, kernel included, until it is called back. perf answers each command it obeys. */
async function countInstructions(pid) {
  const directory = mkdtempSync(join(work, "perf-"));
  const [control, answer] = ["control", "answer"].map((name) => join(directory, name));
  execFileSync("mkfifo", [control, answer]);
  const [commands, answers] = await Promise.all([open(control, "r+"), open(answer, "r+")]);
  const child = spawn(
    "perf",
    [
      "stat",
      "-x,",
      "-D",
      "-1",
      "--control",
      `fifo:${control},${answer}`,
      "-e",
      "instructions,cycles",
      "-p",
      String(pid),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let text = "";
  child.stderr.on("data", (chunk) => (text += chunk));
  const closed = once(child, "close");
  const tell = async (word) => {
    await commands.write(`${word}\n`);
    await answers.read(Buffer.alloc(16), 0, 16);
  };
  await tell("enable");
  return async () => {
    await tell("disable");
    child.kill("SIGINT");
    await closed;
    await Promise.all([commands.close(), answers.close()]);
    rmSync(directory, { recursive: true });
    const rows = text.split("\n").map((line) => line.split(","));
    return Object.fromEntries(
      ["instructions", "cycles"].map((event) => {
        const count = Number(rows.find((row) => row[2]?.startsWith(event))?.[0]);
        assert.ok(count > 0, `perf counted no ${event}: ${text}`);
        return [event, count];
      }),
    );
  };
}

/** Requests one build answers before the next build takes its turn. */
const TURN = 60;

/**
 * Plays one workload on every build at the same time, in short turns. A shared machine's speed drifts
 * by up to a third within minutes, and turns make that drift reach every build alike.
 */
async function measure(names, scenario, seed) {
  const keys = JSON.parse(readFileSync(join(work, "keys.json"), "utf8"));
  const { windows } = workload(scenario, seed);
  if (names.some((name) => name.endsWith("-point")) && !existsSync(join(work, "db/point")))
    cpSync(join(work, "db/seed"), join(work, "db/point"), { recursive: true });
  const runs = [];
  try {
    for (const name of names) {
      const worker = await start(name, {
        database: name.endsWith("-point") ? "point" : "seed",
        inspector: profile !== undefined,
      });
      const run = { name, worker, ...client(worker.url), now: NOW, turn: 0, timings: [] };
      runs.push(run);
      run.ask = ({ path }) =>
        run.send({ path, key: keys[`pro-${run.turn++ % KEYS}`], now: (run.now += STEP_MS) });
      run.result = {
        build: name,
        scenario,
        seed,
        ...(only === undefined ? {} : { only }),
        requests: 0,
        lookups: 0,
        errors: 0,
        cpuMs: 0,
        tickMs: 0,
        cache: {},
      };
      assert.equal((await run.send({ path: "/v1/health", now: NOW })).status, 200);
      // A bound answers with bodies the build made, so it makes them before the clock starts.
      if (isBound(name))
        for (const request of windows.flatMap((window) => window.requests)) await run.ask(request);
      if (profile !== undefined) run.recorder = await startProfile(worker.mf);
    }
    for (const { prime, requests } of windows) {
      for (const run of runs) {
        run.now = Math.ceil((run.now + 1) / 60_000) * 60_000;
        for (const request of prime) await run.ask(request);
        run.answers = [];
      }
      if (perf) for (const run of runs) run.counted = await countInstructions(run.worker.pid);
      for (const run of runs) {
        run.ticks = cpuTicks(run.worker.pid);
        run.cpu = cpuNanoseconds(run.worker.pid);
      }
      for (let from = 0; from < requests.length; from += TURN) {
        const first = (from / TURN + seed) % runs.length;
        for (const run of [...runs.slice(first), ...runs.slice(0, first)])
          for (const request of requests.slice(from, from + TURN))
            run.answers.push({ request, response: await run.ask(request), at: run.now });
      }
      for (const run of runs) {
        run.result.cpuMs += (cpuNanoseconds(run.worker.pid) - run.cpu) / 1e6;
        run.result.tickMs += (cpuTicks(run.worker.pid) - run.ticks) / 1e6;
      }
      for (const { counted, result } of runs)
        if (counted)
          for (const [event, count] of Object.entries(await counted()))
            result[event] = (result[event] ?? 0) + count;
      for (const { name, result, answers, timings } of runs)
        for (const { request, response, at } of answers) {
          result.requests++;
          if (response.status !== 200) result.errors++;
          // A bound repeats an old body on purpose, so only its status and shape can be checked.
          result.lookups += isBound(name)
            ? request.indexes.length
            : successfulLookups(request, response, at);
          const source = response.headers["x-read-cache"] ?? "none";
          result.cache[source] = (result.cache[source] ?? 0) + 1;
          timings.push(response.ms);
        }
    }
    for (const { name, recorder } of runs)
      if (recorder)
        writeFileSync(`${profile}.${name}.cpuprofile`, JSON.stringify(await recorder.stop()));
  } finally {
    for (const { close, worker } of runs) {
      close();
      await worker.stop();
    }
  }
  return runs.map(({ result, timings }) => {
    assert.equal(result.errors, 0);
    timings.sort((a, b) => a - b);
    result.lookupsPerCpuSecond = result.lookups / (result.cpuMs / 1000);
    result.cpuMsPerRequest = result.cpuMs / result.requests;
    if (perf) result.instructionsPerRequest = Math.round(result.instructions / result.requests);
    result.latencyMs = Object.fromEntries(
      [0.5, 0.95, 0.99].map((p) => [`p${p * 100}`, percentile(timings, p)]),
    );
    return result;
  });
}

async function startProfile(mf) {
  const base = await mf.getInspectorURL();
  const targets = await (await fetch(new URL("/json", String(base).replace("ws", "http")))).json();
  const socket = new WebSocket(
    targets.find(({ id }) => /bench/.test(id))?.webSocketDebuggerUrl ??
      targets[0].webSocketDebuggerUrl,
  );
  await new Promise((done) => socket.addEventListener("open", done, { once: true }));
  let id = 0;
  const call = (method, params) =>
    new Promise((done) => {
      const own = ++id;
      const listen = ({ data }) => {
        const message = JSON.parse(data);
        if (message.id !== own) return;
        socket.removeEventListener("message", listen);
        done(message.result);
      };
      socket.addEventListener("message", listen);
      socket.send(JSON.stringify({ id: own, method, params }));
    });
  await call("Profiler.enable");
  await call("Profiler.setSamplingInterval", { interval: 100 });
  await call("Profiler.start");
  return {
    async stop() {
      const { profile: taken } = await call("Profiler.stop");
      socket.close();
      return taken;
    },
  };
}

const emit = (row) => {
  console.log(JSON.stringify(row));
  if (out) appendFileSync(out, `${JSON.stringify(row)}\n`);
};

async function cpu(builds) {
  for (const seed of seeds)
    for (const scenario of scenarios)
      for (const row of await measure(builds, scenario, seed)) emit(row);
}

async function counts(builds) {
  const keys = JSON.parse(readFileSync(join(work, "keys.json"), "utf8"));
  for (const seed of seeds)
    for (const scenario of scenarios)
      for (const name of builds) {
        const worker = await start(`${name}.counted`);
        const { send, close } = client(worker.url);
        try {
          let now = NOW;
          let turn = 0;
          const ask = ({ path }) =>
            send({ path, key: keys[`pro-${turn++ % KEYS}`], now: (now += STEP_MS) });
          const takeCounts = async () =>
            JSON.parse((await send({ path: "/__bench/take", now })).body).counts;
          const total = {};
          let requests = 0;
          for (const window of workload(scenario, seed).windows) {
            now = Math.ceil((now + 1) / 60_000) * 60_000;
            for (const request of window.prime) await ask(request);
            await takeCounts();
            for (const request of window.requests) {
              successfulLookups(request, await ask(request), now);
              requests++;
            }
            for (const [key, value] of Object.entries(await takeCounts()))
              total[key] = (total[key] ?? 0) + value;
          }
          emit({ build: name, scenario, seed, requests, ...total });
        } finally {
          close();
          await worker.stop();
        }
      }
}

// ----------------------------------------------------------------------------------------- parity

/** Every kind of answer the price routes give, on one timeline that crosses cache and sale ends. */
function parityScript(seed) {
  const next = random(hash("parity", seed));
  const index = () => Math.floor(next() * PRODUCTS);
  const special = Object.values(ODD).flatMap((at) => [
    at,
    at + 400 * (1 + Math.floor(next() * 24)),
  ]);
  const steps = [];
  const add = (path, key = `pro-${steps.length % KEYS}`, extra = {}) =>
    steps.push({ path, key, ...extra });
  for (const store of ["steam", "gog"]) {
    for (const at of [...special, ...Array.from({ length: 20 }, index)]) {
      add(`/v1/prices/${store}/${productId(store, at)}?region=us`);
      add(`/v1/prices/${store}/${productId(store, at)}`);
    }
    for (let n = 0; n < 6; n++) {
      const ids = Array.from({ length: n < 3 ? 25 : 100 }, index).map((at) => productId(store, at));
      add(`/v1/prices/${store}?region=us&ids=${ids.join(",")}`);
      add(`/v1/prices/${store}?ids=${ids.slice(0, 10).join(",")}`);
      add(`/v1/prices/${store}?region=us&ids=${ids[0]},nope,999999999,${ids[1]},${ids[0]}`);
    }
    add(`/v1/prices/${store}?region=us&limit=100`);
    add(`/v1/prices/${store}?region=us&limit=50&after=${productId(store, index())}`);
    for (const at of [index(), index(), 5])
      for (const key of ["pro-0", "free", "starter"])
        add(`/v1/prices/${store}/${productId(store, at)}/history?region=us&limit=5`, key);
    add(`/v1/prices/${store}/${productId(store, index())}?region=zz`);
    add(`/v1/prices/${store}/not-an-id?region=us`);
    add(`/v1/prices/${store}/999999999?region=us`);
    add(`/v1/prices/${store}?region=us&ids=`);
    add(`/v1/prices/${store}?region=us&ids=1&limit=5`);
    add(
      `/v1/prices/${store}?region=us&ids=${Array.from({ length: 101 }, (_, n) => n + 1).join(",")}`,
    );
  }
  add("/v1/prices/nowhere/1?region=us");
  add(`/v1/prices/steam/${productId("steam", 1)}?region=us`, null);
  add(`/v1/prices/steam/${productId("steam", 1)}?region=us`, "malformed");
  for (const key of ["revoked", "suspended"])
    add(`/v1/prices/steam/${productId("steam", 1)}?region=us`, key);
  for (let n = 0; n < 8; n++)
    add(`/v1/prices/steam/${productId("steam", 12)}?region=us`, "small-quota");
  for (let n = 0; n < 70; n++) add(`/v1/prices/gog/${productId("gog", 12)}?region=us`, "free");
  for (let n = 0; n < 3; n++)
    add(`/v1/prices/gog/${productId("gog", 12)}?region=us`, "expiring", { gap: 9_000 });
  // The same lookups again, before and after their cached bodies end.
  const repeat = steps.slice(0, 40);
  steps.push(...repeat.map((step) => ({ ...step, gap: 700 })));
  steps.push(
    { write: ["steam", productId("steam", 12)] },
    { write: ["gog", productId("gog", 12)] },
  );
  for (let n = 0; n < 12; n++)
    for (const store of ["steam", "gog"])
      add(`/v1/prices/${store}/${productId(store, 12)}?region=us`, "pro-1", { gap: 6_000 });
  steps.push(...repeat);
  return steps;
}

const WRITES = [
  [
    "UPDATE price_current SET status = 'priced', currency = 'USD', initial_minor = 1000, final_minor = 123, discount_percent = 88, state_key = 'changed', changed_at = ?3, sale_ends_at = NULL WHERE store = ?1 AND product_id = ?2 AND region = 'us'",
    (at) => at,
  ],
  [
    "UPDATE price_check SET confirmed = json_set(confirmed, '$.\"' || ?2 || '\"', ?3), last_success_at = ?3 WHERE store = ?1 AND region = 'us' AND json_extract(confirmed, '$.\"' || ?2 || '\"') IS NOT NULL",
    (at) => at + 1,
  ],
];

async function play(name, seed) {
  const keys = JSON.parse(readFileSync(join(work, "keys.json"), "utf8"));
  const database = `parity-${name}-${seed}`;
  cpSync(join(work, "db/seed"), join(work, "db", database), { recursive: true });
  const worker = await start(`${name}.counted`, { database });
  const { send, close } = client(worker.url);
  const answers = [];
  try {
    let now = NOW;
    for (const step of parityScript(seed)) {
      now += step.gap ?? 40;
      if (step.write) {
        for (const [sql, value] of WRITES)
          await send({
            path: "/__bench/sql",
            now,
            method: "POST",
            body: JSON.stringify({ sql, values: [...step.write, value(now)] }),
          });
        continue;
      }
      const key = step.key === "malformed" ? "gda_test_nope" : step.key && keys[step.key];
      const { status, headers, body } = await send({ path: step.path, key, now });
      // The only fields that may differ are how long the gateway took and which cache answered.
      for (const name of ["server-timing", "x-read-cache", "date"]) delete headers[name];
      answers.push({ path: step.path, key: step.key, now, status, headers, body });
    }
    const { meters } = JSON.parse((await send({ path: "/__bench/take", now })).body);
    return {
      answers,
      // Doubles 3 and 5 are measured durations.
      meters: meters.map(({ indexes, blobs, doubles }) => [
        indexes,
        blobs,
        doubles[0],
        doubles[1],
        doubles[3],
      ]),
    };
  } finally {
    close();
    await worker.stop();
    rmSync(join(work, "db", database), { recursive: true, force: true });
  }
}

async function parity([before, after]) {
  for (const seed of seeds) {
    const left = await play(before, seed);
    const right = await play(after, seed);
    const differences = [];
    for (const [index, answer] of left.answers.entries()) {
      const other = right.answers[index];
      if (JSON.stringify(answer) !== JSON.stringify(other))
        differences.push({ before: answer, after: other });
    }
    const statuses = {};
    for (const { status } of left.answers) statuses[status] = (statuses[status] ?? 0) + 1;
    const priceStatuses = {};
    for (const [, status] of left.answers.flatMap(({ body }) => [
      ...body.matchAll(/"status":"(\w+)"/g),
    ]))
      priceStatuses[status] = (priceStatuses[status] ?? 0) + 1;
    const meteringEqual = JSON.stringify(left.meters) === JSON.stringify(right.meters);
    emit({
      parity: [before, after],
      seed,
      answers: left.answers.length,
      differences: differences.length,
      statuses,
      priceStatuses,
      meterPoints: left.meters.length,
      meteringEqual,
      bodiesSha256: createHash("sha256")
        .update(JSON.stringify(left.answers.map(({ body }) => body)))
        .digest("hex"),
      ...(differences.length && { first: differences[0] }),
    });
    if (differences.length || !meteringEqual) process.exitCode = 1;
  }
}

const commands = { prepare, cpu, counts, parity };
if (!Object.hasOwn(commands, command ?? "")) {
  console.error(
    "usage: benchmark-price-lookups.mjs prepare|cpu|counts|parity --work <dir> <build>...",
  );
  process.exit(2);
}
await commands[command](argv);
