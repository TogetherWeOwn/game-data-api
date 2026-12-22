import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  addPackedTables,
  base,
  LAYOUTS,
  localD1,
  play,
  rollBack,
} from "./benchmark-price-history.mjs";
import {
  canonicalKey,
  checkRow,
  COLUMNS,
  decodePage,
  decodeSeries,
  encodePage,
  encodeSeries,
  PriceHistoryError,
  seal,
  sourceOf,
  toRecord,
  toRow,
} from "./price-history-codec.mjs";
import {
  archiveAndPack,
  DAY,
  dayKey,
  decodeDay,
  encodeDay,
  historyPage,
  listsKey,
  pack,
  packedOffers,
  packedRows,
  readDay,
  unpack,
} from "./price-history-store.mjs";
import { buildWorld, sha256, START } from "./price-history-world.mjs";

const HOUR = 3_600_000;
const T = START + 5 * DAY;
const hash = (text) => sha256(String(text));

/** A valid row. `state_key` follows the other fields unless it is given. */
function row(fields = {}) {
  const made = {
    store: "gog",
    product_id: "1200000001",
    region: "us",
    observed_at: T,
    status: "priced",
    currency: "USD",
    initial_minor: 1999,
    final_minor: 1999,
    discount_percent: 0,
    sale_ends_at: null,
    source_route: "store_api",
    fetch_step: "direct",
    api_sellable: 1,
    member_program: null,
    member_price_minor: null,
    member_price_ends_at: null,
    ...fields,
  };
  made.state_key ??= canonicalKey(made);
  made.source_ref ??= `raw/${made.store}/${made.region}/gog_us_game_1/${hash(made.observed_at)}.json`;
  return Object.fromEntries(COLUMNS.map((name) => [name, made[name]]));
}
const missing = (status, fields) =>
  row({
    status,
    currency: null,
    initial_minor: null,
    final_minor: null,
    discount_percent: null,
    ...fields,
  });
const sale = (fields) => row({ final_minor: 999, discount_percent: 50, ...fields });
const own = (fields) => {
  const made = { product_id: "1200000001", observed_at: T, ...fields };
  return row({
    ...made,
    source_ref: `raw/gog/us/gog_us_product_${made.product_id}/${hash(made.observed_at)}.json`,
  });
};
const at = (hours) => ({ observed_at: T + hours * HOUR });

/** One offer with every kind of observation, in order. */
const TRICKY = [
  row(at(0)),
  row(at(1)), // the same price again
  own(at(2)), // from the product's own page, between shared reads
  row({ ...at(3), initial_minor: 0, final_minor: 0 }), // free
  missing("no_price", at(4)),
  missing("unavailable", at(5)),
  sale({ ...at(6), sale_ends_at: T + 9 * HOUR }),
  sale({ ...at(7), sale_ends_at: T + 9 * HOUR }),
  sale({ ...at(8), sale_ends_at: T + 9 * HOUR + 1 }), // a moved end, with odd milliseconds
  sale({ ...at(9), sale_ends_at: T - HOUR }), // already over when it was seen
  sale({ ...at(10), sale_ends_at: -1 }),
  sale(at(11)), // no known end
  row({ ...at(12), final_minor: 1996, discount_percent: 1 }), // not what rounding gives
  row({ ...at(13), currency: "EUR", initial_minor: 1899, final_minor: 1899 }),
  row({ ...at(14), currency: "JPY", initial_minor: 298_000_000_000, final_minor: 298_000_000_000 }),
  row({ ...at(15), member_program: "PS_PLUS", member_price_minor: 0, member_price_ends_at: null }),
  row({ ...at(16), member_program: "PS_PLUS", member_price_minor: 5, member_price_ends_at: T + 1 }),
  row({
    ...at(17),
    member_program: "Ünï·club",
    member_price_minor: 10_000_000_000,
    member_price_ends_at: T,
  }),
  row({ ...at(18), source_route: "affiliate_feed", api_sellable: 0 }),
  row({ ...at(19), source_route: "scrape", fetch_step: "home_proxy" }),
  row({ ...at(20), state_key: "written by an older version" }),
  row({ ...at(21), source_ref: "raw/gog/us/legacy.json" }),
  own(at(22)),
  row({ ...at(23), source_ref: own(at(22)).source_ref }), // the same body again
  row({ ...at(24 * 200) }), // after a long gap
  row({ observed_at: T + 24 * 200 * HOUR + 1 }), // one millisecond later
];

