#!/usr/bin/env node
// What price history costs to read, write and archive for #384, in workerd with local D1 and R2.
// Synthetic data only, no network.
//
//   node scripts/benchmark-price-history-cost.mjs prepare --seed 1 --days 365 --layout base
//   node scripts/benchmark-price-history-cost.mjs prepare --seed 1 --days 365 --layout packed
//   node scripts/benchmark-price-history-cost.mjs parity  --seed 1 --days 365 --part history|windows|lows|changes
//   node scripts/benchmark-price-history-cost.mjs run     --seed 1 --days 365 --runs 7 --out runs.jsonl
//   node scripts/benchmark-price-history-cost.mjs report  --in runs.jsonl
//
// `control` is a second copy of the base. Its distance from the base is the noise. Cold is the first
// request of a kind in a new workerd, with none of the database in the page cache. For the
// rest of a run the three layouts have a workerd each and take turns request by request, so a change
// in the speed of the host reaches them all. CPU is the time of every thread of a workerd, so it holds
// the Worker, SQLite and R2 together.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { base, LAYOUTS, play } from "./benchmark-price-history.mjs";
import { dayPrefix, readDay } from "./price-history-store.mjs";
import { buildWorld, chunks, DAY, sha256 } from "./price-history-world.mjs";

const [command, ...argv] = process.argv.slice(2);
const take = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? fallback : argv[at + 1];
};
const seed = Number(take("seed", "1"));
const days = Number(take("days", "365"));
const work = resolve(take("work", ".price-history"));
const file = (layout) => join(work, `${layout}-${seed}-${days}.sqlite`);
const CONTROLS = { base: "base", control: "base", packed: "packed" };

// -------------------------------------------------------------------------------------- database

