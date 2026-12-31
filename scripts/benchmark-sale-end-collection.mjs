// Runs the whole Worker's queue handler from a base commit, from the same base again (the noise control) and from
// this checkout on local D1, with production's queue settings and synthetic store responses, and compares how fast
// each one collects the pages that name sale ends.
// Set TMPDIR to a memory file system on a shared machine: D1 commits to disk and other processes' writes delay them.
//   node scripts/benchmark-sale-end-collection.mjs [base] [--rounds 24] [--delays 0,250] [--shapes PSN] [--paced unchanged,mixed] [--json <file>]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_readConfig as readConfig } from "wrangler";

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    rounds: { type: "string", default: "24" },
    delays: { type: "string", default: "0,250" },
    filler: { type: "string", default: "300000" },
    shapes: { type: "string", default: "" },
    paced: { type: "string" },
    json: { type: "string" },
  },
});
const base = execFileSync(
  "git",
  ["rev-parse", "--verify", "--end-of-options", positionals[0] ?? "origin/main"],
  { encoding: "utf8" },
).trim();
const temp = await mkdtemp(join(tmpdir(), "sale-end-collection-"));
const SIDES = ["base", "control", "candidate"];
const ORDERS = [
  [0, 1, 2],
  [2, 1, 0],
  [1, 2, 0],
  [0, 2, 1],
  [2, 0, 1],
  [1, 0, 2],
].map((order) => order.map((index) => SIDES[index]));
const HOUR = 3_600_000;
const STARTED = Date.now();

const consumer = readConfig(
  { config: "wrangler.jsonc", env: "production" },
  { hideWarnings: true },
).queues.consumers.find(({ queue }) => queue.endsWith("-refresh"));

const esbuildOptions = {
  nodePaths: [resolve("node_modules")],
  loader: { ".html": "text", ".css": "text", ".txt": "text", ".md": "text" },
  external: ["cloudflare:*", "node:*"],
  bundle: true,
  format: "esm",
  logLevel: "error",
};

