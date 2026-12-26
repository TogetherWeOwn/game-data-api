// Runs the price writer (applyOffers) from a base commit and from this checkout on two local D1 databases with
// every migration, feeds both the same synthetic offers, and compares what they store, serve and cost. Reads that
// commit out of time order are compared with the base writer getting the same reads in order, on a third database.
//   node scripts/benchmark-sale-end-writes.mjs [base] [--json <file>]
// With --time <rounds> it instead times both writers, and the base again as the noise control, over SQLite in this
// process, in CPU time, which other work on the machine moves less than wall time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  options: { json: { type: "string" }, time: { type: "string" } },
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
/** The base writer, given in time order what the others get out of order. */
const IN_ORDER = "ordered";

const TABLES = [
  "price_current",
  "game_price_snapshot",
  "price_history_candidate",
  "price_history_minimum",
  "price_check",
  "price_refresh_day",
  "steam_export_regular_price_drops",
];
/** The columns both writers fill. Only the one with migration 0052 also keeps a check's earlier reads. */
const COLUMNS = {
  price_check:
    "store, region, check_key, checked_at, last_success_at, body_hash, confirmed, confirmed_count, last_error",
};
const rowsOf = (table) => `SELECT ${COLUMNS[table] ?? "*"} FROM ${table}`;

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
        import { PLANS } from "./src/plans.ts";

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
              // A rejected batch writes nothing and reports no rows read, but its statements were sent.
              const results = await db.batch(list).catch((error) => {
                for (const inner of list) statements.push({ sql: texts.get(inner), read: 0, written: 0, sqlMs: 0, rejected: true });
                throw error;
              });
              results.forEach(({ meta }, index) =>
                statements.push({ sql: texts.get(list[index]), read: meta.rows_read, written: meta.rows_written, sqlMs: meta.duration }));
              return results;
            },
          };
          const alerts = [];
          const writer = side === "candidate" ? candidateWriter : baseWriter;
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
                request, url, params, ctx, db: DB, env: { ...env, DB, DATA }, principal: { plan: "business", entitlements: new Set(PLANS.business.entitlements) },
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
      d1Databases: [...SIDES, IN_ORDER].map((side) => `DB_${side}`),
      r2Buckets: [...SIDES, IN_ORDER].map((side) => `DATA_${side}`),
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
  /(INSERT INTO|DELETE FROM) (game_price_snapshot|price_point|price_history_)/.test(sql)
    ? "snapshot"
    : /(INSERT INTO|UPDATE) price_current/.test(sql)
      ? "current"
      : sql.includes("INSERT INTO price_check")
        ? "check"
        : "other";

const seenSql = { base: new Map(), candidate: new Map(), [IN_ORDER]: new Map() };
const measured = [];
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);

/** Applies one read on one side, and measures it. */
async function applyRead(
  side,
  label,
  { store = "psn", region = "us", at, offers, apiSellable, checkKey, ...rest },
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
  return {
    result: { ...result, priceRowsWritten: undefined, alerts },
    cost: {
      statements: statements.length,
      rejectedStatements: statements.filter(({ rejected }) => rejected).length,
      rowsRead: sum(statements, "read"),
      rowsWritten: sum(statements, "written"),
      currentWritten: sum(current, "written"),
    },
  };
}

/** Applies one read on both sides, checks the outcome is the same, and records the cost of each side. */
async function step(label, { compare = true, ...read }) {
  const sides = {};
  for (const side of measured.length % 2 === 0 ? SIDES : SIDES.toReversed())
    sides[side] = await applyRead(side, label, read);
  assert.deepEqual(sides.candidate.result, sides.base.result, `${label}: result`);
  if (compare) await compareTables(label);
  const row = {
    label,
    offers: read.offers.length,
    changes: sides.base.result.changes,
    base: sides.base.cost,
    candidate: sides.candidate.cost,
  };
  measured.push(row);
  return row;
}

/**
 * Commits reads of one store out of time order. The base drops the late ones. This checkout has to end with every
 * change where the base has it after the same reads in time order, and with no reading left unplaced.
 */
async function commitLate(label, reads) {
  const region = "late";
  const rows = [];
  for (const [index, read] of reads.entries()) {
    const name = `${label} ${index}`;
    const base = await applyRead("base", name, { ...read, region });
    const candidate = await applyRead("candidate", name, { ...read, region });
    rows.push({
      label: name,
      changes: [base.result.changes, candidate.result.changes],
      base: base.cost,
      candidate: candidate.cost,
    });
  }
  // A check key's reads differ only in time, so each read keeps its commit label on every side.
  for (const [index, read] of [...reads.entries()].toSorted(([, a], [, b]) => a.at - b.at))
    await applyRead(IN_ORDER, `${label} ${index}`, { ...read, region });
  const store = reads[0].store ?? "psn";
  const stored = async (side, table) =>
    (
      await databases[side]
        .prepare(`${rowsOf(table)} WHERE store = ?1 AND region = ?2`)
        .bind(store, region)
        .all()
    ).results
      .map((row) => JSON.stringify(row))
      .sort();
  for (const table of [
    "game_price_snapshot",
    "price_current",
    "price_history_candidate",
    "price_history_minimum",
  ])
    assert.deepEqual(
      await stored("candidate", table),
      await stored(IN_ORDER, table),
      `${label}: ${table} as after reads in time order`,
    );
  assert.deepEqual(await stored("candidate", "price_point"), [], `${label}: every reading placed`);
  return rows;
}