/** One row per offer in price_current and one per read in price_check, as the store reads leave them. */
function addCurrent(db, world, history) {
  const offers = Map.groupBy(history, (row) =>
    JSON.stringify([row.store, row.product_id, row.region]),
  );
  const columns = db
    .prepare("SELECT name FROM pragma_table_info('price_current')")
    .all()
    .map(({ name }) => name);
  const insert = db.prepare(
    `INSERT INTO price_current (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  );
  db.exec("BEGIN");
  for (const rows of offers.values()) {
    const open = rows.filter((row) => row.api_sellable === 1);
    const last = open.at(-1);
    const priced = open.filter((row) => row.status === "priced");
    const low = priced.reduce(
      (best, row) => (best && best.final_minor <= row.final_minor ? best : row),
      null,
    );
    const row = {
      ...last,
      changed_at: last.observed_at,
      first_seen_at: rows[0].observed_at,
      low_currency: low?.currency ?? null,
      low_minor: low?.final_minor ?? null,
      low_since: low?.observed_at ?? null,
    };
    insert.run(...columns.map((name) => row[name]));
  }
  const check = db.prepare(
    `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, confirmed, confirmed_count)
     VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7) ON CONFLICT DO UPDATE SET checked_at = ?4, last_success_at = ?4, body_hash = ?5, confirmed = ?6`,
  );
  for (const { store, region, checkKey, fetchedAt, productIds, sourceRef } of world.confirmations)
    if (fetchedAt >= world.end - 3 * DAY)
      check.run(
        store,
        region,
        checkKey,
        fetchedAt,
        sourceRef.slice(-69, -5),
        JSON.stringify(Object.fromEntries(productIds.map((id) => [id, fetchedAt]))),
        productIds.length,
      );
  db.exec("COMMIT");
}

async function prepare(layout) {
  mkdirSync(work, { recursive: true });
  const world = buildWorld({ seed, days });
  const db = await play(layout, world, file(layout));
  addCurrent(db, world, await LAYOUTS[layout].dump(db));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
  db.close();
}

// ---------------------------------------------------------------------------------------- worker

const EXPOSED = {
  "read.ts": "export { getProductHistory };",
  "historical.ts": "export { readLows };",
  "archive.ts": "export { STORED_CHANGES_SQL };",
};
const WINDOW_POINTS = "(JSON.parse(row.points) as HistoryTuple[])";

async function bundle(layout) {
  const outfile = join(work, `${layout}.mjs`);
  await build({
    entryPoints: ["scripts/price-history-worker.mjs"],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    logLevel: "error",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    external: ["cloudflare:*", "node:*"],
    define: { LAYOUT: JSON.stringify(layout) },
    plugins: [
      {
        name: "expose",
        setup(builder) {
          builder.onLoad({ filter: /src\/prices\/(read|historical|archive)\.ts$/ }, ({ path }) => {
            const name = path.split("/").at(-1);
            let contents = readFileSync(path, "utf8");
            if (name === "read.ts" && layout === "packed") {
              assert.equal(
                contents.split(WINDOW_POINTS).length,
                2,
                "the points of a price window moved",
              );
              contents = contents.replace(
                WINDOW_POINTS,
                "(row.points as unknown as HistoryTuple[])",
              );
            }
            return { loader: "ts", contents: `${contents}\n${EXPOSED[name]}` };
          });
        },
      },
    ],
  });
  return outfile;
}

const workerPids = () =>
  execFileSync("ps", ["-o", "pid=,comm=", "--ppid", String(process.pid)], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes("workerd"))
    .map((line) => Number.parseInt(line, 10));

async function start(layout, { cold = false } = {}) {
  const root = mkdtempSync(join(work, "run-"));
  const before = workerPids();
  const options = () =>
    convertV4MiniflareOptions({
      workers: [
        {
          name: "bench",
          compatibilityDate: "2026-11-29",
          compatibilityFlags: ["global_fetch_strictly_public"],
          modules: true,
          script: readFileSync(join(work, `${layout}.mjs`), "utf8"),
          d1Databases: { DB: "bench" },
          r2Buckets: ["DATA"],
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
    });
  // D1 names its file by a hash, so let it make an empty one and put the prepared one there.
  const empty = new Miniflare(options());
  await (await empty.getD1Database("DB")).prepare("CREATE TABLE t (a)").run();
  await empty.dispose();
  const made = readdirSync(root, { recursive: true }).filter((name) =>
    /[0-9a-f]{64}\.sqlite$/.test(name),
  );
  assert.equal(made.length, 1, "expected one D1 file");
  for (const suffix of ["-wal", "-shm"]) rmSync(join(root, `${made[0]}${suffix}`), { force: true });
  copyFileSync(file(layout), join(root, made[0]));
  if (cold) {
    execFileSync("sync", [join(root, made[0])]);
    execFileSync("dd", [`if=${join(root, made[0])}`, "iflag=nocache", "count=0", "status=none"]);
  }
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
            fail(new Error(`${layout} ${body.op}: ${response.statusCode} ${text.slice(0, 400)}`));
          else done({ ms, text, counts: JSON.parse(response.headers["x-counts"] ?? "null") });
        });
      });
      request.on("error", fail);
      request.end(JSON.stringify(body));
    });
  const stop = async () => {
    agent.destroy();
    await mf.dispose();
    rmSync(root, { recursive: true, force: true });
  };
  return { mf, pid: pids[0], send, stop };
}

/** Nanoseconds every thread of the process has spent on a CPU. */
const cpu = (pid) =>
  readdirSync(`/proc/${pid}/task`).reduce(
    (sum, task) =>
      sum + Number(readFileSync(`/proc/${pid}/task/${task}/schedstat`, "utf8").split(" ")[0]),
    0,
  );

// ------------------------------------------------------------------------------------------ work

/** The same requests, in the same order, for every layout. */
function requests(world, history) {
  const now = world.end + 60_000;
  const products = Object.fromEntries(
    world.stores.map((store) => [
      store,
      [...new Set(history.filter((row) => row.store === store).map((row) => row.product_id))],
    ]),
  );
  const regions = Object.fromEntries(
    world.stores.map((store) => [
      store,
      [...new Set(history.filter((row) => row.store === store).map((row) => row.region))],
    ]),
  );
  const spread = (items, count, from = 0) =>
    Array.from({ length: count }, (_, n) => items[(from + n * 37) % items.length]);
  const each = (count, make) =>
    Array.from({ length: count }, (_, n) => make(world.stores[n % world.stores.length], n));
  const last = new Map(
    history
      .filter((row) => row.api_sellable === 1)
      .map((row) => [`${row.store} ${row.product_id} ${row.region}`, row]),
  );
  const steam = world.confirmations.filter(
    ({ store, fetchedAt }) => store === "steam" && fetchedAt >= world.end - DAY,
  );
  const units = [
    ...new Map(steam.map((item) => [`${item.region} ${item.checkKey}`, item])).values(),
  ];
  return {
    history: each(60, (store, n) => ({
      store,
      product: products[store][(n * 7) % products[store].length],
      region: regions[store][n % regions[store].length],
      now,
    })),
    windows: each(20, (store, n) => ({
      store,
      ids: spread(products[store], 100, n),
      regions: [regions[store][n % regions[store].length]],
      now,
    })),
    windowsOne: each(60, (store, n) => ({
      store,
      ids: [products[store][(n * 11) % products[store].length]],
      regions: regions[store],
      now,
    })),
    lows: each(60, (store, n) => ({
      pairs: world.stores
        .filter((name) => regions[name].includes("us"))
        .map((name) => [name, products[name][(n * 13) % products[name].length]]),
      region: "us",
      now,
    })),
    write: Array.from({ length: 48 }, (_, n) => {
      const { region, checkKey, productIds } = units[n % units.length];
      const fetchedAt = now + (n + 1) * 60_000;
      const seen = productIds.filter((id) => last.has(`steam ${id} ${region}`));
      const offers = seen.map((productId, at) => {
        const row = last.get(`steam ${productId} ${region}`);
        if (row.status !== "priced") return { productId, status: row.status };
        const changed = at % 16 === n % 16 && row.initial_minor > 0;
        const finalMinor = changed
          ? Math.floor(row.initial_minor * 0.45) - Math.floor(n / units.length)
          : row.final_minor;
        return {
          productId,
          status: "priced",
          currency: row.currency,
          initialMinor: row.initial_minor,
          finalMinor,
          discountPercent: changed
            ? Math.round((1 - finalMinor / row.initial_minor) * 100)
            : row.discount_percent,
          saleEndsAt: changed ? now + 5 * DAY : row.sale_ends_at,
          member: null,
        };
      });
      const body = JSON.stringify(offers);
      return {
        store: "steam",
        region,
        checkKey,
        offers,
        unconfirmedIds: [],
        fetchedAt,
        rawResponses: [{ url: "https://store.example/prices", body }],
        bodyHash: sha256(`${n} ${body}`),
      };
    }),
    day: world.stores.map((store) => ({
      store,
      day: new Date(world.end - DAY).toISOString().slice(0, 10),
    })),
  };
}

const opOf = (name) => (name === "windowsOne" ? "windows" : name);

/** The confirmations the store reads of the last day left in R2, for the daily job. */
async function addConfirmations(mf, world) {
  const bucket = await mf.getR2Bucket("DATA");
  for (const item of world.confirmations.filter(({ fetchedAt }) => fetchedAt >= world.end - DAY)) {
    const day = new Date(item.fetchedAt).toISOString().slice(0, 10).replaceAll("-", "/");
    const scope = sha256(JSON.stringify([item.checkKey, item.productIds]));
    await bucket.put(
      `history/${item.store}/${day}/confirmations/${item.region}/${scope}.json`,
      JSON.stringify(item),
    );
  }
}

const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const percentile = (values, share) =>
  values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(values.length * share) - 1)];

function load() {
  const world = buildWorld({ seed, days });
  const db = new DatabaseSync(file("base"), { readOnly: true });
  const history = base.dump(db);
  db.close();
  return { world, history, work: requests(world, history) };
}

const emit = (line) => {
  const text = JSON.stringify(line, (_, value) =>
    typeof value === "number" && !Number.isInteger(value) ? Number(value.toFixed(4)) : value,
  );
  console.log(text);
  if (take("out")) appendFileSync(take("out"), `${text}\n`);
};

// ------------------------------------------------------------------------------------------- run

const READS = ["history", "windows", "windowsOne", "lows"];
const PASSES = Number(take("passes", "5"));
const rotate = (items, by) => items.map((_, n) => items[(n + by) % items.length]);
const add = (sum, counts) => {
  for (const name of ["trips", "statements", "read", "written", "bytes"])
    sum[name] = (sum[name] ?? 0) + counts[name];
  for (const [name, count] of Object.entries(counts.r2))
    (sum.r2 ??= {})[name] = (sum.r2[name] ?? 0) + count;
  return sum;
};

const OPS = [...READS, "write", "day"];
const LAYOUTS_RUN = ["base", "packed", "control"];
const one = async (worker, op, item) => worker.send({ op: opOf(op), items: [item] });

/** The first request of each kind in a new process. */
async function coldTimes(layout, run, world, items) {
  const worker = await start(CONTROLS[layout], { cold: true });
  try {
    await addConfirmations(worker.mf, world);
    await worker.send({ op: "ping", items: [{}] });
    const cold = {};
    for (const op of [...rotate(READS, run), "write", "day"])
      cold[op] = (await one(worker, op, items[op][run % items[op].length])).ms;
    return cold;
  } finally {
    await worker.stop();
  }
}

async function measureRun(run, { world, work: items }) {
  const order = rotate(LAYOUTS_RUN, run);
  const cold = {};
  for (const layout of order) cold[layout] = await coldTimes(layout, run, world, items);
  const workers = {};
  try {
    for (const layout of order) {
      workers[layout] = await start(CONTROLS[layout]);
      await addConfirmations(workers[layout].mf, world);
    }
    for (const op of [...rotate(READS, run), "write", "day"]) {
      const repeats = READS.includes(op);
      if (repeats)
        for (const item of items[op])
          for (const layout of order) await one(workers[layout], op, item);
      const taken = Object.fromEntries(
        order.map((layout) => [layout, { ms: [], counts: {}, spent: cpu(workers[layout].pid) }]),
      );
      let turn = 0;
      for (let pass = 0; pass < (repeats ? PASSES : 1); pass++)
        for (const item of items[op])
          for (const layout of rotate(order, turn++)) {
            const sent = await one(workers[layout], op, item);
            taken[layout].ms.push(sent.ms);
            add(taken[layout].counts, sent.counts);
          }
      for (const layout of order) {
        const { ms, counts, spent } = taken[layout];
        // The daily job is one unit of work: every store, once.
        const each = op === "day" ? 1 : ms.length;
        const totalMs = ms.reduce((sum, value) => sum + value, 0);
        emit({
          seed,
          days,
          run,
          layout,
          op,
          requests: ms.length,
          coldMs: cold[layout][op],
          p50: op === "day" ? totalMs : median(ms),
          p95: op === "day" ? totalMs : percentile(ms, 0.95),
          cpuMs: (cpu(workers[layout].pid) - spent) / 1e6 / each,
          trips: counts.trips / each,
          read: counts.read / each,
          written: counts.written / each,
          r2: counts.r2,
        });
      }
    }
  } finally {
    for (const worker of Object.values(workers)) await worker.stop();
  }
}

// ---------------------------------------------------------------------------------------- parity

/** Every offer through every read, or the writes and the daily job, with both answers compared. */
async function parity({ world, history, work: items }) {
  const now = world.end + 60_000;
  const [left, right] = [await start("base"), await start("packed")];
  const corrected = new Set(
    world.arrivals
      .filter(({ kind }) => kind === "correct")
      .flatMap(({ rows }) => rows.map((row) => `${row.store} ${row.product_id}`)),
  );
  const offers = [
    ...new Map(
      history.map((row) => [`${row.store} ${row.product_id} ${row.region}`, row]),
    ).values(),
  ];
  const both = async (op, list, size = 50) => {
    const counts = { base: {}, packed: {} };
    let compared = 0;
    for (const group of chunks(list, size)) {
      const [a, b] = await Promise.all(
        [left, right].map((worker) => worker.send({ op: opOf(op), items: group, size: true })),
      );
      add(counts.base, a.counts);
      add(counts.packed, b.counts);
      if (op === "day") continue;
      const [one, two] = [JSON.parse(a.text), JSON.parse(b.text)];
      // applyOffers also returns the rows D1 wrote. That is a cost, and `counts` has it.
      if (op === "write") for (const answer of [...one, ...two]) delete answer.priceRowsWritten;
      for (let n = 0; n < group.length; n++)
        assert.deepEqual(two[n], one[n], `${op} ${JSON.stringify(group[n]).slice(0, 200)}`);
      compared += a.text.length;
    }
    return { compared: list.length, bytes: compared, counts };
  };
  const report = (op, result) => emit({ seed, days, result: "parity", op, ...result });
  const pages = offers.map(({ store, product_id: product, region }) => ({
    store,
    product,
    region,
    now,
  }));
  const lows = Map.groupBy(
    offers.filter((row) => !corrected.has(`${row.store} ${row.product_id}`)),
    (row) => row.region,
  );
  const windows = Map.groupBy(offers, (row) => JSON.stringify([row.store, row.region]));
  const part = take("part");
  try {
    if (part === "history") report("history", await both("history", pages));
    if (part === "windows")
      report(
        "windows",
        await both(
          "windows",
          [...windows].flatMap(([key, rows]) => {
            const [store, region] = JSON.parse(key);
            return chunks(
              rows.map((row) => row.product_id),
              100,
            ).map((ids) => ({ store, ids, regions: [region], now }));
          }),
          4,
        ),
      );
    if (part === "lows")
      report("lows", {
        skippedAfterCorrection: offers.length - [...lows.values()].flat().length,
        ...(await both(
          "lows",
          [...lows].flatMap(([region, rows]) =>
            chunks(
              rows.map((row) => [row.store, row.product_id]),
              25,
            ).map((pairs) => ({ pairs, region, now })),
          ),
          10,
        )),
      });
    if (part !== "changes") return;
    await addConfirmations(left.mf, world);
    await addConfirmations(right.mf, world);
    for (const op of READS) report(`${op} sample`, await both(op, items[op]));
    report("write", await both("write", items.write, 1));
    report("day", await both("day", items.day, 1));
    const steam = pages.filter(({ store }) => store === "steam");
    report(
      "history after",
      await both(
        "history",
        steam.map((page) => ({ ...page, now: now + DAY })),
      ),
    );
    const [a, b] = await Promise.all(
      [left, right].map(async ({ mf }) => {
        const db = await mf.getD1Database("DB");
        const { results } = await db
          .prepare("SELECT * FROM price_current ORDER BY store, product_id, region")
          .all();
        return results;
      }),
    );
    assert.deepEqual(b, a);
    report("price_current after", { compared: a.length });
    report("archive", { compared: await compareArchives(left.mf, right.mf, items.day) });
  } finally {
    await left.stop();
    await right.stop();
  }
}

async function compareArchives(left, right, list) {
  const [from, to] = [await left.getR2Bucket("DATA"), await right.getR2Bucket("DATA")];
  let compared = 0;
  for (const { store, day } of list) {
    const prefix = dayPrefix(store, day);
    const { objects } = await from.list({ prefix });
    const back = await readDay(to, store, day);
    const rows = back.rows.map((row) => JSON.stringify(row));
    const old = [];
    const confirmed = [];
    for (const { key } of objects) {
      const text = await (await from.get(key)).text();
      if (key.endsWith(".ndjson")) old.push(...text.trim().split("\n").filter(Boolean));
      if (key.includes("/confirmations/")) confirmed.push(text);
    }
    assert.deepEqual(rows, old, `${store} rows`);
    assert.deepEqual(
      back.confirmations.map((item) => JSON.stringify(item)).toSorted(),
      confirmed.toSorted(),
    );
    assert.equal((await to.list({ prefix: `${prefix}confirmations/` })).objects.length, 0);
    compared += rows.length + confirmed.length;
  }
  return compared;
}

// ---------------------------------------------------------------------------------------- report

function summary(lines) {
  const runs = [...new Set(lines.map(({ run }) => run))];
  for (const op of OPS)
    for (const metric of ["coldMs", "p50", "p95", "cpuMs", "trips", "read", "written"]) {
      const of = (layout) =>
        runs.map(
          (run) =>
            lines.find((line) => line.op === op && line.layout === layout && line.run === run)?.[
              metric
            ],
        );
      const [old, own, control] = [of("base"), of("packed"), of("control")];
      if (old.includes(undefined)) continue;
      const ratios = (values) =>
        values.map((value, n) => (old[n] === 0 ? (value === 0 ? 1 : Infinity) : value / old[n]));
      const noise = ratios(control);
      const ratio = median(ratios(own));
      const verdict =
        ratio > Math.max(1, ...noise) ? "worse" : ratio < Math.min(1, ...noise) ? "better" : "same";
      emit({
        op,
        metric,
        runs: runs.length,
        base: median(old),
        packed: median(own),
        ratio,
        ratioRange: [Math.min(...ratios(own)), Math.max(...ratios(own))],
        controlRange: [Math.min(...noise), Math.max(...noise)],
        verdict,
      });
    }
}

if (command === "prepare") {
  await prepare(take("layout"));
  await bundle(take("layout"));
} else if (command === "parity") await parity(load());
else if (command === "run") {
  const loaded = load();
  const first = Number(take("first", "0"));
  for (let run = first; run < first + Number(take("runs", "7")); run++)
    await measureRun(run, loaded);
} else if (command === "report")
  summary(
    readFileSync(take("in"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  );
else throw new Error("Name a command: prepare, parity, run or report");