const withDatabase = async (use) => {
  const db = new DatabaseSync(":memory:");
  base.create(db, { events: [] });
  const triggers = addPackedTables(db);
  try {
    await use({ db, d1: localD1(db), triggers });
  } finally {
    db.close();
  }
};
const insert = (db, rows) => base.player(db).apply({ kind: "read", rows });
const packAll = async (d1, store = "gog", before = Number.MAX_SAFE_INTEGER) => {
  while ((await pack(d1, store, before)) > 0);
};
const offerOf = ({ store, product_id, region }) => [store, product_id, region];
const stored = async (d1, ...offers) => [...(await packedRows(d1, offers)).values()].flat();
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test("every kind of observation comes back in order, with its values and types", async () => {
  await withDatabase(async ({ db, d1 }) => {
    insert(db, TRICKY);
    await packAll(d1);
    assert.equal(count(db, "game_price_snapshot"), 0);
    assert.deepEqual(await stored(d1, offerOf(TRICKY[0])), TRICKY);
  });
});

test("a free price and a missing price stay different", async () => {
  const rows = [
    row({ ...at(0), initial_minor: 0, final_minor: 0 }),
    missing("no_price", at(1)),
    missing("unavailable", at(2)),
  ];
  await withDatabase(async ({ db, d1 }) => {
    insert(db, rows);
    await packAll(d1);
    const back = await stored(d1, offerOf(rows[0]));
    assert.deepEqual(
      back.map((item) => [item.status, item.final_minor]),
      [
        ["priced", 0],
        ["no_price", null],
        ["unavailable", null],
      ],
    );
  });
});

test("editions, regions and stores with the same prices and times stay apart", async () => {
  const offers = [
    {},
    { product_id: "1200000002" },
    { region: "gb" },
    { store: "steam" },
    { product_id: "a_b" },
    { product_id: "a-b" },
    { product_id: "a.b" },
  ];
  await withDatabase(async ({ db, d1 }) => {
    const rows = offers.map((fields, n) => row({ ...fields, final_minor: n }));
    insert(db, rows);
    await packAll(d1);
    await packAll(d1, "steam");
    for (const item of rows) assert.deepEqual(await stored(d1, offerOf(item)), [item]);
  });
});

test("late, repeated and duplicate arrivals land where the table of today puts them", async () => {
  await withDatabase(async ({ db, d1 }) => {
    const [first, late, last] = [row(at(0)), sale(at(5)), row(at(9))];
    for (const step of [[first, last], [late], [last], [sale({ ...at(9), final_minor: 1 })]]) {
      insert(db, step);
      await packAll(d1);
    }
    assert.deepEqual(await stored(d1, offerOf(first)), [first, late, last]);
  });
});

test("a long history splits into blobs, and a late row goes into the right one", async () => {
  const rows = Array.from({ length: 400 }, (_, n) =>
    row({ ...at(n * 7), final_minor: (n * 977) % 1999 }),
  );
  const [late] = rows.splice(150, 1);
  await withDatabase(async ({ db, d1 }) => {
    for (let n = 0; n < rows.length; n += 40) {
      insert(db, rows.slice(n, n + 40));
      await packAll(d1);
    }
    assert.ok(count(db, "ph_series") > 3);
    insert(db, [late]);
    await packAll(d1);
    assert.deepEqual(await stored(d1, offerOf(late)), rows.toSpliced(150, 0, late));
    assert.equal(count(db, "game_price_snapshot"), 0);
  });
});

test("a history page joins packed rows and rows that are not packed yet", async () => {
  await withDatabase(async ({ db, d1 }) => {
    insert(db, TRICKY);
    const read = `SELECT g.*, NULL AS product_slug FROM game_price_snapshot g WHERE store = ?1 AND product_id = ?2 AND region = ?3
      AND observed_at >= ?4 AND observed_at < ?5 AND api_sellable = 1 AND source_route != 'affiliate_feed'
      ORDER BY observed_at DESC LIMIT ?6`;
    const offer = offerOf(TRICKY[0]);
    const pages = [
      [0, Number.MAX_SAFE_INTEGER, 1_000],
      [T + 3 * HOUR, T + 12 * HOUR, 4],
      [0, T + 7 * HOUR, 3],
    ];
    const all = [];
    for (const page of pages)
      all.push(
        (
          await d1
            .prepare(read)
            .bind(...offer, ...page)
            .all()
        ).results,
      );
    await packAll(d1, "gog", T + 8 * HOUR);
    assert.ok(count(db, "game_price_snapshot") > 0 && count(db, "ph_series") > 0);
    for (const [n, [from, before, limit]] of pages.entries()) {
      const hot = d1.prepare(read).bind(...offer, from, before, limit);
      assert.deepEqual(await historyPage(d1, hot, offer, { from, before, limit }), all[n]);
    }
  });
});