async function planner() {
  const outfile = join(temp, "plan.mjs");
  await build({
    ...esbuildOptions,
    outfile,
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { FANATICAL_KEY_URL, FANATICAL_QUERIES_URL, FANATICAL_REGIONS, keyEntry, queryEntries, sliceOf } from "./src/stores/fanatical/plan.ts";
        export { psnAdapter } from "./src/stores/psn/adapter.ts";
        export { emeraldBrowseEntry, EMERALD_PAGE_SIZE, XBOX_MARKETS } from "./src/stores/xbox/plan.ts";
        export { LISTING_DISPATCH } from "./src/prices/listing-dispatch.ts";`,
    },
  });
  return import(pathToFileURL(outfile).href);
}

// Synthetic store state: every product belongs to one of 100 buckets, and all sides read the same buckets.
const FULL = 6000;
const FINALS = [3000, 2400, 3600];
const buckets = Array.from({ length: 100 }, () => ({ price: 0, end: 0, onSale: true }));
let version = 0;
const MIXES = {
  unchanged: () => false,
  // Per 100 offers: 6 move their end a week, 16 change price, 4 start or finish a sale, 74 stay the same.
  mixed: (state, index) => {
    if (index >= 26) return false;
    if (index >= 22) state.onSale = !state.onSale;
    else if (index >= 6) state.price = (state.price + 1) % FINALS.length;
    state.end = version;
    return true;
  },
  "one week later": (state) => {
    state.end = version;
    return true;
  },
  "all prices": (state) => {
    state.price = (state.price + 1) % FINALS.length;
    state.end = version;
    return true;
  },
};

function advance(mix) {
  version += 1;
  return new Set(
    buckets.flatMap((state, index) => {
      if (mix !== "mixed") state.onSale = true;
      return MIXES[mix](state, index) ? [index] : [];
    }),
  );
}

const offerOf = (index) => {
  const { price, end, onSale } = buckets[index % 100];
  return {
    finalMinor: onSale ? FINALS[price] : FULL,
    endsAt: Math.floor((STARTED + 720 * HOUR + end * 168 * HOUR) / 1000) * 1000,
    onSale,
  };
};

const pad = (value, length = 2) => String(value).padStart(length, "0");
const psnId = (n) => `UP0000-PPSA00001_00-BENCH${pad(n, 11)}`;
const xboxId = (n) => `9B${pad(n, 10)}`;

function storeResponse(plan, request, body, fanaticalFill) {
  const url = new URL(request.url);
  if (request.url === plan.FANATICAL_KEY_URL)
    return { key: "a".repeat(64), validUntil: Date.now() + HOUR };
  if (request.url === plan.FANATICAL_QUERIES_URL) {
    const sent = JSON.parse(body).requests;
    const perSlice = fanaticalFill() / 2;
    return {
      results: sent.map(({ params }) => {
        const { lo, page } = plan.sliceOf(params);
        const currency = /price\.([A-Z]{3})/.exec(params)[1];
        const count = Math.min(100, Math.max(0, perSlice - page * 100));
        return {
          page,
          nbHits: perSlice,
          hits: Array.from({ length: count }, (_, i) => {
            const { finalMinor, endsAt, onSale } = offerOf(page * 100 + i);
            const slug = `bench-${lo}-${page}-${i}`;
            return {
              product_id: slug,
              name: `Bench game ${lo} ${page} ${i}`,
              slug,
              type: "game",
              price: { [currency]: finalMinor / 100 },
              fullPrice: { [currency]: FULL / 100 },
              on_sale: onSale,
              available_valid_until: endsAt / 1000,
            };
          }),
        };
      }),
    };
  }
  if (url.hostname === "emerald.xboxservices.com") {
    const token = JSON.parse(body).EncodedCT;
    const { SkipCount: skip, TotalCount: total } =
      token === undefined ? xboxChain : JSON.parse(atob(token));
    const locale = url.searchParams.get("locale");
    const { currency } = plan.XBOX_MARKETS.find((market) => market.locale === locale);
    const nextSkip = skip + plan.EMERALD_PAGE_SIZE;
    return {
      channels: {
        BROWSE: {
          totalItems: total,
          encodedCT: btoa(
            JSON.stringify({ HasMore: nextSkip < total, SkipCount: nextSkip, TotalCount: total }),
          ),
        },
      },
      productSummaries: Array.from({ length: plan.EMERALD_PAGE_SIZE }, (_, i) => {
        const { finalMinor, endsAt } = offerOf(skip + i);
        const end = new Date(endsAt);
        return {
          productId: xboxId(skip + i),
          title: `Bench game ${skip + i}`,
          productKind: "Game",
          specificPrices: {
            purchaseable: [
              {
                eligibilityInfo: { eligibility: "None" },
                currency,
                listPrice: finalMinor / 100,
                msrp: FULL / 100,
                endDateUtc: `${pad(end.getUTCMonth() + 1)}/${pad(end.getUTCDate())}/${end.getUTCFullYear()} ${pad(end.getUTCHours())}:${pad(end.getUTCMinutes())}:${pad(end.getUTCSeconds())}`,
              },
            ],
          },
        };
      }),
    };
  }
  const { productId } = JSON.parse(url.searchParams.get("variables"));
  const { finalMinor, endsAt, onSale } = offerOf(Number(productId.slice(-11)));
  const dollars = (minor) => `$${(minor / 100).toFixed(2)}`;
  return {
    data: {
      productRetrieve: {
        id: productId,
        name: `Bench game ${productId}`,
        webctas: [
          {
            type: "ADD_TO_CART",
            price: {
              basePrice: dollars(FULL),
              basePriceValue: FULL,
              discountedPrice: dollars(finalMinor),
              discountedValue: finalMinor,
              discountText: onSale ? `-${100 - (100 * finalMinor) / FULL}%` : null,
              currencyCode: "USD",
              endTime: onSale ? String(endsAt) : null,
              isFree: false,
              isTiedToSubscription: false,
              serviceBranding: ["NONE"],
            },
          },
        ],
      },
    },
  };
}
const xboxChain = { SkipCount: 0, TotalCount: 0 };

/** Cloudflare Queues with production's batch size, batch timeout and concurrency, which Miniflare's queue lacks. */
class LocalQueue {
  pending = [];
  running = 0;
  delayed = 0;
  retries = 0;
  failures = [];
  batches = [];
  #timer;
  #waiting = [];

  constructor(deliver, { flushTail = false } = {}) {
    this.deliver = deliver;
    this.timeoutMs = flushTail ? 0 : consumer.max_batch_timeout * 1000;
  }

  send(bodies, delaySeconds = 0) {
    if (delaySeconds > 0) {
      this.delayed += 1;
      setTimeout(() => {
        this.delayed -= 1;
        this.#push(bodies);
      }, delaySeconds * 1000);
    } else this.#push(bodies);
  }

  #push(bodies) {
    const at = performance.now();
    this.pending.push(...bodies.map((body) => ({ body, at })));
    this.#pump();
  }

  #pump() {
    clearTimeout(this.#timer);
    while (this.pending.length > 0 && this.running < consumer.max_concurrency) {
      const wait = this.pending[0].at + this.timeoutMs - performance.now();
      if (this.pending.length < consumer.max_batch_size && wait > 0) {
        this.#timer = setTimeout(() => this.#pump(), wait);
        break;
      }
      void this.#run(this.pending.splice(0, consumer.max_batch_size));
    }
    if (this.pending.length + this.running + this.delayed === 0)
      for (const done of this.#waiting.splice(0)) done();
  }

  async #run(batch) {
    this.running += 1;
    const startedAt = performance.now();
    try {
      const { outcome, retryMessages, retryBatch } = await this.deliver(batch);
      this.retries += retryBatch.retry ? batch.length : (retryMessages?.length ?? 0);
      if (outcome !== "ok") this.failures.push(outcome);
    } catch (error) {
      this.failures.push(String(error));
    }
    const endedAt = performance.now();
    this.batches.push({
      kinds: batch.map(({ body }) => body.kind),
      stores: batch.map(({ body }) => body.store),
      sentAt: batch[0].at,
      startedAt,
      endedAt,
    });
    this.running -= 1;
    this.#pump();
  }

  idle() {
    return this.pending.length + this.running + this.delayed === 0
      ? Promise.resolve()
      : new Promise((done) => this.#waiting.push(done));
  }
}

/** CPU time of a side's own workerd process, which other processes on the machine barely move. */
async function workerdPids() {
  const pids = [];
  for (const pid of (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name))) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    if (stat.includes("(workerd)") && Number(stat.split(") ")[1]?.split(" ")[1]) === process.pid)
      pids.push(pid);
  }
  return pids;
}
const TICK_MS = 1000 / Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
async function cpuMs(pid) {
  const fields = (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1].split(" ");
  return (Number(fields[11]) + Number(fields[12])) * TICK_MS;
}

const sides = {};
let storeDelay = 0;
let fanaticalPage = 2000;

async function start(side, plan, migrations) {
  const src = side === "candidate" ? process.cwd() : temp;
  const bundle = await build({
    ...esbuildOptions,
    write: false,
    stdin: {
      resolveDir: src,
      contents: `
        import worker from "./src/index.ts";
        export default {
          async fetch() { return new Response("ok"); },
          async queue(batch, env, ctx) {
            const d1 = { batchCalls: 0, batchMs: 0, statements: 0, read: 0, written: 0 };
            const DB = new Proxy(env.DB, {
              get(target, key) {
                if (key !== "batch") {
                  const value = Reflect.get(target, key, target);
                  return typeof value === "function" ? value.bind(target) : value;
                }
                return async (statements) => {
                  const at = performance.now();
                  const results = await target.batch(statements);
                  d1.batchMs += performance.now() - at;
                  d1.batchCalls += 1;
                  d1.statements += statements.length;
                  for (const { meta } of results) {
                    d1.read += meta.rows_read ?? 0;
                    d1.written += meta.rows_written ?? 0;
                  }
                  return results;
                };
              },
            });
            const post = (path, body) => env.HOST.fetch("http://host" + path, { method: "POST", body: JSON.stringify(body) });
            const REFRESH_QUEUE = {
              send: (body, options) => post("/send", { bodies: [body], delaySeconds: options?.delaySeconds }),
              sendBatch: (messages) => post("/send", { bodies: messages.map(({ body }) => body) }),
            };
            const PRICE_ALERT_QUEUE = { send: async () => {}, sendBatch: async () => {} };
            await worker.queue(batch, { ...env, DB, REFRESH_QUEUE, PRICE_ALERT_QUEUE }, ctx);
            await post("/d1", d1);
          },
        };`,
    },
  });
  const state = { errors: [], d1: {} };
  const others = new Set(await workerdPids());
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      bindings: { KEY_ENV: "live", BILLING: "off", BUILD_COMMIT: side },
      d1Databases: ["DB"],
      r2Buckets: ["DATA"],
      defaultPersistRoot: join(temp, `state-${side}`),
      handleStructuredLogs({ level, message }) {
        if (level === "error") state.errors.push(message);
      },
      serviceBindings: {
        async HOST(request) {
          const body = await request.json();
          if (new URL(request.url).pathname === "/send")
            state.queue.send(body.bodies, body.delaySeconds);
          else
            for (const [field, value] of Object.entries(body))
              state.d1[field] = (state.d1[field] ?? 0) + value;
          return new Response("ok");
        },
      },
      async outboundService(request) {
        const body = await request.text();
        const answer = JSON.stringify(storeResponse(plan, request, body, () => fanaticalPage));
        if (storeDelay > 0) await sleep(storeDelay);
        return new Response(answer, { headers: { "content-type": "application/json" } });
      },
    }),
  );
  const db = await mf.getD1Database("DB");
  for (const { queries } of migrations) await db.batch(queries.map((sql) => db.prepare(sql)));
  await db.batch(
    ["fanatical", "psn", "xbox"].map((store) =>
      db
        .prepare("INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES (?1, ?2, ?2)")
        .bind(store, STARTED - HOUR),
    ),
  );
  // Other stores' rows, so the indexes have the depth of a large table.
  for (let from = 0; from < Number(flags.filler); from += 20_000)
    await db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?2)
         INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
           discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
           low_currency, low_minor, low_since)
         SELECT 'filler' || (i % 20), 'p' || i, 'us', 'priced', 'USD', 6000, 6000 - 60 * (i % 90), i % 90, 'k' || i,
           ?3 - i * 1000, 'store_api', 'direct', 1, 'raw/filler', ?3 - i * 1000, 'USD', 6000 - 60 * (i % 90),
           ?3 - i * 1000 FROM n`,
      )
      .bind(from, Math.min(from + 20_000, Number(flags.filler)), STARTED - 48 * HOUR)
      .run();
  const worker = await mf.getWorker();
  [state.pid] = (await workerdPids()).filter((pid) => !others.has(pid));
  let id = 0;
  const deliver = (batch) =>
    worker.queue(
      consumer.queue,
      batch.map(({ body }) => ({
        id: String((id += 1)),
        timestamp: new Date(),
        attempts: 1,
        body,
      })),
    );
  return Object.assign(state, { mf, db, deliver });
}

const COUNTERS = ["products_checked", "rejected", "failures", "changes", "price_rows_written"];
const counters = (db) =>
  db
    .prepare(
      `SELECT ${COUNTERS.map((name) => `COALESCE(SUM(${name}), 0) AS ${name}`).join(", ")} FROM price_refresh_day`,
    )
    .first();

/** Collects `messages` on one side and proves from the stored counters that every offer was completed. */
async function collect(side, bodies, expected, options) {
  const state = sides[side];
  const queue = (state.queue = new LocalQueue(state.deliver, options));
  state.d1 = {};
  state.errors = [];
  const before = await counters(state.db);
  const cpuBefore = await cpuMs(state.pid);
  const at = performance.now();
  queue.send(bodies);
  await queue.idle();
  const ms = performance.now() - at;
  const cpu = (await cpuMs(state.pid)) - cpuBefore;
  const after = await counters(state.db);
  const done = Object.fromEntries(COUNTERS.map((name) => [name, after[name] - before[name]]));
  const run = {
    ms,
    cpu,
    offers: done.products_checked - done.rejected,
    changes: done.changes,
    errors:
      queue.retries + queue.failures.length + done.failures + done.rejected + state.errors.length,
    priceRowsWritten: done.price_rows_written,
    d1: state.d1,
    batches: queue.batches,
  };
  const failure = () => JSON.stringify({ side, ...run, batches: undefined, log: state.errors[0] });
  assert.equal(run.errors, 0, failure());
  if (expected.offers !== undefined) assert.equal(run.offers, expected.offers, failure());
  if (expected.changes !== undefined) assert.equal(run.changes, expected.changes, failure());
  return run;
}

const quantile = (values, q) => {
  const sorted = values.toSorted((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  return sorted[low] + (sorted[Math.ceil(position)] - sorted[low]) * (position - low);
};
const median = (values) => quantile(values, 0.5);

function ratio(runs, side, field) {
  const ratios = runs[side].map((run, index) => run[field] / runs.base[index][field]);
  let seed = 1;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const resampled = Array.from({ length: 5000 }, () =>
    median(ratios.map(() => ratios[Math.floor(random() * ratios.length)])),
  );
  return {
    median: median(ratios),
    low: quantile(resampled, 0.025),
    high: quantile(resampled, 0.975),
    slower: ratios.filter((value) => value > 1).length,
    of: ratios.length,
  };
}

function shapes(plan) {
  const listing = (store, region, entry) => ({
    kind: "price.listing",
    store,
    region,
    sweep: "hot",
    entry,
    first: false,
  });
  const fanatical = plan.FANATICAL_REGIONS.slice(0, 4).flatMap((region) =>
    plan.queryEntries(region, "hot").map((entry) => listing("fanatical", region.code, entry)),
  );
  const market = plan.XBOX_MARKETS[0];
  return [
    {
      name: "PSN product, 1 offer",
      bodies: Array.from({ length: 160 }, (_, n) => ({
        kind: "price.detail",
        store: "psn",
        region: "us",
        entry: plan.psnAdapter.detailRequest(psnId(n), { code: "us", currency: "USD" }),
      })),
      size: 1,
      offers: 160,
    },
    {
      name: "Xbox sale page, 25 offers",
      bodies: Array.from({ length: 80 }, (_, page) => {
        const skip = page * plan.EMERALD_PAGE_SIZE;
        const token = btoa(JSON.stringify({ SkipCount: skip, TotalCount: skip + 25 }));
        return listing("xbox", "us", plan.emeraldBrowseEntry("sale", market, { page, token }));
      }),
      size: 25,
      offers: 2000,
    },
    ...[200, 2000].map((size) => ({
      name: `Fanatical request, up to ${size} offers`,
      bodies: fanatical,
      size,
      // Each request asks for two release-date slices, except each region's last, which asks for one.
      offers: (fanatical.length - 4 / 2) * size,
    })),
  ];
}

/** Every shape spreads its offers evenly over the 100 buckets, apart from PSN's last 60 products. */
function changedOffers({ size, offers, bodies }, changed) {
  if (size === 1) return bodies.filter((_, n) => changed.has(n % 100)).length;
  return (offers * changed.size) / 100;
}

async function drains(plan, allRounds, delay) {
  storeDelay = delay;
  const cells = [];
  for (const shape of shapes(plan).filter(({ name }) => name.includes(flags.shapes))) {
    const rounds = shape.size === 2000 ? Math.ceil(allRounds / 3) : allRounds;
    if (shape.size >= 200) fanaticalPage = shape.size;
    for (const mix of Object.keys(MIXES)) {
      const runs = { base: [], control: [], candidate: [] };
      for (let round = -1; round < rounds; round += 1) {
        const changed = advance(mix);
        const expected = {
          offers: shape.offers,
          changes: round < 0 ? undefined : changedOffers(shape, changed),
        };
        for (const side of ORDERS[(round + 1) % ORDERS.length]) {
          const bodies = shape.bodies.map((body) => ({ ...body, sweepAt: STARTED + version }));
          const run = await collect(side, bodies, expected, { flushTail: true });
          if (round >= 0) runs[side].push(run);
        }
      }
      const summary = Object.fromEntries(
        SIDES.map((side) => {
          const ms = runs[side].map((run) => run.ms);
          const messages = shape.bodies.length;
          return [
            side,
            {
              ms: { median: median(ms), min: Math.min(...ms), max: Math.max(...ms) },
              offersPerSecond: (shape.offers * 1000) / median(ms),
              messagesPerMinute: (messages * 60_000) / median(ms),
              offers: runs[side].reduce((total, run) => total + run.offers, 0),
              errors: runs[side].reduce((total, run) => total + run.errors, 0),
              cpuMsPerMessage:
                runs[side].reduce((total, run) => total + run.cpu, 0) /
                runs[side].length /
                messages,
              d1MsPerMessage: median(runs[side].map((run) => run.d1.batchMs / messages)),
              statements: median(runs[side].map((run) => run.d1.statements)),
              read: median(runs[side].map((run) => run.d1.read)),
              written: median(runs[side].map((run) => run.d1.written)),
            },
          ];
        }),
      );
      const cell = {
        delay,
        shape: shape.name,
        mix,
        messages: shape.bodies.length,
        summary,
        time: { control: ratio(runs, "control", "ms"), candidate: ratio(runs, "candidate", "ms") },
        cpu: { control: ratio(runs, "control", "cpu"), candidate: ratio(runs, "candidate", "cpu") },
        samples: Object.fromEntries(
          SIDES.map((side) => [side, runs[side].map(({ ms, cpu }) => ({ ms, cpu }))]),
        ),
      };
      cells.push(cell);
      const show = ({ median, low, high, slower, of }) =>
        `${median.toFixed(3)} [${low.toFixed(3)}, ${high.toFixed(3)}] slower ${slower}/${of}`;
      const time = ({ ms }) =>
        `${ms.median.toFixed(0)} (${ms.min.toFixed(0)}-${ms.max.toFixed(0)})`;
      console.log(
        [
          `delay ${delay} ms | ${shape.name} | ${mix}`,
          `  ms base ${time(summary.base)}, control ${time(summary.control)}, candidate ${time(summary.candidate)}`,
          `  time ratio to base: control ${show(cell.time.control)} | candidate ${show(cell.time.candidate)}`,
          `  CPU ratio to base: control ${show(cell.cpu.control)} | candidate ${show(cell.cpu.candidate)}, CPU per message ${summary.base.cpuMsPerMessage.toFixed(2)} -> ${summary.candidate.cpuMsPerMessage.toFixed(2)} ms`,
          `  offers/s ${summary.base.offersPerSecond.toFixed(0)} -> ${summary.candidate.offersPerSecond.toFixed(0)}, messages/min ${summary.base.messagesPerMinute.toFixed(0)} -> ${summary.candidate.messagesPerMinute.toFixed(0)}, batch wait per message ${summary.base.d1MsPerMessage.toFixed(2)} -> ${summary.candidate.d1MsPerMessage.toFixed(2)} ms`,
          `  statements ${summary.base.statements} -> ${summary.candidate.statements}, rows read ${summary.base.read} -> ${summary.candidate.read}, written ${summary.base.written} -> ${summary.candidate.written}, offers ${summary.base.offers}/${summary.candidate.offers}, errors ${summary.base.errors}/${summary.candidate.errors}`,
        ].join("\n"),
      );
    }
  }
  return cells;
}

/** The real dispatcher on the real clock: Fanatical pages and PSN products leave 24 a minute, Xbox pages chain. */
async function paced(plan, mix) {
  storeDelay = 250;
  fanaticalPage = 2000;
  Object.assign(xboxChain, { SkipCount: 0, TotalCount: 250 });
  advance(mix);
  const sweepAt = STARTED + version;
  const listing = (store, region, entry) => ({
    kind: "price.listing",
    store,
    region,
    sweep: "hot",
    sweepAt,
    entry,
    first: true,
  });
  const details = Array.from({ length: 96 }, (_, n) =>
    plan.psnAdapter.detailRequest(psnId(n), { code: "us", currency: "USD" }),
  );
  const regions = plan.FANATICAL_REGIONS.slice(0, 2);
  const bodies = [
    ...regions.map((region) => listing("fanatical", region.code, plan.keyEntry(region, "hot"))),
    listing("xbox", "us", plan.emeraldBrowseEntry("sale", plan.XBOX_MARKETS[0])),
    { kind: plan.LISTING_DISPATCH },
  ];
  const expected = { offers: regions.length * 39 * 1000 + 250 + details.length };
  const runs = await Promise.all(
    SIDES.map(async (side, index) => {
      const { db } = sides[side];
      await db.batch([
        db.prepare("DELETE FROM job_lease"),
        db.prepare("DELETE FROM listing_dispatch"),
        ...Array.from({ length: 4 }, (_, group) =>
          db
            .prepare("INSERT INTO listing_dispatch (name, payload, created_at) VALUES (?1, ?2, ?3)")
            .bind(
              `psn-detail:${sweepAt}:${group}`,
              JSON.stringify({
                region: "us",
                sweepAt,
                details: details.slice(group * 24, (group + 1) * 24),
              }),
              Date.now(),
            ),
        ),
      ]);
      // A third of a minute apart, so the sides take turns within every minute and never overlap.
      await sleep(index * 20_000);
      return [side, await collect(side, bodies, expected)];
    }),
  );
  return Object.fromEntries(
    runs.map(([side, run]) => {
      const start = Math.min(...run.batches.map((batch) => batch.startedAt));
      const batches = run.batches
        .toSorted((a, b) => a.startedAt - b.startedAt)
        .map(({ kinds, stores, startedAt, endedAt }) => ({
          atSeconds: (startedAt - start) / 1000,
          busyMs: endedAt - startedAt,
          messages: kinds.length,
          stores: [...new Set(stores.filter(Boolean))].join("+") || "dispatch",
        }));
      const busy = batches.reduce((total, { busyMs }) => total + busyMs, 0);
      return [
        side,
        {
          completionSeconds: run.ms / 1000,
          offers: run.offers,
          changes: run.changes,
          errors: run.errors,
          priceRowsWritten: run.priceRowsWritten,
          busyShare: busy / (run.ms * consumer.max_concurrency),
          longestBatchMs: Math.max(...batches.map(({ busyMs }) => busyMs)),
          batches,
        },
      ];
    }),
  );
}

try {
  execFileSync("git", ["archive", "--output", join(temp, "base.tar"), base]);
  execFileSync("tar", ["-xf", join(temp, "base.tar"), "-C", temp]);
  const plan = await planner();
  const migrations = await readD1Migrations("migrations");
  for (const side of SIDES) sides[side] = await start(side, plan, migrations);
  const { max_batch_size, max_batch_timeout, max_concurrency } = consumer;
  const settings = { max_batch_size, max_batch_timeout, max_concurrency };
  console.log(`base ${base}, state in ${temp}, production queue ${JSON.stringify(settings)}`);

  const report = { base, settings, filler: Number(flags.filler), drains: [], paced: [] };
  if (Number(flags.rounds) > 0)
    for (const delay of flags.delays.split(",").map(Number))
      report.drains.push(...(await drains(plan, Number(flags.rounds), delay)));
  if (flags.paced !== undefined) {
    await paced(plan, "all prices");
    for (const mix of flags.paced.split(",")) {
      const result = await paced(plan, mix);
      report.paced.push({ mix, ...result });
      console.log(`paced sweep, ${mix}`);
      console.table(
        Object.fromEntries(
          SIDES.map((side) => {
            const { batches, ...rest } = result[side];
            return [side, { ...rest, batches: batches.length }];
          }),
        ),
      );
    }
  }
  if (flags.json !== undefined) await writeFile(flags.json, `${JSON.stringify(report, null, 2)}\n`);
} finally {
  await Promise.all(Object.values(sides).map(({ mf }) => mf?.dispose()));
  await rm(temp, { recursive: true, force: true });
}
