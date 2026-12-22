#!/usr/bin/env node
// Stored bytes and exactness of price history for #384. Synthetic data only, no network.
//
//   node scripts/benchmark-price-history.mjs --seeds 1,2,3,4,5 --days 365 [--stores steam,gog] [--volatile] [--out file]
//
// Each seed builds one list of arrivals and plays it, in order, into every layout:
//   base    the tables, indexes and triggers of migrations/, unchanged
//   rows    one SQL row per observation, with repeated text moved to small tables
//   packed  new rows in the table of today, older days in blobs (scripts/price-history-store.mjs)
// scripts/benchmark-price-history-cost.mjs compares what base and packed cost to run.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import {
  bytesToHex,
  canonicalKey,
  COLUMNS,
  hexToBytes,
  lowsOf,
  ROUTES,
  scopeKey,
  sourceOf,
  STEPS,
} from "./price-history-codec.mjs";
import {
  dayKey,
  dayPrefix,
  decodeDay,
  encodeDay,
  encodeLists,
  listsKey,
  offerRecords,
  pack,
  packedOffers,
  packedRows,
  SCHEMA,
  TABLES,
  unpack,
} from "./price-history-store.mjs";
import { buildWorld, chunks, DAY, sha256, slug, START } from "./price-history-world.mjs";

const PAGE_ROWS = 5_000;

// -------------------------------------------------------------------------------------- layouts

const migrations = readdirSync("migrations").toSorted();
const keyOf = (row) => JSON.stringify([row.store, row.product_id, row.region]);
const byOffer = (rows) => {
  const offers = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!offers.has(key)) offers.set(key, []);
    offers.get(key).push(row);
  }
  return offers;
};

export function openDatabase(file) {
  rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA cache_size = -200000");
  return db;
}

function addEvents(db, events) {
  // The migrations register Steam's own events for the same windows.
  db.exec("DELETE FROM price_sale_event");
  const insert = db.prepare(
    "INSERT INTO price_sale_event (id, store, starts_at, ends_at) VALUES (?, ?, ?, ?)",
  );
  for (const event of events) insert.run(event.id, event.store, event.starts_at, event.ends_at);
}