test("a seeded world matches the table of today, and one changed value is noticed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "price-history-"));
  try {
    const world = buildWorld({ seed: 7, days: 45, stores: ["psn", "gmg"] });
    const kinds = new Set(
      world.arrivals.flatMap(({ kind, late }) => (late ? [kind, "late"] : [kind])),
    );
    assert.deepEqual([...kinds].toSorted(), ["again", "correct", "feed", "late", "read", "repeat"]);
    const [old, packed] = [
      await play("base", world, join(folder, "base.sqlite")),
      await play("packed", world, join(folder, "packed.sqlite")),
    ];
    const rows = base.dump(old);
    assert.ok(rows.length > 2_000);
    assert.deepEqual(await LAYOUTS.packed.dump(packed), rows);
    rows[1_000] = { ...rows[1_000], observed_at: rows[1_000].observed_at + 1 };
    assert.notDeepEqual(await LAYOUTS.packed.dump(packed), rows);
    old.close();
    packed.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a correction to a packed row is the only thing that changes", async () => {
  await withDatabase(async ({ db, d1 }) => {
    insert(db, TRICKY);
    await packAll(d1);
    const fixed = { ...TRICKY[6], final_minor: 998 };
    fixed.state_key = canonicalKey(fixed);
    await unpack(d1, [offerOf(fixed)]);
    base.player(db).apply({ kind: "correct", rows: [fixed] });
    await packAll(d1);
    assert.deepEqual(await stored(d1, offerOf(fixed)), TRICKY.with(6, fixed));
  });
});

/** Runs `between` after the first batch of the next call, like another writer would. */
const interrupted = (d1, between) => {
  let batches = 0;
  return {
    prepare: d1.prepare,
    async batch(statements) {
      if (++batches === 2) await between();
      return d1.batch(statements);
    },
  };
};

test("a pack fails whole when another writer changed or moved its rows", async () => {
  const fixed = { ...TRICKY[6], final_minor: 998 };
  fixed.state_key = canonicalKey(fixed);
  await withDatabase(async ({ db, d1 }) => {
    insert(db, TRICKY);
    const correct = () => base.player(db).apply({ kind: "correct", rows: [fixed] });
    await assert.rejects(pack(interrupted(d1, correct), "gog", T * 2), /malformed JSON/);
    assert.equal(count(db, "ph_series"), 0);
    assert.deepEqual(base.dump(db), TRICKY.with(6, fixed));
    await assert.rejects(
      pack(
        interrupted(d1, () => packAll(d1)),
        "gog",
        T * 2,
      ),
      /malformed JSON/,
    );
    assert.deepEqual(await stored(d1, offerOf(fixed)), TRICKY.with(6, fixed));
  });
});

