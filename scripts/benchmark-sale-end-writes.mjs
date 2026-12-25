// Runs the price writer (applyOffers) from a base commit and from this checkout on two local D1 databases with
// every migration, feeds both the same synthetic offers, and compares what they store, serve and cost.
//   node scripts/benchmark-sale-end-writes.mjs [base] [--smoke] [--json <file>]
// With --time <rounds> it instead times both writers, and the base again as the noise control, over SQLite in this
// process, in CPU time, which other work on the machine moves less than wall time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: "string" },
    smoke: { type: "boolean", default: false },
    time: { type: "string" },
  },
});
const base = execFileSync(
  "git",
  ["rev-parse", "--verify", "--end-of-options", positionals[0] ?? "origin/main"],
  { encoding: "utf8" },
).trim();
const temp = await mkdtemp(join(tmpdir(), "sale-end-writes-"));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 21, 6);
const END = T0 + 10 * DAY;
const SIDES = ["base", "candidate"];

const TABLES = [
  "price_current",
  "game_price_snapshot",
  "price_history_candidate",
  "price_history_minimum",
  "price_check",
  "price_refresh_day",
  "steam_export_regular_price_drops",
];

async function worker() {
  const baseSrc = JSON.stringify(join(temp, "src/prices/refresh.ts"));
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { applyOffers as baseWriter } from ${baseSrc};
        import { applyOffers as candidateWriter } from "./src/prices/refresh.ts";
        import { ADAPTERS } from "./src/prices/engine.ts";
        import { archiveDay } from "./src/prices/archive.ts";
        import { priceHandlers } from "./src/prices/read.ts";
        import { productHistoricalLows } from "./src/prices/historical.ts";
        import { listDeals } from "./src/offers/deals.ts";
        import { priceRows } from "./src/exports/data.ts";

        async function apply(env, { side, store, apiSellable, input }) {
          const db = env["DB_" + side];
          const statements = [];
          const texts = new WeakMap();
          const recording = {
            prepare(sql) {
              const statement = db.prepare(sql);
              const wrap = (inner) => {
                texts.set(inner, sql);
                return inner;
              };
              return { bind: (...binds) => wrap(statement.bind(...binds)), first: () => statement.first() };
            },
            async batch(list) {
              const results = await db.batch(list);
              results.forEach(({ meta }, index) =>
                statements.push({ sql: texts.get(list[index]), read: meta.rows_read, written: meta.rows_written, sqlMs: meta.duration }));
              return results;
            },
          };
          const alerts = [];
          const writer = side === "base" ? baseWriter : candidateWriter;
          const adapter = { ...ADAPTERS[store], ...(apiSellable === undefined ? {} : { apiSellable }) };
          const result = await writer(
            { ...env, DB: recording, DATA: env["DATA_" + side], PRICE_ALERT_QUEUE: { send: async (body) => { alerts.push(body); } } },
            adapter,
            input,
          );
          return { result, statements, alerts };
        }

        async function read(env, { side, now, products, archive }) {
          const DB = env["DB_" + side];
          const DATA = env["DATA_" + side];
          Date.now = () => now;
          const ctx = { waitUntil() {}, passThroughOnException() {} };
          const out = {};
          const call = async (name, handler, path, params) => {
            const url = new URL("https://local.test/" + side + path);
            const request = new Request(url);
            try {
              const response = await handler({
                request, url, params, ctx, db: DB, env: { ...env, DB, DATA }, principal: { plan: "business" },
              });
              out[name] = [response.status, (await response.text()).replaceAll("/" + side + "/", "/")];
            } catch (error) {
              out[name] = String(error);
            }
          };
          for (const { store, productId, region } of products) {
            const params = { store, productId };
            const key = [store, productId, region].join("/");
            await call("price " + key, priceHandlers.product, "/p?region=" + region, params);
            await call("history " + key, priceHandlers.history, "/h?region=" + region, params);
            await call("lows " + key, productHistoricalLows, "/l?region=" + region, params);
          }
          for (const sort of ["discount", "price", "recent"])
            for (const store of ["", "&store=psn", "&store=steam", "&store=fanatical"])
              out["deals " + sort + store] = await listDeals({ DB }, new URL("https://local.test/d?limit=100&sort=" + sort + store + (sort === "price" ? "&currency=USD" : "")), now)
                .then((body) => JSON.stringify(body), String);
          const usage = { d1_rows_read: 0 };
          out.export = [];
          for await (const row of priceRows(DB, now, usage)) out.export.push(row);
          if (archive) {
            for (const store of new Set(products.map((p) => p.store))) await archiveDay({ DB, DATA }, store, archive);
          }
          out.objects = [];
          let cursor;
          do {
            const page = await DATA.list({ cursor });
            for (const { key } of page.objects) out.objects.push([key, await (await DATA.get(key)).text()]);
            cursor = page.truncated ? page.cursor : undefined;
          } while (cursor);
          return out;
        }

        export default {
          async fetch(request, env) {
            const body = await request.json();
            return Response.json(await (body.kind === "apply" ? apply : read)(env, body));
          },
        };`,
    },
    nodePaths: [resolve("node_modules")],
    loader: { ".html": "text", ".css": "text", ".txt": "text", ".md": "text" },
    external: ["cloudflare:*", "node:*"],
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "error",
  });
  return new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      handleStructuredLogs() {},
      d1Databases: ["DB_base", "DB_candidate"],
      r2Buckets: ["DATA_base", "DATA_candidate"],
    }),
  );
}

let mf;
const databases = {};
const post = async (body) => {
  const response = await mf.dispatchFetch("http://local.test/", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
};

const kindOf = (sql) =>
  sql.includes("INSERT INTO game_price_snapshot")
    ? "snapshot"
    : /(INSERT INTO|UPDATE) price_current/.test(sql)
      ? "current"
      : sql.includes("INSERT INTO price_check")
        ? "check"
        : "other";

const seenSql = { base: new Map(), candidate: new Map() };
const measured = [];
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);

/** Applies one read on both sides, checks the outcome is the same, and records the cost of each side. */
async function step(
  label,
  { store = "psn", region = "us", at, offers, apiSellable, checkKey, compare = true, ...rest },
) {
  const input = {
    region,
    checkKey: checkKey ?? `bench:${label}`,
    offers,
    unconfirmedIds: [],
    rawResponses: [{ url: "https://store.example.test/", body: JSON.stringify(offers) }],
    bodyHash: String(at),
    fetchedAt: at,
    ...rest,
  };
  const sides = {};
  for (const side of measured.length % 2 === 0 ? SIDES : SIDES.toReversed()) {
    const { result, statements, alerts } = await post({
      kind: "apply",
      side,
      store,
      apiSellable,
      input,
    });
    for (const { sql } of statements) seenSql[side].set(sql, kindOf(sql));
    const price = statements.filter(({ sql }) => ["snapshot", "current"].includes(kindOf(sql)));
    const current = statements.filter(({ sql }) => kindOf(sql) === "current");
    assert.equal(
      result.priceRowsWritten,
      sum(price, "written"),
      `${label}: reported price rows (${side})`,
    );
    sides[side] = {
      result: { ...result, priceRowsWritten: undefined, alerts },
      cost: {
        statements: statements.length,
        rowsRead: sum(statements, "read"),
        rowsWritten: sum(statements, "written"),
        currentWritten: sum(current, "written"),
      },
    };
  }
  assert.deepEqual(sides.candidate.result, sides.base.result, `${label}: result`);
  if (compare) await compareTables(label);
  const row = {
    label,
    offers: offers.length,
    changes: sides.base.result.changes,
    base: sides.base.cost,
    candidate: sides.candidate.cost,
  };
  measured.push(row);
  return row;
}

async function dump(side) {
  const db = databases[side];
  const rows = {};
  for (const table of TABLES)
    rows[table] = (await db.prepare(`SELECT * FROM ${table}`).all()).results
      .map((row) => JSON.stringify(row))
      .sort();
  // The outbox id is random.
  rows.price_alert_drops = (
    await db
      .prepare(
        `SELECT store, product_id, region, currency, game_id, product_slug, previous_minor, final_minor, observed_at
         FROM price_alert_drops ORDER BY observed_at, product_id, region`,
      )
      .all()
  ).results;
  return rows;
}

async function compareTables(label) {
  const [before, after] = await Promise.all(SIDES.map(dump));
  assert.deepEqual(after, before, `${label}: stored rows`);
  return after;
}

/** Every price_current index holds exactly the rows its table says it should. */
async function checkIndexes(side) {
  const db = databases[side];
  const { results } = await db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'price_current' AND sql IS NOT NULL",
    )
    .all();
  for (const { name, sql } of results) {
    const columns = /\(([^)]*)\)/.exec(sql)[1].replaceAll(" DESC", "");
    const where = /WHERE (.*)$/s.exec(sql)[1];
    const read = async (hint) =>
      (
        await db.prepare(`SELECT ${columns} FROM price_current ${hint} WHERE ${where}`).all()
      ).results
        .map((row) => JSON.stringify(row))
        .sort();
    const indexed = await read(`INDEXED BY ${name}`);
    assert.ok(indexed.length > 0, `${name} is exercised`);
    assert.deepEqual(indexed, await read("NOT INDEXED"), `${side}: ${name}`);
  }
  return results.map(({ name }) => name).sort();
}

/** The index inserts and deletes SQLite compiles for one updated row of a statement. */
async function indexOperations(side) {
  const db = databases[side];
  const names = new Map(
    (
      await db.prepare("SELECT name, rootpage FROM sqlite_master WHERE rootpage > 0").all()
    ).results.map(({ name, rootpage }) => [rootpage, name]),
  );
  const plans = [];
  for (const [sql, kind] of seenSql[side]) {
    if (kind !== "current") continue;
    const binds = ["[]", "psn", "us", 1, "ref"];
    const rows = (
      await db
        .prepare(`EXPLAIN ${sql}`)
        .bind(...binds)
        .all()
    ).results;
    // Trigger programs follow the statement's own, restart at address 0 and reuse its cursor numbers.
    const end = rows.findIndex(({ addr }, index) => index > 0 && addr === 0);
    const program = end === -1 ? rows : rows.slice(0, end);
    const cursors = new Map();
    for (const { opcode, p1, p2 } of program)
      if (opcode === "OpenWrite") cursors.set(p1, names.get(p2) ?? `root ${p2}`);
    // The update arm runs from the conflict to the end, and holds every delete. The insert arm holds none.
    const operations = (wanted) =>
      program
        .filter(
          ({ opcode, p1 }) => opcode === wanted && cursors.get(p1)?.startsWith("price_current_"),
        )
        .map(({ p1 }) => cursors.get(p1))
        .sort();
    const plan = (
      await db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...binds)
        .all()
    ).results;
    plans.push({
      sql,
      indexDeletesPerUpdate: operations("IdxDelete"),
      indexInsertsCompiled: operations("IdxInsert"),
      plan: plan.map(({ detail }) => detail),
    });
  }
  return plans;
}

const psn = (n, fields = {}) => ({
  productId: `UP0001-PPSA${String(n).padStart(5, "0")}_00-BENCH00000000001`,
  status: "priced",
  currency: "USD",
  initialMinor: 6000,
  finalMinor: 3000,
  discountPercent: 50,
  ...fields,
});
const steam = (n, fields = {}) => ({ ...psn(n), productId: String(9_000_000 + n), ...fields });
const many = (count, from, make) => Array.from({ length: count }, (_, index) => make(from + index));

async function seedAlerts(db) {
  const iso = new Date(T0 - DAY).toISOString();
  const game = (id, provider, externalId) => [
    db
      .prepare(
        "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, ?1, ?1, 'steam')",
      )
      .bind(id),
    db
      .prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)")
      .bind(provider, externalId, id),
  ];
  await db.batch([
    db
      .prepare(
        "INSERT INTO accounts (id, name, plan, created_at, updated_at) VALUES ('acct_bench', 'bench', 'business', ?1, ?1)",
      )
      .bind(iso),
    db
      .prepare(
        "INSERT INTO api_keys (id, account_id, key_hash, last4, status, created_at) VALUES ('benchbenchbench0', 'acct_bench', ?1, 'last', 'active', ?2)",
      )
      .bind("0".repeat(64), iso),
    ...["psn", "steam", "fanatical"].map((store) =>
      db
        .prepare(
          `INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, created_at, verified_at)
           VALUES (?1, 'benchbenchbench0', 'https://hooks.example.test/', 'secret', 'challenge', '', ?1, 'us', 'USD', 1, ?2, ?2)`,
        )
        .bind(store, T0 - DAY),
    ),
    ...game("bench-psn", "psn", psn(1).productId),
    ...game("bench-steam", "steam", steam(1).productId),
    ...game("bench-steam-2", "steam", steam(2).productId),
    ...game("bench-steam-3", "steam", steam(3).productId),
    ...many(100, 100, (n) => game(`bench-steam-${n}`, "steam", steam(n).productId)).flat(),
  ]);
}

/** Each case runs on its own product, so the rows it stores can be read back on their own. */
async function equivalence() {
  let at = T0;
  const next = () => (at += HOUR);
  const one = (label, offer, extra = {}) => step(label, { at: next(), offers: [offer], ...extra });
  const changes = async (promise, expected) => {
    const row = await promise;
    assert.equal(row.changes, expected, `${row.label}: changes`);
    return row;
  };
  const member = { program: "PS_PLUS", priceMinor: 2000, endsAt: END };

  await changes(one("new sale without an end", psn(1)), 1);
  await changes(one("missing end learned", psn(1, { saleEndsAt: END })), 1);
  await changes(one("same end repeated", psn(1, { saleEndsAt: END })), 0);
  await changes(one("end extended", psn(1, { saleEndsAt: END + DAY })), 1);
  await changes(
    step("late read with an older end", {
      at: at - HOUR / 2,
      offers: [psn(1, { saleEndsAt: END + 2 * DAY })],
    }),
    0,
  );
  await changes(
    step("redelivered read at the same instant", {
      at,
      offers: [psn(1, { saleEndsAt: END + 3 * DAY })],
    }),
    0,
  );
  await changes(one("read without an end keeps it", psn(1)), 0);
  await changes(one("end shortened", psn(1, { saleEndsAt: END })), 1);
  await changes(one("end withdrawn", psn(1, { saleEndsAt: null })), 1);
  await changes(
    one(
      "deeper price with an end",
      psn(1, { finalMinor: 1500, discountPercent: 75, saleEndsAt: END }),
    ),
    1,
  );
  await changes(
    one(
      "higher price with an end",
      psn(1, { finalMinor: 4500, discountPercent: 25, saleEndsAt: END }),
    ),
    1,
  );
  await changes(
    one(
      "end learned above the stored low",
      psn(1, { finalMinor: 4500, discountPercent: 25, saleEndsAt: END + DAY }),
    ),
    1,
  );
  await changes(
    one(
      "price returns to the low",
      psn(1, { finalMinor: 1500, discountPercent: 75, saleEndsAt: END }),
    ),
    1,
  );
  await changes(
    one(
      "end moves at the low",
      psn(1, { finalMinor: 1500, discountPercent: 75, saleEndsAt: END + DAY }),
    ),
    1,
  );
  await changes(
    one(
      "list price only",
      psn(1, { initialMinor: 6010, finalMinor: 1500, discountPercent: 75, saleEndsAt: END + DAY }),
    ),
    1,
  );
  await changes(
    one(
      "discount label only",
      psn(1, { initialMinor: 6010, finalMinor: 1500, discountPercent: 76, saleEndsAt: END + DAY }),
    ),
    1,
  );
  await changes(
    one(
      "currency change",
      psn(1, { currency: "CAD", finalMinor: 1500, discountPercent: 75, saleEndsAt: END }),
    ),
    1,
  );
  await changes(
    one("sale over", psn(1, { finalMinor: 6000, discountPercent: 0, saleEndsAt: null })),
    1,
  );
  await changes(
    one("product unavailable", { productId: psn(1).productId, status: "unavailable" }),
    1,
  );
  await changes(one("sale returns", psn(1, { saleEndsAt: END })), 1);

  await changes(one("member price joins a sale", psn(2, { saleEndsAt: END, member: null })), 1);
  await changes(one("member price added", psn(2, { saleEndsAt: END, member })), 1);
  await changes(
    one(
      "member price and end both move",
      psn(2, { saleEndsAt: END + DAY, member: { ...member, priceMinor: 1900 } }),
    ),
    1,
  );
  await changes(
    one(
      "member end only",
      psn(2, { saleEndsAt: END + DAY, member: { ...member, priceMinor: 1900, endsAt: END + DAY } }),
    ),
    1,
  );
  await changes(one("member price removed", psn(2, { saleEndsAt: END + DAY, member: null })), 1);
  await changes(
    one(
      "full price with a member price",
      psn(3, { finalMinor: 6000, discountPercent: 0, saleEndsAt: null, member }),
    ),
    1,
  );

  await changes(one("private sale", psn(4), { apiSellable: false }), 1);
  await changes(
    one("private sale learns an end", psn(4, { saleEndsAt: END }), { apiSellable: false }),
    1,
  );
  await changes(
    one("becomes sellable with a new end", psn(4, { saleEndsAt: END + DAY }), {
      apiSellable: true,
    }),
    1,
  );
  await changes(
    one("becomes private with a new end", psn(4, { saleEndsAt: END }), { apiSellable: false }),
    1,
  );
  await changes(
    one("sellable again, same state", psn(4, { saleEndsAt: END }), { apiSellable: true }),
    0,
  );

  await changes(
    one(
      "sale too small to round, no end",
      psn(5, { initialMinor: 1999, finalMinor: 1990, discountPercent: 0 }),
    ),
    1,
  );
  await changes(
    one(
      "sale too small to round learns an end",
      psn(5, { initialMinor: 1999, finalMinor: 1990, discountPercent: 0, saleEndsAt: END }),
    ),
    1,
  );

  const s = (label, offer) => one(label, offer, { store: "steam" });
  await changes(s("steam full price", steam(1, { finalMinor: 6000, discountPercent: 0 })), 1);
  await changes(s("steam sale without an end", steam(1)), 1);
  await changes(s("steam end learned", steam(1, { saleEndsAt: END })), 1);
  await changes(
    s("steam small drop", steam(2, { initialMinor: 1999, finalMinor: 1999, discountPercent: 0 })),
    1,
  );
  await changes(
    s(
      "steam small drop, no end",
      steam(2, { initialMinor: 1999, finalMinor: 1990, discountPercent: 0 }),
    ),
    1,
  );
  await changes(
    s(
      "steam small drop learns an end",
      steam(2, { initialMinor: 1999, finalMinor: 1990, discountPercent: 0, saleEndsAt: END }),
    ),
    1,
  );
  await changes(
    s(
      "steam second full price",
      steam(3, { initialMinor: 1999, finalMinor: 1999, discountPercent: 0 }),
    ),
    1,
  );
  await changes(
    s(
      "steam small drop with an end",
      steam(3, { initialMinor: 1999, finalMinor: 1990, discountPercent: 0, saleEndsAt: END }),
    ),
    1,
  );

  await changes(
    step("one product twice in a read", {
      at: next(),
      offers: [psn(6, { saleEndsAt: END }), psn(6, { saleEndsAt: END + DAY })],
    }),
    1,
  );
  return at;
}

/** Seeded random reads of one store: every kind of change, repeat, gap and late page mixed in the same batches. */
async function randomReads(start, store, make, rounds) {
  let seed = 396;
  const random = (n) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const products = Array.from({ length: 400 }, (_, n) => ({ n, fields: {} }));
  let at = start;
  let changes = 0;
  for (let round = 0; round < rounds; round += 1) {
    at += HOUR;
    const offers = [];
    for (const product of products) {
      if (random(4) === 0) continue;
      const next = { ...product.fields };
      const kind = random(12);
      if (kind < 4) next.saleEndsAt = END + random(4) * 7 * DAY;
      else if (kind === 4) next.saleEndsAt = null;
      else if (kind === 5) next.saleEndsAt = undefined;
      else if (kind === 6)
        Object.assign(
          next,
          [
            { finalMinor: 3000, discountPercent: 50 },
            { finalMinor: 2400, discountPercent: 60 },
            { finalMinor: 6000, discountPercent: 0 },
            { finalMinor: 5990, discountPercent: 0 },
          ][random(4)],
        );
      else if (kind === 7) next.initialMinor = 6000 + random(3);
      else if (kind === 8) next.currency = random(8) === 0 ? "CAD" : "USD";
      else if (kind === 9)
        next.member = [null, undefined, { program: "PS_PLUS", priceMinor: 1000, endsAt: END }][
          random(3)
        ];
      const late = random(20) === 0;
      if (!late) product.fields = next;
      const { productId } = make(product.n);
      offers.push(random(40) === 0 ? { productId, status: "unavailable" } : make(product.n, next));
      if (random(100) === 0) offers.push(make(product.n, { ...next, saleEndsAt: END + 90 * DAY }));
    }
    const row = await step(`random ${store} ${round}`, {
      store,
      at: random(5) === 0 ? at - 1.5 * HOUR : at,
      checkKey: `random:${random(3)}`,
      apiSellable: random(8) !== 0,
      offers,
      // History is append-only, so a later comparison still sees what every round stored.
      compare: round % 10 === 9,
    });
    changes += row.changes;
  }
  assert.ok(changes > 0, `${store}: random reads change something`);
  return at;
}

const WEEK = 7 * DAY;
const SALE_END = T0 + 60 * DAY;
/** A Fanatical request holds up to 2,000 offers. */
const fanatical = (n, fields = {}) => ({ ...psn(n), productId: `game/bench-${n}`, ...fields });
const deeper = { finalMinor: 2400, discountPercent: 60 };

/** Each case starts from its own products, on sale until SALE_END, so no case pays for an earlier one. */
const CASES = [
  ["one week later", (n) => fanatical(n, { saleEndsAt: SALE_END + WEEK })],
  ["unchanged", (n) => fanatical(n, { saleEndsAt: SALE_END })],
  ["unchanged, no date reported", (n) => fanatical(n)],
  [
    "mixed: 20% later, 5% new prices, 75% unchanged",
    (n) =>
      fanatical(
        n,
        n % 20 < 4
          ? { saleEndsAt: SALE_END + WEEK }
          : n % 20 === 4
            ? { ...deeper, saleEndsAt: SALE_END }
            : { saleEndsAt: SALE_END },
      ),
  ],
  [
    "mixed: 1 in 250 later",
    (n) => fanatical(n, { saleEndsAt: n % 250 === 0 ? SALE_END + WEEK : SALE_END }),
  ],
  ["date learned", (n) => fanatical(n, { saleEndsAt: SALE_END }), (n) => fanatical(n)],
  ["date withdrawn", (n) => fanatical(n, { saleEndsAt: null })],
  [
    "late reading, one week later",
    (n) => fanatical(n, { saleEndsAt: SALE_END + WEEK }),
    undefined,
    -1,
  ],
  ["new price, same date", (n) => fanatical(n, { ...deeper, saleEndsAt: SALE_END })],
  ["new price, one week later", (n) => fanatical(n, { ...deeper, saleEndsAt: SALE_END + WEEK })],
  ["sale over", (n) => fanatical(n, { finalMinor: 6000, discountPercent: 0, saleEndsAt: null })],
  ["new products", (n) => fanatical(n, { saleEndsAt: SALE_END }), null],
];

async function costs(start) {
  let at = start;
  let from = 10_000;
  const rows = [];
  for (const size of [1, 250, 2000])
    for (const [
      label,
      make,
      seed = (n) => fanatical(n, { saleEndsAt: SALE_END }),
      shift = 1,
    ] of CASES) {
      const read = { store: "fanatical", at: (at += 2 * HOUR) };
      if (seed !== null) await step(`seed ${from}`, { ...read, offers: many(size, from, seed) });
      rows.push(
        await step(`${size}: ${label}`, {
          ...read,
          at: at + shift * HOUR,
          offers: many(size, from, make),
          compare: false,
        }),
      );
      from += 2000;
    }
  await compareTables("costs");
  return rows;
}

async function workerdVmHwmKb() {
  let maxKb = 0;
  for (const pid of (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name))) {
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    if (!status.includes(`PPid:\t${process.pid}\n`) || !status.includes("Name:\tworkerd\n"))
      continue;
    const match = /^VmHWM:\s+(\d+)\s+kB$/m.exec(status);
    if (match) maxKb = Math.max(maxKb, Number(match[1]));
  }
  return maxKb;
}

async function compareWriters() {
  const startedAt = performance.now();
  mf = await worker();
  const migrations = await readD1Migrations("migrations");
  for (const side of SIDES) {
    databases[side] = await mf.getD1Database(`DB_${side}`);
    for (const { queries } of migrations)
      await databases[side].batch(queries.map((sql) => databases[side].prepare(sql)));
    await seedAlerts(databases[side]);
  }

  let end = await equivalence();
  if (!flags.smoke) {
    end = await randomReads(end, "psn", (n, fields) => psn(100 + n, fields), 40);
    end = await randomReads(end, "fanatical", fanatical, 40);
    end = await randomReads(end, "steam", (n, fields) => steam(100 + n, fields), 40);
  }
  const scenarioSteps = measured.length;
  const stored = await compareTables("scenarios");
  assert.ok(stored.price_alert_drops.length > 0, "alerts fired");
  assert.ok(
    stored.steam_export_regular_price_drops.length > 0,
    "the regular-price export table is exercised",
  );
  const products = [
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ store: "psn", productId: psn(n).productId, region: "us" })),
    ...(flags.smoke ? [1, 2, 3] : [1, 2, 3, 101, 102]).map((n) => ({
      store: "steam",
      productId: steam(n).productId,
      region: "us",
    })),
    ...(flags.smoke
      ? []
      : [1, 2, 3].map((n) => ({
          store: "fanatical",
          productId: fanatical(n).productId,
          region: "us",
        }))),
  ];
  const request = {
    kind: "read",
    now: end + HOUR,
    products,
    archive: new Date(T0).toISOString().slice(0, 10),
  };
  const served = {};
  for (const side of SIDES) served[side] = await post({ ...request, side });
  assert.deepEqual(served.candidate, served.base, "served responses, exports and stored objects");
  for (const [name, value] of Object.entries(served.base))
    if (/^(price|history|lows) /.test(name)) assert.equal(value[0], 200, `${name}: ${value}`);
    else if (name.startsWith("deals ")) assert.ok(JSON.parse(value), `${name}: ${value}`);
  assert.ok(served.base.export.length > 0, "the price export has rows");

  const rows = flags.smoke ? [] : await costs(end + 2 * HOUR);
  const indexes = {};
  const operations = {};
  for (const side of SIDES) {
    indexes[side] = await checkIndexes(side);
    operations[side] = await indexOperations(side);
  }

  console.log(`base ${base}`);
  console.log(
    `${scenarioSteps} scenario steps: same results, rows in ${TABLES.length + 1} tables, ${Object.keys(served.base).length} reads, ${served.base.export.length} export rows, ${served.base.objects.length} stored objects, ${stored.price_alert_drops.length} alert drops`,
  );
  if (flags.smoke) {
    const rssUnit = process.platform === "darwin" ? 1_048_576 : 1024;
    const nodeMb = (process.resourceUsage().maxRSS / rssUnit).toFixed(1);
    const workerdKb = await workerdVmHwmKb();
    const workerd = workerdKb > 0 ? `, workerd VmHWM ${(workerdKb / 1024).toFixed(1)} MB` : "";
    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(2);
    console.log(`smoke: ${elapsed} s (node maxRSS ${nodeMb} MB${workerd})`);
  }
  const diffs = measured
    .slice(0, scenarioSteps)
    .filter(
      ({ label, base: b, candidate: c }) =>
        !label.startsWith("random") && b.rowsWritten !== c.rowsWritten,
    )
    .map(({ label, base: b, candidate: c }) => ({
      label,
      "rows written": `${b.rowsWritten} -> ${c.rowsWritten}`,
    }));
  if (diffs.length > 0) console.table(diffs);
  if (rows.length > 0)
    console.table(
      rows.map(({ label, changes, base: b, candidate: c }) => ({
        label,
        changes,
        statements: `${b.statements} -> ${c.statements}`,
        "rows read": `${b.rowsRead} -> ${c.rowsRead}`,
        "rows written": `${b.rowsWritten} -> ${c.rowsWritten}`,
        "price_current written": `${b.currentWritten} -> ${c.currentWritten}`,
      })),
    );
  for (const side of SIDES)
    for (const { indexDeletesPerUpdate, plan } of operations[side])
      console.log(
        `${side}: ${indexDeletesPerUpdate.length} index deletes per updated row (${indexDeletesPerUpdate.join(", ")})\n  ${plan.join(" | ")}`,
      );
  assert.ok(
    measured.every(({ base: b, candidate: c }) => c.rowsWritten <= b.rowsWritten),
    "no step writes more rows",
  );
  if (flags.json !== undefined)
    await writeFile(
      flags.json,
      `${JSON.stringify({ base, scenarios: measured.slice(0, scenarioSteps), costs: rows, indexes, operations }, null, 2)}\n`,
    );
}

/** D1's batch over SQLite in this process. Every statement is compiled anew, the most an extra one can cost. */
function localD1(db) {
  return {
    prepare: (sql) => ({ bind: (...binds) => ({ sql, binds }) }),
    async batch(list) {
      db.exec("BEGIN");
      const results = list.map(({ sql, binds }) => ({
        results: db.prepare(sql).all(...binds),
        meta: { rows_written: 0 },
      }));
      db.exec("COMMIT");
      return results;
    },
  };
}

async function writerTimes(rounds) {
  const writer = async (side, src) => {
    const outfile = join(temp, `${side}.mjs`);
    await build({
      entryPoints: [join(src, "src/prices/refresh.ts")],
      nodePaths: [resolve("node_modules")],
      external: ["cloudflare:*", "node:*"],
      bundle: true,
      format: "esm",
      logLevel: "error",
      outfile,
    });
    return (await import(pathToFileURL(outfile).href)).applyOffers;
  };
  const migrations = await readD1Migrations("migrations");
  const sides = {};
  for (const [side, src] of [
    ["base", temp],
    ["control", temp],
    ["candidate", process.cwd()],
  ]) {
    const db = new DatabaseSync(":memory:");
    for (const { queries } of migrations) for (const sql of queries) db.exec(sql);
    // Other stores' rows, so the indexes have the depth of a large table.
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 299999)
      INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
        discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
        low_currency, low_minor, low_since)
      SELECT 'filler' || (i % 20), 'p' || i, 'us', 'priced', 'USD', 6000, 6000 - 60 * (i % 90), i % 90, 'k' || i,
        ${T0} - i * 1000, 'store_api', 'direct', 1, 'raw/filler', ${T0} - i * 1000, 'USD', 6000 - 60 * (i % 90),
        ${T0} - i * 1000 FROM n`);
    sides[side] = { apply: await writer(side, src), db, env: { DB: localD1(db) } };
  }
  const DATA = { head: async () => null, put: async () => null };
  const prices = [{}, deeper, { finalMinor: 3600, discountPercent: 40 }];
  const state = many(2000, 0, () => ({ price: 0, week: 0 }));
  const mixes = {
    unchanged: () => {},
    "one week later": (offer) => (offer.week += 1),
    "20% later, 5% new prices": (offer, n) => {
      if (n % 20 < 4) offer.week += 1;
      else if (n % 20 === 4) offer.price = (offer.price + 1) % 3;
    },
    "1 in 250 later": (offer, n) => {
      if (n % 250 === 0) offer.week += 1;
    },
    "new prices": (offer) => (offer.price = (offer.price + 1) % 3),
  };
  const quantile = (values, q) =>
    values.toSorted((a, b) => a - b)[Math.floor((values.length - 1) * q)];
  let at = T0;
  const order = Object.keys(sides);
  const rows = [];
  for (const size of [1, 25, 250, 2000])
    for (const [mix, change] of Object.entries(mixes)) {
      const times = { base: [], control: [], candidate: [] };
      const repeats = { 1: 20, 25: 10, 250: 4 }[size] ?? 1;
      for (let round = -2; round < rounds; round += 1) {
        const reads = Array.from({ length: repeats }, () => {
          state.slice(0, size).forEach(change);
          at += HOUR / 60;
          const offers = state
            .slice(0, size)
            .map(({ price, week }, n) =>
              fanatical(n, { ...prices[price], saleEndsAt: SALE_END + week * WEEK }),
            );
          return { offers, fetchedAt: at };
        });
        for (const side of order) {
          const { apply, env } = sides[side];
          const start = process.cpuUsage();
          for (const { offers, fetchedAt } of reads)
            await apply(
              { ...env, DATA },
              { store: "fanatical", route: "store_api", fetchStep: "direct", apiSellable: true },
              {
                region: "us",
                checkKey: `time:${size}`,
                offers,
                unconfirmedIds: [],
                rawResponses: [],
                bodyHash: String(fetchedAt),
                fetchedAt,
              },
            );
          const { user, system } = process.cpuUsage(start);
          if (round >= 0) times[side].push((user + system) / 1000 / repeats);
        }
        order.push(order.shift());
      }
      const ratio = (side) => {
        const ratios = times[side].map((ms, round) => ms / times.base[round]);
        let seed = 1;
        const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
        const medians = Array.from({ length: 2000 }, () =>
          quantile(
            ratios.map(() => ratios[Math.floor(random() * ratios.length)]),
            0.5,
          ),
        );
        return `${quantile(ratios, 0.5).toFixed(3)} [${quantile(medians, 0.025).toFixed(3)}, ${quantile(medians, 0.975).toFixed(3)}]`;
      };
      rows.push({
        offers: size,
        mix,
        "base ms": quantile(times.base, 0.5).toFixed(3),
        "candidate ms": quantile(times.candidate, 0.5).toFixed(3),
        "base again / base": ratio("control"),
        "candidate / base": ratio("candidate"),
      });
    }
  const stored = (side) =>
    TABLES.map((table) => JSON.stringify(sides[side].db.prepare(`SELECT * FROM ${table}`).all()));
  assert.deepEqual(stored("candidate"), stored("base"), "timed rows");
  return rows;
}

try {
  const archive = join(temp, "base.tar");
  execFileSync("git", ["archive", "--output", archive, base, "src"]);
  execFileSync("tar", ["-xf", archive, "-C", temp]);
  if (flags.time !== undefined) {
    const times = await writerTimes(Number(flags.time));
    console.log(`base ${base}, median CPU time of one read, ratios with 95% intervals`);
    console.table(times);
    if (flags.json !== undefined)
      await writeFile(flags.json, `${JSON.stringify({ base, times }, null, 2)}\n`);
  } else await compareWriters();
} finally {
  await mf?.dispose();
  await rm(temp, { recursive: true, force: true });
}