/** The part of a D1 binding the store uses, on a local SQLite file. */
export function localD1(db) {
  const run = ({ sql, args }) => ({
    results: db
      .prepare(sql)
      .all(...args)
      .map((row) => ({ ...row })),
  });
  const statement = (sql, args = []) => ({
    sql,
    args,
    bind: (...values) => statement(sql, values),
    all: async () => run({ sql, args }),
  });
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map(run);
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const binary = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byKey = (a, b) =>
  binary(a.store, b.store) ||
  binary(a.product_id, b.product_id) ||
  binary(a.region, b.region) ||
  a.observed_at - b.observed_at;

const marks = (count) => Array(count).fill("?").join(", ");

export const base = {
  tables: [
    "game_price_snapshot",
    "game_price_snapshot_public_history",
    "game_price_snapshot_unsellable",
    "price_history_candidate",
    "price_history_minimum",
  ],
  create(db, world) {
    for (const file of migrations) db.exec(readFileSync(join("migrations", file), "utf8"));
    addEvents(db, world.events);
  },
  player(db) {
    // SNAPSHOT_SQL in src/prices/refresh.ts skips an offer it already stored at this time.
    const insert = db.prepare(
      `INSERT INTO game_price_snapshot (${COLUMNS.join(", ")}) VALUES (${marks(COLUMNS.length)}) ON CONFLICT DO NOTHING`,
    );
    const correct = db.prepare(
      `UPDATE game_price_snapshot SET ${COLUMNS.slice(4)
        .map((name) => `${name} = ?`)
        .join(", ")}
       WHERE store = ? AND product_id = ? AND region = ? AND observed_at = ?`,
    );
    return {
      apply({ kind, rows }) {
        for (const row of rows) {
          const values = COLUMNS.map((name) => row[name]);
          if (kind === "correct") correct.run(...values.slice(4), ...values.slice(0, 4));
          else insert.run(...values);
        }
      },
    };
  },
  dump: (db) =>
    db
      .prepare(
        `SELECT ${COLUMNS.join(", ")} FROM game_price_snapshot ORDER BY store, product_id, region, observed_at`,
      )
      .all()
      .map((row) => ({ ...row })),
  lows(db) {
    const lows = new Map();
    const at = (row) => {
      const key = keyOf(row);
      if (!lows.has(key)) lows.set(key, { candidates: [], minimums: [] });
      return lows.get(key);
    };
    for (const row of db.prepare("SELECT * FROM price_history_candidate").all())
      at(row).candidates.push([row.currency, row.observed_at, row.final_minor]);
    for (const row of db.prepare("SELECT * FROM price_history_minimum").all())
      at(row).minimums.push([row.scope, row.currency, row.observed_at, row.final_minor]);
    return lows;
  },
};

/** Ids for markets and scopes, kept in memory while a world plays. */
function dictionary(db) {
  const addMarket = db.prepare("INSERT INTO ph_market (id, store, region) VALUES (?, ?, ?)");
  const addScope = db.prepare(
    "INSERT INTO ph_scope (id, market, check_key, ref, route, step, sellable, inline) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const marketIds = new Map();
  const scopeIds = new Map();
  const scopes = new Map();
  return {
    scopes,
    market(row) {
      const key = JSON.stringify([row.store, row.region]);
      if (!marketIds.has(key)) {
        marketIds.set(key, marketIds.size + 1);
        addMarket.run(marketIds.size, row.store, row.region);
      }
      return marketIds.get(key);
    },
    scope(market, scope) {
      const key = `${market} ${scopeKey(scope)}`;
      if (!scopeIds.has(key)) {
        const id = scopeIds.size + 1;
        scopeIds.set(key, id);
        scopes.set(id, scope);
        addScope.run(
          id,
          market,
          scope.check_key,
          scope.ref,
          scope.route,
          scope.step,
          scope.sellable,
          scope.inline,
        );
      }
      return scopeIds.get(key);
    },
  };
}

const readScopes = (db) =>
  new Map(
    db
      .prepare("SELECT * FROM ph_scope")
      .all()
      .map((scope) => [scope.id, { ...scope }]),
  );

/** Public prices only, as in the triggers of migrations 0027 and 0032. */
const LOWS_TRIGGERS = `
CREATE TRIGGER rs_candidate_on_row AFTER INSERT ON rs_row WHEN NEW.status = 0 AND NEW.public = 1
BEGIN
  DELETE FROM rs_candidate WHERE offer = NEW.offer AND currency = NEW.currency AND final_minor >= NEW.final_minor AND observed_at < NEW.observed_at;
  INSERT INTO rs_candidate SELECT NEW.offer, NEW.currency, NEW.observed_at, NEW.final_minor
  WHERE NEW.final_minor < COALESCE((SELECT final_minor FROM rs_candidate WHERE offer = NEW.offer AND currency = NEW.currency
    AND observed_at > NEW.observed_at ORDER BY observed_at LIMIT 1), 9223372036854775807) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER rs_minimum_on_row AFTER INSERT ON rs_row WHEN NEW.status = 0 AND NEW.public = 1
BEGIN
  INSERT INTO rs_minimum SELECT NEW.offer, scope, NEW.currency, NEW.observed_at, NEW.final_minor FROM (
    SELECT 0 AS scope UNION ALL SELECT e.rowid FROM rs_event e JOIN rs_offer o ON o.id = NEW.offer JOIN ph_market m ON m.id = o.market
    WHERE e.store = m.store AND e.starts_at <= NEW.observed_at AND NEW.observed_at < e.ends_at AND NEW.final_minor < NEW.initial_minor
  ) WHERE TRUE ON CONFLICT (offer, scope, currency) DO UPDATE SET final_minor = excluded.final_minor, observed_at = excluded.observed_at
  WHERE excluded.final_minor < rs_minimum.final_minor OR (excluded.final_minor = rs_minimum.final_minor AND excluded.observed_at > rs_minimum.observed_at);
END;`;

const rows = {
  tables: [
    "ph_market",
    "sqlite_autoindex_ph_market_1",
    "ph_scope",
    "ph_scope_market",
    "rs_offer",
    "rs_offer_key",
    "rs_source",
    "rs_row",
    "rs_candidate",
    "rs_minimum",
    "rs_currency",
  ],
  create(db, world) {
    // rs_event is the existing calendar. It is the same size in every layout and is not counted.
    db.exec(`${SCHEMA}
      DROP TABLE ph_page; DROP TABLE ph_series;
      CREATE TABLE rs_offer (id INTEGER PRIMARY KEY, market INTEGER NOT NULL, product_id TEXT NOT NULL) STRICT;
      CREATE UNIQUE INDEX rs_offer_key ON rs_offer (market, product_id);
      CREATE TABLE rs_currency (id INTEGER PRIMARY KEY, code TEXT NOT NULL) STRICT;
      CREATE TABLE rs_source (id INTEGER PRIMARY KEY, scope INTEGER NOT NULL, hash BLOB) STRICT;
      CREATE TABLE rs_row (offer INTEGER NOT NULL, observed_at INTEGER NOT NULL, source INTEGER NOT NULL, status INTEGER NOT NULL,
        public INTEGER NOT NULL, currency INTEGER, initial_minor INTEGER, final_minor INTEGER, discount_percent INTEGER,
        sale_ends_at INTEGER, state_key TEXT, member_program TEXT, member_price_minor INTEGER, member_price_ends_at INTEGER,
        PRIMARY KEY (offer, observed_at)) STRICT, WITHOUT ROWID;
      CREATE TABLE rs_candidate (offer INTEGER NOT NULL, currency INTEGER NOT NULL, observed_at INTEGER NOT NULL, final_minor INTEGER NOT NULL,
        PRIMARY KEY (offer, currency, observed_at)) STRICT, WITHOUT ROWID;
      CREATE TABLE rs_minimum (offer INTEGER NOT NULL, scope INTEGER NOT NULL, currency INTEGER NOT NULL, observed_at INTEGER NOT NULL,
        final_minor INTEGER NOT NULL, PRIMARY KEY (offer, scope, currency)) STRICT, WITHOUT ROWID;
      CREATE TABLE rs_event (id TEXT NOT NULL, store TEXT NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL) STRICT;
      ${LOWS_TRIGGERS}`);
    const insert = db.prepare("INSERT INTO rs_event VALUES (?, ?, ?, ?)");
    for (const event of world.events)
      insert.run(event.id, event.store, event.starts_at, event.ends_at);
  },
  player(db) {
    const ids = dictionary(db);
    const offers = new Map();
    const currencies = new Map();
    const recent = new Map();
    let sources = 0;
    const addOffer = db.prepare("INSERT INTO rs_offer VALUES (?, ?, ?)");
    const addCurrency = db.prepare("INSERT INTO rs_currency VALUES (?, ?)");
    const addSource = db.prepare("INSERT INTO rs_source VALUES (?, ?, ?)");
    const columns =
      "offer, observed_at, source, status, public, currency, initial_minor, final_minor, discount_percent, sale_ends_at, state_key, member_program, member_price_minor, member_price_ends_at";
    const insert = db.prepare(
      `INSERT INTO rs_row (${columns}) VALUES (${marks(14)}) ON CONFLICT DO NOTHING`,
    );
    const correct = db.prepare(
      `UPDATE rs_row SET (${columns.split(", ").slice(2).join(", ")}) = (${marks(12)}) WHERE offer = ? AND observed_at = ?`,
    );
    const known = db.prepare("SELECT 1 FROM rs_row WHERE offer = ? AND observed_at = ?");
    return {
      apply({ kind, rows: incoming }) {
        for (const row of incoming) {
          const market = ids.market(row);
          const key = keyOf(row);
          if (!offers.has(key)) {
            offers.set(key, offers.size + 1);
            addOffer.run(offers.size, market, row.product_id);
          }
          const offer = offers.get(key);
          if (kind !== "correct" && known.get(offer, row.observed_at)) continue;
          if (row.currency !== null && !currencies.has(row.currency)) {
            currencies.set(row.currency, currencies.size + 1);
            addCurrency.run(currencies.size, row.currency);
          }
          const { scope, hash } = sourceOf(row);
          const scopeId = ids.scope(market, scope);
          const entry = `${scopeId} ${hash}`;
          if (!recent.has(entry)) {
            recent.set(entry, ++sources);
            addSource.run(sources, scopeId, hash && hexToBytes(hash));
          }
          const values = [
            offer,
            row.observed_at,
            recent.get(entry),
            ["priced", "no_price", "unavailable"].indexOf(row.status),
            row.api_sellable === 1 && row.source_route !== "affiliate_feed" ? 1 : 0,
            row.currency && currencies.get(row.currency),
            row.initial_minor,
            row.final_minor,
            row.discount_percent,
            row.sale_ends_at,
            row.state_key === canonicalKey(row) ? null : row.state_key,
            row.member_program,
            row.member_price_minor,
            row.member_price_ends_at,
          ];
          if (kind === "correct") correct.run(...values.slice(2), ...values.slice(0, 2));
          else insert.run(...values);
        }
      },
    };
  },
  dump(db) {
    const scopes = readScopes(db);
    return db
      .prepare(
        `SELECT m.store, o.product_id, m.region, r.observed_at, r.status, c.code AS currency, r.initial_minor, r.final_minor,
           r.discount_percent, r.sale_ends_at, r.state_key, s.scope, s.hash, r.member_program, r.member_price_minor, r.member_price_ends_at
         FROM rs_row r JOIN rs_offer o ON o.id = r.offer JOIN ph_market m ON m.id = o.market JOIN rs_source s ON s.id = r.source
         LEFT JOIN rs_currency c ON c.id = r.currency ORDER BY m.store, o.product_id, m.region, r.observed_at`,
      )
      .all()
      .map(({ scope: id, hash, ...row }) => {
        const scope = scopes.get(id);
        const key =
          scope.inline && scope.ref === null
            ? scope.check_key.replace("{product}", slug(row.product_id))
            : scope.check_key;
        const full = {
          ...row,
          status: ["priced", "no_price", "unavailable"][row.status],
          source_route: ROUTES[scope.route],
          fetch_step: STEPS[scope.step],
          api_sellable: scope.sellable,
          source_ref: scope.ref ?? `raw/${row.store}/${row.region}/${key}/${bytesToHex(hash)}.json`,
        };
        full.state_key ??= canonicalKey(full);
        return Object.fromEntries(COLUMNS.map((name) => [name, full[name]]));
      });
  },
  lows(db) {
    const names = new Map(
      db
        .prepare("SELECT rowid AS n, id FROM rs_event")
        .all()
        .map((e) => [e.n, e.id]),
    );
    const lows = new Map();
    const at = (row) => {
      const key = keyOf(row);
      if (!lows.has(key)) lows.set(key, { candidates: [], minimums: [] });
      return lows.get(key);
    };
    const from =
      "JOIN rs_offer o ON o.id = x.offer JOIN ph_market m ON m.id = o.market JOIN rs_currency c ON c.id = x.currency";
    const offer =
      "m.store, o.product_id, m.region, c.code AS currency, x.observed_at, x.final_minor";
    for (const row of db.prepare(`SELECT ${offer} FROM rs_candidate x ${from}`).all())
      at(row).candidates.push([row.currency, row.observed_at, row.final_minor]);
    for (const row of db.prepare(`SELECT ${offer}, x.scope FROM rs_minimum x ${from}`).all())
      at(row).minimums.push([
        names.get(row.scope) ?? "all-time",
        row.currency,
        row.observed_at,
        row.final_minor,
      ]);
    return lows;
  },
};

const LOWS_TRIGGER_NAMES = [
  "price_history_candidate_on_snapshot",
  "price_history_minimum_on_snapshot",
];

/** Adds the packed tables and stops the upkeep of the lows tables. Returns what rollBack needs. */
export function addPackedTables(db) {
  const triggers = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name IN (${marks(2)})`)
    .all(...LOWS_TRIGGER_NAMES)
    .map(({ sql }) => sql);
  assert.equal(triggers.length, 2);
  db.exec(LOWS_TRIGGER_NAMES.map((name) => `DROP TRIGGER ${name};`).join("\n"));
  db.exec(`DELETE FROM price_history_candidate; DELETE FROM price_history_minimum; ${SCHEMA}`);
  return triggers;
}

/** Back to the tables of today. It can stop between two calls of unpack and start again. */
export async function rollBack(d1, triggers, limit = 50) {
  await d1.batch([
    ...triggers.map((sql) =>
      d1.prepare(sql.replace("CREATE TRIGGER ", "CREATE TRIGGER IF NOT EXISTS ")),
    ),
    d1.prepare("DELETE FROM price_history_candidate"),
    d1.prepare("DELETE FROM price_history_minimum"),
    // The triggers fill the lows from inserts, so the rows that are not packed are inserted again.
    d1.prepare("INSERT OR REPLACE INTO game_price_snapshot SELECT * FROM game_price_snapshot"),
  ]);
  for (let offers; (offers = await packedOffers(d1, limit)).length > 0;) await unpack(d1, offers);
  await d1.batch(
    ["ph_series", "ph_page", "ph_scope", "ph_market"].map((table) =>
      d1.prepare(`DROP TABLE ${table}`),
    ),
  );
}

const packed = {
  tables: [...base.tables, ...TABLES],
  create(db, world) {
    base.create(db, world);
    packed.triggers = addPackedTables(db);
  },
  player(db) {
    const d1 = localD1(db);
    const today = base.player(db);
    return {
      async apply(arrival) {
        if (arrival.kind === "correct") {
          const isHot = db.prepare(
            "SELECT 1 FROM game_price_snapshot WHERE store = ? AND product_id = ? AND region = ? AND observed_at = ?",
          );
          for (const row of arrival.rows)
            if (!isHot.get(row.store, row.product_id, row.region, row.observed_at))
              await unpack(d1, [[row.store, row.product_id, row.region]]);
        }
        today.apply(arrival);
      },
      async endDay(before) {
        for (const { store } of db.prepare("SELECT DISTINCT store FROM game_price_snapshot").all())
          while ((await pack(d1, store, before)) > 0);
      },
    };
  },
  async dump(db) {
    const rows = [
      ...(await packedRows(localD1(db), await packedOffers(localD1(db), 1e9))).values(),
    ].flat();
    const keys = new Set(rows.map((row) => `${keyOf(row)} ${row.observed_at}`));
    const hot = base.dump(db).filter((row) => !keys.has(`${keyOf(row)} ${row.observed_at}`));
    return [...rows, ...hot].toSorted(byKey);
  },
  async lows(db, world) {
    const offers = [...byOffer(await packed.dump(db)).keys()].map((key) => JSON.parse(key));
    return new Map(
      [...(await offerRecords(localD1(db), offers))].map(([key, records]) => {
        const { candidates, minimums } = lowsOf(records, eventsOf(world, JSON.parse(key)[0]));
        return [
          key,
          {
            candidates: candidates.map((low) => [low.currency, low.at, low.final]),
            minimums: minimums.map((low) => [low.scope, low.currency, low.at, low.final]),
          },
        ];
      }),
    );
  },
};

export const LAYOUTS = { base, rows, packed };

/** Whole b-tree pages, payload and free pages of the counted tables. */
function measure(db, tables) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const pages = new Map(
    db
      .prepare(
        "SELECT name, SUM(pgsize) AS bytes, SUM(payload) AS payload, SUM(unused) AS unused FROM dbstat GROUP BY name",
      )
      .all()
      .map((row) => [row.name, row]),
  );
  const unknown = tables.filter((name) => !pages.has(name));
  assert.deepEqual(unknown, [], "every counted table exists");
  const free = db.prepare("PRAGMA freelist_count").get().freelist_count * 4096;
  const parts = Object.fromEntries(tables.map((name) => [name, pages.get(name).bytes]));
  const sum = (field) => tables.reduce((total, name) => total + pages.get(name)[field], 0);
  return {
    bytes: sum("bytes") + free,
    payload: sum("payload"),
    unused: sum("unused"),
    free,
    parts,
  };
}

/** The daily job runs half an hour after midnight UTC. */
const JOB_AT = 30 * 60_000;

export async function play(layout, world, file) {
  const db = openDatabase(file);
  LAYOUTS[layout].create(db, world);
  const player = LAYOUTS[layout].player(db);
  let nextDay = START + DAY;
  for (const arrival of world.arrivals) {
    for (; arrival.deliver >= nextDay + JOB_AT; nextDay += DAY) await player.endDay?.(nextDay);
    if (layout === "packed") await player.apply(arrival);
    else {
      db.exec("BEGIN");
      player.apply(arrival);
      db.exec("COMMIT");
    }
  }
  return db;
}

// ----------------------------------------------------------------------------------- R2 archive

const dayPath = (day) => new Date(day * DAY).toISOString().slice(0, 10);

/** The objects src/prices/archive.ts writes for one store and day. */
function archiveObjects(store, day, dayRows, confirmations) {
  const prefix = dayPrefix(store, dayPath(day));
  const objects = [];
  const pages = chunks(dayRows, PAGE_ROWS);
  for (const [n, page] of pages.entries())
    objects.push([
      `${prefix}part-${String(n).padStart(5, "0")}.ndjson`,
      `${page.map((row) => JSON.stringify(row)).join("\n")}\n`,
    ]);
  const marker = JSON.stringify({
    store,
    day: dayPath(day),
    parts: pages.length,
    rows: dayRows.length,
  });
  objects.push(
    [`${prefix}_complete.json`, marker],
    [`history/_complete/${dayPath(day)}/${store}.json`, marker],
  );
  for (const confirmation of confirmations)
    objects.push([
      `${prefix}confirmations/${confirmation.region}/${sha256(JSON.stringify([confirmation.checkKey, confirmation.productIds]))}.json`,
      JSON.stringify(confirmation),
    ]);
  return objects;
}

const objectBytes = (objects) =>
  objects.reduce(
    (total, [key, body]) => total + Buffer.byteLength(key) + Buffer.byteLength(body),
    0,
  );

const kindOf = ([key]) =>
  key.includes("/confirmations/") ? "confirmations" : key.endsWith(".ndjson") ? "parts" : "markers";

/** Bytes of keys and bodies under history/. The last day is still open, so it has confirmations only. */
async function archives(world, history) {
  const days = new Map();
  const slot = (store, at) => {
    const key = JSON.stringify([store, Math.floor(at / DAY)]);
    if (!days.has(key)) days.set(key, { rows: [], confirmations: [] });
    return days.get(key);
  };
  for (const row of history) slot(row.store, row.observed_at).rows.push(row);
  for (const item of world.confirmations) slot(item.store, item.fetchedAt).confirmations.push(item);
  const base = { parts: 0, markers: 0, confirmations: 0, objects: 0 };
  const zipped = { ...base };
  const packed = { days: 0, lists: 0, markers: 0, confirmations: 0, objects: 0 };
  let compared = 0;
  const lastDay = Math.floor((world.end - 1) / DAY);
  for (const store of world.stores) {
    let month = null;
    let lists = [];
    const saveLists = async () => {
      if (month === null) return;
      const key = listsKey(store, month);
      packed.lists += objectBytes([[key, await encodeLists(key, lists)]]);
      packed.objects++;
    };
    for (let day = Math.floor(START / DAY); day <= lastDay; day++) {
      const { rows, confirmations } = days.get(JSON.stringify([store, day])) ?? {
        rows: [],
        confirmations: [],
      };
      const objects = archiveObjects(store, day, rows, confirmations);
      const counted =
        day === lastDay ? objects.filter((object) => kindOf(object) === "confirmations") : objects;
      for (const object of counted) {
        const bytes = objectBytes([object]);
        const small = Buffer.byteLength(object[0]) + deflateRawSync(object[1]).length;
        base[kindOf(object)] += bytes;
        zipped[kindOf(object)] += Math.min(bytes, small);
        base.objects++;
        zipped.objects++;
        if (day === lastDay || kindOf(object) === "markers") {
          packed[kindOf(object)] += bytes;
          packed.objects++;
        }
      }
      if (day === lastDay) continue;
      if (month?.slice(0, 7) !== dayPath(day).slice(0, 7)) {
        await saveLists();
        month = dayPath(day);
        lists = [];
      }
      const key = dayKey(store, dayPath(day));
      const blob = await encodeDay(key, rows, confirmations, lists);
      packed.days += objectBytes([[key, blob]]);
      packed.objects++;
      const back = await decodeDay(key, blob, lists);
      assert.deepEqual(
        archiveObjects(store, day, back.rows, back.confirmations),
        objects,
        `${store} ${dayPath(day)}`,
      );
      compared += objects.length;
    }
    await saveLists();
  }
  const sum = ({ objects, ...parts }) => ({
    bytes: Object.values(parts).reduce((a, b) => a + b, 0),
    ...parts,
    objects,
  });
  return { base: sum(base), zipped: sum(zipped), packed: sum(packed), compared };
}

// ---------------------------------------------------------------------------------------- checks

const sorted = (list) => list.map((item) => JSON.stringify(item)).toSorted();

const eventsOf = (world, store) => world.events.filter((event) => event.store === store);

/** Every row, in order, with its types. Then the lows the base keeps in its two trigger tables. */
function compareHistories(expected, actual, baseLows, lows, corrected) {
  assert.equal(actual.length, expected.length);
  for (let n = 0; n < expected.length; n++) assert.deepEqual(actual[n], expected[n], `row ${n}`);
  const offers = new Set(expected.map(keyOf));
  const none = { candidates: [], minimums: [] };
  const flat = (low = none) => JSON.stringify([sorted(low.candidates), sorted(low.minimums)]);
  let staleAfterCorrection = 0;
  for (const key of offers) {
    if (flat(lows.get(key)) === flat(baseLows.get(key))) continue;
    // The base triggers run on insert only, so a corrected row leaves their tables behind.
    assert.ok(corrected.has(key), `lows of ${key}`);
    staleAfterCorrection++;
  }
  return { rows: expected.length, offers: offers.size, staleAfterCorrection };
}

/** Every value and type of the rolled back table, and of its lows, against the base. */
function compareTables(db, baseDb, corrected) {
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const order = "FROM game_price_snapshot ORDER BY store, product_id, region, observed_at";
  let compared = 0;
  for (const sql of [
    `SELECT * ${order}`,
    `SELECT ${COLUMNS.map((name) => `typeof(${name})`).join(", ")} ${order}`,
  ]) {
    const old = baseDb.prepare(sql).iterate();
    for (const row of db.prepare(sql).iterate()) {
      assert.deepEqual({ ...row }, { ...old.next().value });
      compared++;
    }
    assert.equal(old.next().done, true);
  }
  let lows = 0;
  for (const table of ["price_history_candidate", "price_history_minimum"]) {
    const rows = (from) =>
      from
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .filter((row) => !corrected.has(keyOf(row)))
        .map((row) => JSON.stringify(row))
        .toSorted();
    const own = rows(db);
    assert.deepEqual(own, rows(baseDb), table);
    lows += own.length;
  }
  return { comparedRows: compared / 2, comparedLows: lows };
}

// ------------------------------------------------------------------------------------- commands

function describe(world, history) {
  const reads = new Map();
  for (const row of history) reads.set(row.source_ref, (reads.get(row.source_ref) ?? 0) + 1);
  const kinds = {};
  for (const { kind, late, rows: list } of world.arrivals)
    for (const name of [kind, ...(late ? ["late"] : [])])
      kinds[name] = (kinds[name] ?? 0) + list.length;
  const count = (test) => history.filter(test).length;
  return {
    observations: history.length,
    offers: byOffer(history).size,
    hashes: reads.size,
    perHash: history.length / reads.size,
    arrivals: kinds,
    editions: world.editions.length,
    free: count((row) => row.final_minor === 0),
    noPrice: count((row) => row.status === "no_price"),
    unavailable: count((row) => row.status === "unavailable"),
    saleEnds: count((row) => row.sale_ends_at !== null),
    members: count((row) => row.member_program !== null),
    unsellable: count((row) => row.api_sellable === 0),
    last90Days: count((row) => row.observed_at >= world.end - 90 * DAY),
  };
}

export async function runBytes(options, work, report) {
  mkdirSync(work, { recursive: true });
  const world = buildWorld(options);
  const common = {
    seed: options.seed,
    days: options.days,
    stores: world.stores.join("+"),
    volatile: options.volatile ?? false,
  };
  const files = (name) =>
    join(work, `${name}-${common.seed}-${common.days}-${common.stores}.sqlite`);
  const baseDb = await play("base", world, files("base"));
  const history = base.dump(baseDb);
  const size = measure(baseDb, base.tables);
  const facts = describe(world, history);
  const r2 = await archives(world, history);
  report({ ...common, result: "world", ...facts });
  report({
    ...common,
    result: "bound",
    hashBytes: facts.hashes * 32,
    d1Share: (facts.hashes * 32) / size.bytes,
    last90DaysShare: facts.last90Days / facts.observations,
  });
  const baseLows = base.lows(baseDb);
  const corrected = new Set(
    world.arrivals
      .filter(({ kind }) => kind === "correct")
      .flatMap(({ rows: list }) => list.map(keyOf)),
  );
  const line = (layout, d1, archive) => ({
    ...common,
    result: "bytes",
    layout,
    d1: d1.bytes,
    r2: archive.bytes,
    total: d1.bytes + archive.bytes,
    d1Ratio: d1.bytes / size.bytes,
    r2Ratio: archive.bytes / r2.base.bytes,
    ratio: (d1.bytes + archive.bytes) / (size.bytes + r2.base.bytes),
    d1PerObservation: d1.bytes / history.length,
    d1Detail: d1,
    r2Detail: archive,
  });
  report(line("base", size, r2.base));
  report(line("zipped-archive", size, r2.zipped));
  for (const name of ["rows", "packed"]) {
    const layout = LAYOUTS[name];
    const db = await play(name, world, files(name));
    report(line(name, measure(db, layout.tables), r2.packed));
    const exact = compareHistories(
      history,
      await layout.dump(db),
      baseLows,
      await layout.lows(db, world),
      corrected,
    );
    report({ ...common, result: "exact", layout: name, ...exact, archiveObjects: r2.compared });
    db.exec("VACUUM");
    report({ ...common, result: "vacuumed", layout: name, d1: measure(db, layout.tables).bytes });
    if (name === "packed") {
      const started = performance.now();
      await rollBack(localD1(db), packed.triggers);
      const ms = Math.round(performance.now() - started);
      report({
        ...common,
        result: "rollback",
        layout: name,
        ms,
        ...compareTables(db, baseDb, corrected),
      });
    }
    db.close();
    rmSync(files(name), { force: true });
  }
  baseDb.exec("VACUUM");
  report({ ...common, result: "vacuumed", layout: "base", d1: measure(baseDb, base.tables).bytes });
  baseDb.close();
  rmSync(files("base"), { force: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const take = (name, fallback) => {
    const at = argv.indexOf(`--${name}`);
    return at < 0 ? fallback : argv[at + 1];
  };
  const out = take("out");
  const report = (line) => {
    const text = JSON.stringify(line, (_, value) =>
      typeof value === "number" && !Number.isInteger(value) ? Number(value.toFixed(5)) : value,
    );
    console.log(text);
    if (out) appendFileSync(out, `${text}\n`);
  };
  for (const seed of take("seeds", "1").split(",").map(Number))
    await runBytes(
      {
        seed,
        days: Number(take("days", "365")),
        stores: take("stores")?.split(","),
        volatile: argv.includes("--volatile"),
      },
      resolve(take("work", "/dev/shm/price-history")),
      report,
    );
}