test("rollback gives back the same table and lows, also when it stops halfway", async () => {
  const world = buildWorld({ seed: 3, days: 30, stores: ["gmg"] });
  const folder = mkdtempSync(join(tmpdir(), "price-history-"));
  try {
    const plain = { ...world, arrivals: world.arrivals.filter(({ kind }) => kind !== "correct") };
    const old = await play("base", plain, join(folder, "base.sqlite"));
    const db = await play("packed", plain, join(folder, "packed.sqlite"));
    const d1 = localD1(db);
    const { triggers } = LAYOUTS.packed;
    let batches = 0;
    const failing = {
      prepare: d1.prepare,
      batch: (statements) =>
        ++batches === 7 ? Promise.reject(new Error("stopped")) : d1.batch(statements),
    };
    await assert.rejects(rollBack(failing, triggers), /stopped/);
    assert.ok(count(db, "ph_series") > 0 && count(db, "game_price_snapshot") > 100);
    assert.deepEqual(await LAYOUTS.packed.dump(db), base.dump(old));
    await rollBack(d1, triggers);
    assert.deepEqual(base.dump(db), base.dump(old));
    for (const table of ["price_history_candidate", "price_history_minimum"]) {
      const all = (from) => from.prepare(`SELECT * FROM ${table}`).all();
      assert.deepEqual(all(db), all(old));
    }
    const schema = "SELECT name, sql FROM sqlite_master ORDER BY name";
    assert.deepEqual(db.prepare(schema).all(), old.prepare(schema).all());
    old.close();
    db.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------ bad input

const SERIES = { store: "gog", product_id: "1200000001", region: "us", page: 0 };
const encoded = (rows) =>
  encodeSeries(
    SERIES,
    rows.map((item, n) => {
      const { scope, hash: body } = sourceOf(item);
      return toRecord(item, scope.inline ? { ref: -1 - n, hash: body } : { ref: 1 + n, offset: 0 });
    }),
  );
const refuses = (run) => assert.throws(run, PriceHistoryError);

test("a damaged, cut, swapped or longer blob is refused", () => {
  const { refs, data } = encoded(TRICKY);
  assert.equal(decodeSeries(SERIES, refs, data).length, TRICKY.length);
  for (let n = 0; n < data.length; n++) {
    refuses(() => decodeSeries(SERIES, refs, data.subarray(0, n)));
    refuses(() => decodeSeries(SERIES, refs, data.with(n, data[n] ^ 1)));
  }
  refuses(() => decodeSeries(SERIES, refs, Uint8Array.from([...data, 0])));
  refuses(() => decodeSeries({ ...SERIES, region: "gb" }, refs, data));
  refuses(() => decodeSeries({ ...SERIES, page: 1 }, refs, data));
  refuses(() => decodeSeries(SERIES, refs.slice(1), data));
  const page = encodePage(4, [hash(1), hash(2)]);
  assert.equal(decodePage(4, page).at(1), hash(2));
  assert.equal(decodePage(4, page).at(2), undefined);
  refuses(() => decodePage(5, page));
  refuses(() => decodePage(4, page.subarray(0, 40)));
  refuses(() => encodePage(4, ["not a hash"]));
});

test("content with a right checksum and wrong meaning is refused", () => {
  const key = `series ${JSON.stringify(["gog", "1200000001", "us", 0])}`;
  const made = (...bytes) => decodeSeries(SERIES, [1], seal(key, Uint8Array.from(bytes)));
  refuses(() => made(2, 0)); // version
  refuses(() => made(1, 5)); // count
  refuses(() => made(1, 1, 3, 1, 0, 0)); // status
  refuses(() => made(1, 1, 1, 1, 9, 0)); // place outside refs
  refuses(() => made(1, 2, 1, 1, 0, 0, 5, 0, 0)); // two observations at one time
  refuses(() => made(1, 1, 1, 255, 255, 255, 255, 255, 255, 255, 255, 1)); // number too large
  refuses(() => made(1, 0, 0)); // extra bytes
  const back = toRecord(TRICKY[0], { ref: 1, offset: 0 });
  const { scope } = sourceOf(TRICKY[0]);
  refuses(() => toRow(SERIES, back, () => ({ scope: undefined, hash: undefined })));
  refuses(() => toRow(SERIES, back, () => ({ scope, hash: undefined })));
  refuses(() => toRow(SERIES, back, () => ({ scope: { ...scope, sellable: 0 }, hash: hash(1) })));
});

test("a row the table of today refuses is refused before it is packed", async () => {
  const bad = [
    { status: "sold" },
    { currency: null },
    { final_minor: 2_000 },
    { final_minor: -1 },
    { discount_percent: 101 },
    { source_route: "ftp" },
    { fetch_step: "vpn" },
    { api_sellable: 2 },
    { observed_at: null },
    { product_id: null },
    { status: "no_price" },
    { member_price_minor: 5 },
    { member_program: "PS_PLUS" },
    { final_minor: 1.5 },
    { member_program: "x".repeat(33), member_price_minor: 5 },
    { member_program: "", member_price_minor: 5 },
  ];
  await withDatabase(async ({ db }) => {
    const add = db.prepare(
      `INSERT INTO game_price_snapshot VALUES (${COLUMNS.map(() => "?").join(", ")})`,
    );
    for (const fields of bad) {
      const item = { ...row(), ...fields };
      refuses(() => checkRow(item));
      const columns = db.prepare("SELECT name FROM pragma_table_info('game_price_snapshot')").all();
      assert.throws(
        () => add.run(...columns.map(({ name }) => item[name])),
        /constraint|cannot store/i,
        JSON.stringify(fields),
      );
    }
  });
});

// -------------------------------------------------------------------------------------- archive

const bucket = () => {
  const objects = new Map();
  return {
    objects,
    async get(key) {
      if (!objects.has(key)) return null;
      const body = new Response(objects.get(key));
      return { arrayBuffer: () => body.arrayBuffer(), json: () => body.json() };
    },
    head: async (key) => (objects.has(key) ? {} : null),
    put: async (key, body) => void objects.set(key, body),
    delete: async (keys) => keys.forEach((key) => objects.delete(key)),
    list: async ({ prefix }) => ({
      objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    }),
  };
};

test("the daily job can stop and run again without losing a row or a confirmation", async () => {
  await withDatabase(async ({ db, d1 }) => {
    const day = new Date(T).toISOString().slice(0, 10);
    const rows = TRICKY.filter((item) => item.observed_at < T - (T % DAY) + DAY);
    insert(db, TRICKY);
    const DATA = bucket();
    const confirm = (checkKey) => {
      const productIds = ["1", "2"];
      const item = {
        store: "gog",
        region: "us",
        checkKey,
        fetchedAt: T,
        productIds,
        sourceRoute: "store_api",
        fetchStep: "direct",
        apiSellable: true,
        sourceRef: `raw/gog/us/${checkKey}/${hash(checkKey)}.json`,
        notModifiedReads: 3,
      };
      const key = `history/gog/${day.replaceAll("-", "/")}/confirmations/us/${sha256(JSON.stringify([checkKey, productIds]))}.json`;
      return [key, JSON.stringify(item)];
    };
    const [first, second, later] = [confirm("page1"), confirm("page2"), confirm("page3")];
    DATA.objects.set(...first).set(...second);
    const stopped = { prepare: d1.prepare, batch: () => Promise.reject(new Error("stopped")) };
    await assert.rejects(
      archiveAndPack({ DB: stopped, DATA }, "gog", day, async () => {}),
      /stopped/,
    );
    assert.equal(count(db, "game_price_snapshot"), TRICKY.length);
    DATA.objects.set(...later);
    await packAll(d1, "gog", T + 2 * HOUR);
    await archiveAndPack({ DB: d1, DATA }, "gog", day, async () =>
      assert.fail("the day is counted once"),
    );
    const archived = await readDay(DATA, "gog", day);
    assert.deepEqual(archived.rows, rows);
    assert.deepEqual(
      archived.confirmations.map((item) => JSON.stringify(item)),
      [first[1], second[1]],
    );
    assert.deepEqual(
      [...DATA.objects.keys()].filter((key) => key.includes("/confirmations/")),
      [later[0]],
    );
    assert.deepEqual(base.dump(db), TRICKY.slice(rows.length));
    assert.deepEqual(await stored(d1, offerOf(TRICKY[0])), rows);
  });
});

test("a damaged or misplaced day object is refused", async () => {
  const key = dayKey("gog", "2026-12-08");
  const lists = [];
  const blob = await encodeDay(key, TRICKY, [], lists);
  assert.deepEqual((await decodeDay(key, blob, lists)).rows, TRICKY);
  for (const [name, bytes] of [
    [key, blob.subarray(0, blob.length - 1)],
    [key, blob.with(40, blob[40] ^ 1)],
    [dayKey("gog", "2026-12-09"), blob],
    [listsKey("gog", "2026-12-08"), blob],
  ])
    await assert.rejects(decodeDay(name, bytes, lists), PriceHistoryError);
});

test("no offer is left behind when the last pack ends", async () => {
  await withDatabase(async ({ db, d1 }) => {
    const rows = Array.from({ length: 1_203 }, (_, n) =>
      row({ product_id: String(1_200_000_000 + n) }),
    );
    insert(db, rows);
    assert.equal(await pack(d1, "gog", T), 0);
    await packAll(d1, "gog", T + 1);
    assert.equal(count(db, "game_price_snapshot"), 0);
    assert.equal((await packedOffers(d1, 5_000)).length, rows.length);
    assert.equal((await stored(d1, ...rows.map(offerOf))).length, rows.length);
  });
});