async function dump(side) {
  const db = databases[side];
  const rows = {};
  for (const table of TABLES)
    rows[table] = (await db.prepare(rowsOf(table)).all()).results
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
    step("redelivered read at the same instant", {
      at,
      checkKey: "bench:end extended",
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

/**
 * A reading we may not resell. The base stores it as the product's price and hides it when read. This checkout keeps
 * it as a point, so it never starts or ends a public price.
 */
async function privateReads(at) {
  const product = psn(4).productId;
  const counts = { base: [], candidate: [] };
  const reads = [
    [false, {}],
    [false, { saleEndsAt: END }],
    [true, { saleEndsAt: END + DAY }],
    [false, { saleEndsAt: END }],
    [true, { saleEndsAt: END }],
  ];
  for (const [index, [apiSellable, fields]] of reads.entries())
    for (const side of SIDES) {
      const { result } = await applyRead(side, `private ${index}`, {
        region: "private",
        at: at + index * HOUR,
        checkKey: apiSellable ? "public" : "private",
        offers: [psn(4, fields)],
        apiSellable,
      });
      counts[side].push(result.changes);
    }
  assert.deepEqual(counts, { base: [1, 1, 1, 1, 0], candidate: [1, 1, 1, 0, 1] });
  const stored = async (table) =>
    (
      await databases.candidate
        .prepare(
          `SELECT observed_at AS at, api_sellable AS sellable FROM ${table} WHERE product_id = ?1 AND region = 'private' ORDER BY 1`,
        )
        .bind(product)
        .all()
    ).results.map((row) => [(row.at - at) / HOUR, row.sellable]);
  assert.deepEqual(await stored("game_price_snapshot"), [
    [2, 1],
    [4, 1],
  ]);
  assert.deepEqual(await stored("price_point"), [
    [0, 0],
    [1, 0],
  ]);
}

/**
 * Seeded random reads of one store: every kind of change, repeat and gap mixed in the same batches. With `late`, a
 * third of the pages were read before the page committed ahead of them. Those pages report every field and list a
 * product once: what a page leaves out is filled in from what is stored when it commits.
 */
function randomReads(start, store, make, rounds, late = false) {
  let seed = 396;
  const random = (n) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const products = Array.from({ length: 400 }, (_, n) => ({
    n,
    fields: late ? { saleEndsAt: null, member: null } : {},
  }));
  let at = start;
  const reads = [];
  for (let round = 0; round < rounds; round += 1) {
    at += HOUR;
    const offers = [];
    for (const product of products) {
      if (random(4) === 0) continue;
      const next = { ...product.fields };
      const kind = random(12);
      if (kind < 4) next.saleEndsAt = END + random(4) * 7 * DAY;
      else if (kind === 4) next.saleEndsAt = null;
      else if (kind === 5) next.saleEndsAt = late ? END : undefined;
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
        next.member = [
          null,
          late ? null : undefined,
          { program: "PS_PLUS", priceMinor: 1000, endsAt: END },
        ][random(3)];
      const passing = random(20) === 0;
      if (!passing) product.fields = next;
      const { productId } = make(product.n);
      offers.push(random(40) === 0 ? { productId, status: "unavailable" } : make(product.n, next));
      if (!late && random(100) === 0)
        offers.push(make(product.n, { ...next, saleEndsAt: END + 90 * DAY }));
    }
    reads.push({
      store,
      at: late && random(3) === 0 ? at - 1.5 * HOUR : at,
      checkKey: `random:${random(3)}`,
      offers,
    });
  }
  return reads;
}

async function randomSteps(start, store, make, rounds) {
  const reads = randomReads(start, store, make, rounds);
  let changes = 0;
  // History is append-only, so a later comparison still sees what every round stored.
  for (const [round, read] of reads.entries())
    changes += (await step(`random ${store} ${round}`, { ...read, compare: round % 10 === 9 }))
      .changes;
  assert.ok(changes > 0, `${store}: random reads change something`);
  return reads.at(-1).at;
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
    for (const [label, make, seed = (n) => fanatical(n, { saleEndsAt: SALE_END })] of CASES) {
      const read = { store: "fanatical", at: (at += 2 * HOUR) };
      if (seed !== null) await step(`seed ${from}`, { ...read, offers: many(size, from, seed) });
      rows.push(
        await step(`${size}: ${label}`, {
          ...read,
          at: at + HOUR,
          offers: many(size, from, make),
          compare: false,
        }),
      );
      from += 2000;
    }
  await compareTables("costs");
  return rows;
}

/** A page read at 1h that commits after the page of 2h. The base drops it, whatever it holds. */
async function lateCosts(start) {
  let at = start;
  let from = 0;
  const rows = [];
  const onSale = (n) => fanatical(n, { saleEndsAt: SALE_END, member: null });
  const repriced = (n) => ({ ...onSale(n), ...deeper });
  const one = (make) => (n) => (n % 250 === 0 ? make(n) : onSale(n));
  for (const size of [1, 250, 2000])
    for (const [label, second, late] of [
      ["late, unchanged", onSale, onSale],
      ["late, 1 in 250 had another price", onSale, one(repriced)],
      ["late, every price had changed since", repriced, onSale],
      ["late, saw every new price first", repriced, repriced],
      ["late, every price differed for an hour", onSale, repriced],
    ]) {
      at += 4 * HOUR;
      const read = (hour, make) => ({
        store: "fanatical",
        at: at + hour * HOUR,
        checkKey: `late:${hour}`,
        offers: many(size, from, make),
      });
      const [, , row] = await commitLate(`${size}: ${label}`, [
        read(0, onSale),
        read(2, second),
        read(1, late),
      ]);
      rows.push({ ...row, label: `${size}: ${label}` });
      from += 2000;
    }
  return rows;
}

async function compareWriters() {
  mf = await worker();
  const migrations = await readD1Migrations("migrations");
  for (const side of [...SIDES, IN_ORDER]) {
    databases[side] = await mf.getD1Database(`DB_${side}`);
    for (const { queries } of migrations)
      await databases[side].batch(queries.map((sql) => databases[side].prepare(sql)));
    await seedAlerts(databases[side]);
  }

  let end = await equivalence();
  end = await randomSteps(end, "psn", (n, fields) => psn(100 + n, fields), 40);
  end = await randomSteps(end, "fanatical", fanatical, 40);
  end = await randomSteps(end, "steam", (n, fields) => steam(100 + n, fields), 40);
  const scenarioSteps = measured.length;
  const stored = await compareTables("scenarios");
  assert.ok(stored.price_alert_drops.length > 0, "alerts fired");
  assert.ok(
    stored.steam_export_regular_price_drops.length > 0,
    "the regular-price export table is exercised",
  );
  const products = [
    ...[1, 2, 3, 5, 6].map((n) => ({ store: "psn", productId: psn(n).productId, region: "us" })),
    ...[1, 2, 3, 101, 102].map((n) => ({
      store: "steam",
      productId: steam(n).productId,
      region: "us",
    })),
    ...[1, 2, 3].map((n) => ({
      store: "fanatical",
      productId: fanatical(n).productId,
      region: "us",
    })),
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

  const rows = await costs(end + 2 * HOUR);
  const indexes = {};
  const operations = {};
  for (const side of SIDES) {
    indexes[side] = await checkIndexes(side);
    operations[side] = await indexOperations(side);
  }

  // What this checkout stores on purpose where the base does not.
  let lateReads = 0;
  for (const [store, make] of [
    ["psn", (n, fields) => psn(100 + n, fields)],
    ["fanatical", (n, fields) => fanatical(100_000 + n, fields)],
    ["steam", (n, fields) => steam(100 + n, fields)],
  ]) {
    const reads = randomReads(end, store, make, 40, true);
    const placed = await commitLate(`random late ${store}`, reads);
    lateReads += reads.filter(({ at }, index) => at < reads[index - 1]?.at).length;
    assert.ok(
      sum(
        placed.map(({ changes: [dropped, kept] }) => ({ more: kept - dropped })),
        "more",
      ) > 0,
      `${store}: late reads change something`,
    );
  }
  const late = await lateCosts(end);
  await privateReads(end);

  console.log(`base ${base}`);
  console.log(
    `${scenarioSteps} scenario steps: same results, rows in ${TABLES.length + 1} tables, ${Object.keys(served.base).length} reads, ${served.base.export.length} export rows, ${served.base.objects.length} stored objects, ${stored.price_alert_drops.length} alert drops`,
  );
  console.table(
    measured
      .slice(0, scenarioSteps)
      .filter(
        ({ label, base: b, candidate: c }) =>
          !label.startsWith("random") && b.rowsWritten !== c.rowsWritten,
      )
      .map(({ label, base: b, candidate: c }) => ({
        label,
        "rows written": `${b.rowsWritten} -> ${c.rowsWritten}`,
      })),
  );
  console.log(
    `120 random reads out of order, ${lateReads} of them late: the history, current price and low the base stores in order`,
  );
  console.table(
    [
      ...rows,
      ...late.map((row) => ({ ...row, changes: `${row.changes[0]} -> ${row.changes[1]}` })),
    ].map(({ label, changes, base: b, candidate: c }) => ({
      label,
      changes,
      statements: `${b.statements} -> ${c.statements}`,
      "of them rejected": `${b.rejectedStatements} -> ${c.rejectedStatements}`,
      "rows read, committed batches": `${b.rowsRead} -> ${c.rowsRead}`,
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
      `${JSON.stringify({ base, scenarios: measured.slice(0, scenarioSteps), costs: rows, late, indexes, operations }, null, 2)}\n`,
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
    TABLES.map((table) => JSON.stringify(sides[side].db.prepare(rowsOf(table)).all()));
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
