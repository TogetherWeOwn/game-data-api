// Prototype storage for #384, on a D1 binding and an R2 bucket. Nothing in src/ uses it.
//
// New observations still go to game_price_snapshot, in the same statement as today. Once a UTC day is
// archived, pack() moves its rows into the ph_ tables and deletes them. Reads join both places.
// The two lows tables are not kept. A read works the lows out from the observations.
import {
  bytesToHex,
  canonicalKey,
  COLUMNS,
  decodePage,
  decodeSeries,
  encodePage,
  encodeSeries,
  hexToBytes,
  lowsOf,
  open,
  scopeKey,
  seal,
  sourceOf,
  toRecord,
  toRow,
} from "./price-history-codec.mjs";

export const DAY = 86_400_000;
/** Observations in one pack. D1 takes at most 2 MB in one bound value. */
const PACK_ROWS = 500;
/** SHA-256 hashes in a shared page, and the size at which an offer starts another blob. */
const PAGE_HASHES = 50;
const SERIES_BYTES = 900;

export const TABLES = [
  "ph_market",
  "sqlite_autoindex_ph_market_1",
  "ph_scope",
  "ph_scope_market",
  "ph_page",
  "ph_series",
];
export const SCHEMA = `
CREATE TABLE ph_market (id INTEGER PRIMARY KEY, store TEXT NOT NULL, region TEXT NOT NULL, UNIQUE (store, region)) STRICT;
CREATE TABLE ph_scope (
  id INTEGER PRIMARY KEY, market INTEGER NOT NULL, check_key TEXT, ref TEXT, route INTEGER NOT NULL,
  step INTEGER NOT NULL, sellable INTEGER NOT NULL, inline INTEGER NOT NULL, page INTEGER
) STRICT;
CREATE INDEX ph_scope_market ON ph_scope (market);
CREATE TABLE ph_page (id INTEGER PRIMARY KEY, scope INTEGER NOT NULL, data BLOB NOT NULL) STRICT;
CREATE TABLE ph_series (
  market INTEGER NOT NULL, product_id TEXT NOT NULL, page INTEGER NOT NULL, last_at INTEGER NOT NULL,
  refs TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (market, product_id, page)
) STRICT, WITHOUT ROWID;`;

const offerKey = (row) => JSON.stringify([row.store, row.product_id, row.region]);
const list = (value) => JSON.stringify(value);

// ----------------------------------------------------------------------------------------- pack

const DUE = `SELECT * FROM game_price_snapshot WHERE store = ?1 AND observed_at < ?2
  ORDER BY product_id, region, observed_at LIMIT ?3`;
const SCOPE =
  "c.id, c.market, c.check_key, c.ref AS whole, c.route, c.step, c.sellable, c.inline, c.page";
const scopeOf = ({ check_key, whole, route, step, sellable, inline }) => ({
  check_key,
  ref: whole,
  route,
  step,
  sellable,
  inline,
});

const CLAIM =
  "SELECT CASE WHEN changes() = ?1 THEN 1 ELSE json('another writer moved these rows') END";

/**
 * Moves up to PACK_ROWS observations made before `before`, and resolves to how many it moved. The
 * second batch is one transaction. It fails whole if a row it packed was changed or moved meanwhile.
 */
export async function pack(db, store, before) {
  const due = [store, before, PACK_ROWS];
  const [rows, series, markets, scopes, filling, [newest]] = (
    await db.batch([
      db.prepare(DUE).bind(...due),
      db
        .prepare(
          `WITH due AS (SELECT product_id, region, MIN(observed_at) AS first FROM (${DUE}) GROUP BY product_id, region)
           SELECT s.product_id, m.region, s.page, s.refs, hex(s.data) AS data
           FROM due CROSS JOIN ph_market m ON m.store = ?1 AND m.region = due.region
           CROSS JOIN ph_series s ON s.market = m.id AND s.product_id = due.product_id
           WHERE s.last_at >= due.first OR s.page = (
             SELECT MAX(page) FROM ph_series t WHERE t.market = m.id AND t.product_id = due.product_id)
           ORDER BY s.page`,
        )
        .bind(...due),
      db.prepare("SELECT id, region FROM ph_market WHERE store = ?1").bind(store),
      db
        .prepare(
          `SELECT ${SCOPE} FROM ph_market m CROSS JOIN ph_scope c ON c.market = m.id WHERE m.store = ?1`,
        )
        .bind(store),
      db
        .prepare(
          `WITH read AS (SELECT DISTINCT region, substr(source_ref, 1, length(source_ref) - 70) AS path FROM (${DUE}))
           SELECT p.id, p.scope, hex(p.data) AS data
           FROM read CROSS JOIN ph_market m ON m.store = ?1 AND m.region = read.region
           CROSS JOIN ph_scope c ON c.market = m.id AND 'raw/' || ?1 || '/' || m.region || '/' || c.check_key = read.path
           CROSS JOIN ph_page p ON p.id = c.page`,
        )
        .bind(...due),
      db.prepare(
        `SELECT COALESCE((SELECT MAX(id) FROM ph_market), 0) AS market,
           COALESCE((SELECT MAX(id) FROM ph_scope), 0) AS scope, COALESCE((SELECT MAX(id) FROM ph_page), 0) AS page`,
      ),
    ])
  ).map(({ results }) => results);
  if (rows.length === 0) return 0;

  const added = { markets: [], scopes: [], pages: new Set() };
  const marketIds = new Map(markets.map(({ id, region }) => [region, id]));
  const scopeIds = new Map();
  const pageOf = new Map(filling.map((page) => [page.scope, { id: page.id, hex: page.data }]));
  for (const row of scopes) scopeIds.set(`${row.market} ${scopeKey(scopeOf(row))}`, row.id);
  const touched = new Map();

  const marketOf = (region) => {
    if (!marketIds.has(region)) {
      marketIds.set(region, ++newest.market);
      added.markets.push([newest.market, store, region]);
    }
    return marketIds.get(region);
  };
  const placeOf = (row) => {
    const { scope, hash } = sourceOf(row);
    const market = marketOf(row.region);
    const key = `${market} ${scopeKey(scope)}`;
    if (!scopeIds.has(key)) {
      scopeIds.set(key, ++newest.scope);
      const { check_key, ref, route, step, sellable, inline } = scope;
      added.scopes.push([newest.scope, market, check_key, ref, route, step, sellable, inline]);
    }
    const id = scopeIds.get(key);
    if (scope.inline) return { ref: -id, hash };
    let page = pageOf.get(id);
    if (page !== undefined && page.hashes === undefined) {
      const hashes = decodePage(page.id, hexToBytes(page.hex));
      page.hashes = Array.from({ length: hashes.length }, (_, n) => hashes.at(n));
    }
    let offset = page === undefined ? -1 : page.hashes.lastIndexOf(hash);
    if (offset < 0) {
      if (page === undefined || page.hashes.length >= PAGE_HASHES) {
        pageOf.set(id, (page = { id: ++newest.page, hashes: [] }));
        added.pages.add(page.id);
      }
      offset = page.hashes.push(hash) - 1;
      touched.set(page.id, { scope: id, hashes: page.hashes });
    }
    return { ref: page.id, offset };
  };

  const offers = new Map();
  for (const row of rows) {
    const key = offerKey(row);
    if (!offers.has(key)) offers.set(key, { rows: [], pages: [] });
    offers.get(key).rows.push(row);
  }
  for (const page of series) {
    const { refs, data } = page;
    const records = decodeSeries({ store, ...page }, JSON.parse(refs), hexToBytes(data));
    offers
      .get(offerKey({ store, ...page }))
      .pages.push({ page: page.page, records, changed: false });
  }
  const blobs = [];
  for (const offer of offers.values()) {
    const [{ product_id, region }] = offer.rows;
    const { pages } = offer;
    if (pages.length === 0) pages.push({ page: 0, records: [], changed: false });
    for (const row of offer.rows) {
      let n = pages.length - 1;
      while (n > 0 && row.observed_at < pages[n].records[0].at) n--;
      const { records } = pages[n];
      let at = records.length;
      while (at > 0 && records[at - 1].at > row.observed_at) at--;
      // The first observation of a time stands, as with ON CONFLICT DO NOTHING today.
      if (at > 0 && records[at - 1].at === row.observed_at) continue;
      records.splice(at, 0, toRecord(row, placeOf(row)));
      pages[n].changed = true;
    }
    for (let n = 0; n < pages.length; n++) {
      const { page, records, changed } = pages[n];
      if (!changed) continue;
      const encode = () => encodeSeries({ store, product_id, region, page }, records);
      let blob = encode();
      if (n === pages.length - 1 && blob.data.length > SERIES_BYTES && records.length > 1) {
        const keep = Math.max(1, Math.floor((records.length * SERIES_BYTES) / blob.data.length));
        pages.push({ page: page + 1, records: records.splice(keep), changed: true });
        blob = encode();
      }
      blobs.push([
        marketIds.get(region),
        product_id,
        page,
        records.at(-1).at,
        list(blob.refs),
        bytesToHex(blob.data),
      ]);
    }
  }

  const column = (n) => `value ->> ${n}`;
  const columns = (count) => Array.from({ length: count }, (_, n) => column(n)).join(", ");
  const pagesTo = (fresh) =>
    [...touched]
      .filter(([id]) => added.pages.has(id) === fresh)
      .map(([id, { scope, hashes }]) => [id, scope, bytesToHex(encodePage(id, hashes))]);
  const writes = [
    db
      .prepare(
        `DELETE FROM game_price_snapshot WHERE store = ?1 AND (product_id, region, observed_at, state_key, source_ref) IN (
           SELECT ${columns(5)} FROM json_each(?2))`,
      )
      .bind(
        store,
        list(
          rows.map((row) => [
            row.product_id,
            row.region,
            row.observed_at,
            row.state_key,
            row.source_ref,
          ]),
        ),
      ),
    db.prepare(CLAIM).bind(rows.length),
  ];
  const write = (sql, values) => {
    if (values.length > 0) writes.push(db.prepare(sql).bind(list(values)));
  };
  write(`INSERT INTO ph_market SELECT ${columns(3)} FROM json_each(?1)`, added.markets);
  write(`INSERT INTO ph_scope SELECT ${columns(8)}, NULL FROM json_each(?1)`, added.scopes);
  write(
    `INSERT INTO ph_page SELECT ${columns(2)}, unhex(${column(2)}) FROM json_each(?1)`,
    pagesTo(true),
  );
  write(
    "UPDATE ph_page SET data = unhex(j.value ->> 2) FROM json_each(?1) j WHERE ph_page.id = j.value ->> 0",
    pagesTo(false),
  );
  write(
    "UPDATE ph_scope SET page = j.value ->> 0 FROM json_each(?1) j WHERE ph_scope.id = j.value ->> 1",
    [...touched]
      .filter(([id]) => added.pages.has(id))
      .map(([id, { scope }]) => [id, scope])
      .toSorted((a, b) => a[0] - b[0]),
  );
  write(
    `INSERT INTO ph_series SELECT ${columns(5)}, unhex(${column(5)}) FROM json_each(?1) WHERE TRUE
     ON CONFLICT DO UPDATE SET last_at = excluded.last_at, refs = excluded.refs, data = excluded.data`,
    blobs,
  );
  await db.batch(writes);
  return rows.length;
}

// ---------------------------------------------------------------------------------------- reads

const OFFERS = `FROM json_each(?1) o CROSS JOIN ph_market m ON m.store = o.value ->> 0 AND m.region = o.value ->> 2
  CROSS JOIN ph_series s ON s.market = m.id AND s.product_id = o.value ->> 1 WHERE s.last_at >= ?2`;
const SERIES = `SELECT m.store, s.product_id, m.region, s.page, s.refs, hex(s.data) AS data ${OFFERS}`;
const SOURCES = `SELECT r.value AS place, hex(p.data) AS data, ${SCOPE}
  FROM (SELECT DISTINCT r.value FROM (SELECT s.refs ${OFFERS}) s CROSS JOIN json_each(s.refs) r) r
  LEFT JOIN ph_page p ON p.id = r.value CROSS JOIN ph_scope c ON c.id = COALESCE(p.scope, -r.value)`;
const HOT = `SELECT g.* FROM json_each(?1) o CROSS JOIN game_price_snapshot g
  ON g.store = o.value ->> 0 AND g.product_id = o.value ->> 1 AND g.region = o.value ->> 2`;

const decode = ({ results }) => {
  const offers = new Map();
  for (const series of results.toSorted((a, b) => a.page - b.page)) {
    const key = offerKey(series);
    const records = decodeSeries(series, JSON.parse(series.refs), hexToBytes(series.data));
    offers.set(key, offers.has(key) ? offers.get(key).concat(records) : records);
  }
  return offers;
};
const sourcesOf = ({ results }) => {
  const sources = new Map();
  for (const row of results)
    sources.set(row.place, {
      scope: scopeOf(row),
      hashes:
        row.data === null || row.place < 0 ? null : decodePage(row.place, hexToBytes(row.data)),
    });
  return ({ ref, offset, hash }) => {
    const source = sources.get(ref);
    return { scope: source?.scope, hash: ref < 0 ? hash : source?.hashes?.at(offset) };
  };
};

/** A row that is not packed yet, in the form decodeSeries gives. */
const record = (row) => ({
  at: row.observed_at,
  status: row.status,
  currency: row.currency,
  initial: row.initial_minor,
  final: row.final_minor,
  ends: row.sale_ends_at,
  unsellable: row.api_sellable === 0,
  feed: row.source_route === "affiliate_feed",
});
/** The records of each offer in time order. Where a time is in both places, the packed one stands. */
function together(packed, { results }) {
  const offers = decode(packed);
  const hot = Map.groupBy(results, offerKey);
  for (const [key, rows] of hot) {
    const records = offers.get(key) ?? [];
    const times = new Set(records.map(({ at }) => at));
    offers.set(
      key,
      [...records, ...rows.filter((row) => !times.has(row.observed_at)).map(record)].toSorted(
        (a, b) => a.at - b.at,
      ),
    );
  }
  return offers;
}

/** Full rows of one offer, newest first, for the history page. `hot` is the statement of today. */
export async function historyPage(db, hot, offer, { from, before, limit }) {
  const [store, product_id, region] = offer;
  const [rows, series, sources, slugs] = await db.batch([
    hot,
    db.prepare(SERIES).bind(list([offer]), from),
    db.prepare(SOURCES).bind(list([offer]), from),
    db
      .prepare("SELECT slug FROM store_product_slug WHERE store = ?1 AND product_id = ?2")
      .bind(store, product_id),
  ]);
  const product_slug = slugs.results[0]?.slug ?? null;
  const source = sourcesOf(sources);
  const records = decode(series).get(offerKey({ store, product_id, region })) ?? [];
  const page = [];
  for (let n = records.length - 1; n >= 0 && page.length < limit; n--) {
    const item = records[n];
    if (item.at < from || item.at >= before || item.unsellable || item.feed) continue;
    page.push({ ...toRow({ store, product_id, region }, item, source), product_slug });
  }
  if (rows.results.length === 0) return page;
  const times = new Set(page.map((row) => row.observed_at));
  return [...rows.results.filter((row) => !times.has(row.observed_at)), ...page]
    .toSorted((a, b) => b.observed_at - a.observed_at)
    .slice(0, limit);
}

/** The records of each offer, packed or not. */
export const offerRecords = async (db, offers) =>
  together(...(await db.batch(windowStatements(db, offers))));

export const windowStatements = (db, offers) => [
  db.prepare(SERIES).bind(list(offers), 0),
  db.prepare(HOT).bind(list(offers)),
];

/** What the price windows of src/prices/read.ts take: the points since the 50th before `start`. */
export function windowPoints([series, hot], start, { lookback = 50, limit = 2_050 } = {}) {
  const offers = [];
  for (const [key, records] of together(series, hot)) {
    const [, product_id, region] = JSON.parse(key);
    let since = records.length;
    while (since > 0 && records[since - 1].at > start) since--;
    since = Math.max(0, since - lookback);
    offers.push({
      product_id,
      region,
      unsellable: records.some((item) => item.unsellable && item.status === "priced") ? 1 : 0,
      unsellableAt: (at) => (records.some((item) => item.at === at && item.unsellable) ? 1 : 0),
      points: records
        .slice(since, since + limit)
        .map((item) => [
          item.at,
          item.unsellable ? "unsellable" : item.status,
          item.currency,
          item.final,
        ]),
    });
  }
  return offers;
}

const MARKS = `SELECT o.value ->> 0 AS store, o.value ->> 1 AS product_id, u.slug, e.id AS event_id, e.starts_at, e.ends_at
  FROM json_each(?1) o LEFT JOIN store_product_slug u ON u.store = o.value ->> 0 AND u.product_id = o.value ->> 1
  LEFT JOIN price_sale_event e ON e.id = COALESCE(?3, (
    SELECT id FROM price_sale_event WHERE store = o.value ->> 0 AND starts_at <= ?2 AND cancelled_at IS NULL
      AND (region IS NULL OR region = o.value ->> 2) ORDER BY starts_at DESC, id DESC LIMIT 1
  )) AND e.store = o.value ->> 0 AND e.starts_at <= ?2 AND e.cancelled_at IS NULL AND (e.region IS NULL OR e.region = o.value ->> 2)`;

/** The rows LOWS_SQL of src/prices/historical.ts gives, from the observations. */
export async function lowRows(db, pairs, region, start, now, event) {
  const offers = pairs.map(([store, productId]) => [store, productId, region]);
  const [series, hot, marks] = await db.batch([
    ...windowStatements(db, offers),
    db.prepare(MARKS).bind(list(offers), now, event),
  ]);
  const histories = together(series, hot);
  return marks.results.flatMap((mark) => {
    const { store, product_id } = mark;
    const records = histories.get(offerKey({ store, product_id, region })) ?? [];
    const { event_id: id, starts_at, ends_at } = mark;
    const { candidates, minimums } = lowsOf(
      records,
      id === null ? [] : [{ id, starts_at, ends_at }],
    );
    const carried = (time, currency, discounted) => {
      const item = time === null ? undefined : records.findLast(({ at }) => at <= time);
      return item !== undefined &&
        item.status === "priced" &&
        item.currency === currency &&
        !item.unsellable &&
        !item.feed &&
        (item.ends === null || item.ends > time) &&
        (!discounted || item.final < item.initial)
        ? item
        : null;
    };
    const lowest = (scope, currency) =>
      minimums.find((low) => low.scope === scope && low.currency === currency) ?? null;
    return [...new Set(minimums.map((low) => low.currency))].toSorted().map((currency) => {
      const all = lowest("all-time", currency);
      const recent = candidates.findLast((low) => low.currency === currency && low.at >= start);
      const carry = carried(start, currency, false);
      const sale = id === null ? null : lowest(id, currency);
      const saleCarry = carried(starts_at, currency, true);
      return {
        store,
        product_id,
        currency,
        slug: mark.slug,
        all_minor: all.final,
        all_at: all.at,
        recent: recent === undefined ? null : list({ finalMinor: recent.final, at: recent.at }),
        carry_minor: carry?.final ?? null,
        carry_at: carry?.at ?? null,
        event_id: id,
        event_start: starts_at,
        event_end: ends_at,
        event_minor: sale?.final ?? null,
        event_at: sale?.at ?? null,
        event_carry_minor: saleCarry?.final ?? null,
        event_carry_at: saleCarry?.at ?? null,
      };
    });
  });
}

// -------------------------------------------------------------------------------------- rollback

const packedStatements = (db, offers) => [
  db.prepare(SERIES).bind(list(offers), 0),
  db.prepare(SOURCES).bind(list(offers), 0),
];
const rowsOf = ([series, sources]) => {
  const source = sourcesOf(sources);
  return new Map(
    [...decode(series)].map(([key, records]) => {
      const [store, product_id, region] = JSON.parse(key);
      return [key, records.map((item) => toRow({ store, product_id, region }, item, source))];
    }),
  );
};

/** The packed rows of each offer, as game_price_snapshot held them. */
export const packedRows = async (db, offers) =>
  rowsOf(await db.batch(packedStatements(db, offers)));

/** Puts the packed rows of these offers back in game_price_snapshot, in one transaction. */
export async function unpack(db, offers) {
  const read = await db.batch(packedStatements(db, offers));
  const [series] = read;
  if (series.results.length === 0) return 0;
  const rows = [...rowsOf(read).values()].flat();
  await db.batch([
    db
      .prepare(
        `DELETE FROM ph_series WHERE (market, product_id, page) IN (
           SELECT m.id, j.value ->> 2, j.value ->> 3 FROM json_each(?1) j
           CROSS JOIN ph_market m ON m.store = j.value ->> 0 AND m.region = j.value ->> 1)`,
      )
      .bind(list(series.results.map((s) => [s.store, s.region, s.product_id, s.page]))),
    db.prepare(CLAIM).bind(series.results.length),
    db
      .prepare(
        `INSERT INTO game_price_snapshot (${COLUMNS.join(", ")})
         SELECT ${COLUMNS.map((_, n) => `value ->> ${n}`).join(", ")} FROM json_each(?1) WHERE TRUE
         ON CONFLICT DO UPDATE SET ${COLUMNS.slice(4)
           .map((name) => `${name} = excluded.${name}`)
           .join(", ")}`,
      )
      .bind(list(rows.map((row) => COLUMNS.map((name) => row[name])))),
  ]);
  return rows.length;
}

/** The next offers that still have packed rows. */
export const packedOffers = async (db, limit) =>
  (
    await db
      .prepare(
        `SELECT DISTINCT m.store, s.product_id, m.region FROM ph_series s CROSS JOIN ph_market m ON m.id = s.market LIMIT ?1`,
      )
      .bind(limit)
      .all()
  ).results.map(({ store, product_id, region }) => [store, product_id, region]);

// --------------------------------------------------------------------------------------- archive

const through = async (bytes, stream) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
const squeeze = async (value) =>
  through(new TextEncoder().encode(JSON.stringify(value)), new CompressionStream("deflate-raw"));
const expand = async (bytes) =>
  JSON.parse(
    new TextDecoder().decode(await through(bytes, new DecompressionStream("deflate-raw"))),
  );

export const encodeLists = async (key, lists) => seal(key, await squeeze(lists));
export const decodeLists = async (key, blob) => expand(open(key, blob));

const index = () => {
  const values = [];
  const at = new Map();
  return {
    values,
    of(value) {
      if (!at.has(value)) at.set(value, values.push(value) - 1);
      return at.get(value);
    },
  };
};
const WORDS = [
  "product_id",
  "region",
  "status",
  "currency",
  "source_route",
  "fetch_step",
  "member_program",
];
const NUMBERS = [
  "initial_minor",
  "final_minor",
  "discount_percent",
  "sale_ends_at",
  "api_sellable",
  "member_price_minor",
  "member_price_ends_at",
];
const CONFIRMED_WORDS = ["region", "checkKey", "sourceRoute", "fetchStep"];
const HASH = 32;
const HASHED = /^(.*\/)([0-9a-f]{64})\.json$/s;

/**
 * The rows and confirmations of one store and day in one object: deflated columns, then the hashes.
 * `lists` holds the product lists of the month. It is stored once a month, next to the days.
 */
export async function encodeDay(key, rows, confirmations, lists) {
  const text = index();
  const hashes = index();
  const reads = index();
  const known = new Map(lists.map((ids, n) => [JSON.stringify(ids), n]));
  const read = (ref, at) => {
    const [, path, hash] = HASHED.exec(ref) ?? [];
    const place = hash === undefined ? [text.of(ref), -1] : [text.of(path), hashes.of(hash)];
    return reads.of(JSON.stringify([...place, at]));
  };
  const listed = confirmations.map(({ productIds }) => {
    const ids = JSON.stringify(productIds);
    if (!known.has(ids)) known.set(ids, lists.push(productIds) - 1);
    return known.get(ids);
  });
  const words = (items, name) =>
    items.map((item) => (item[name] === null ? -1 : text.of(item[name])));
  const pick = (items, names, take) =>
    Object.fromEntries(names.map((name) => [name, take(items, name)]));
  const numbers = (items, name) => items.map((item) => item[name]);
  const content = {
    rows: {
      ...pick(rows, WORDS, words),
      ...pick(rows, NUMBERS, numbers),
      read: rows.map((row) => read(row.source_ref, row.observed_at)),
      state_key: rows.map((row) => (row.state_key === canonicalKey(row) ? 0 : row.state_key)),
    },
    confirmations: {
      ...pick(confirmations, CONFIRMED_WORDS, words),
      ...pick(confirmations, ["apiSellable", "notModifiedReads"], numbers),
      read: confirmations.map((item) => read(item.sourceRef, item.fetchedAt)),
      list: listed,
    },
  };
  const table = reads.values.map((value) => JSON.parse(value));
  content.reads = [0, 1, 2].map((n) => table.map((entry) => entry[n]));
  content.reads[2] = content.reads[2].map((at, n, times) => at - (n ? times[n - 1] : 0));
  content.text = text.values;
  const body = await squeeze(content);
  const blob = new Uint8Array(4 + body.length + hashes.values.length * HASH);
  new DataView(blob.buffer).setUint32(0, body.length);
  blob.set(body, 4);
  for (const [n, hash] of hashes.values.entries())
    blob.set(hexToBytes(hash), 4 + body.length + n * HASH);
  return seal(key, blob);
}

export async function decodeDay(key, sealed, lists) {
  const blob = open(key, sealed);
  const store = key.split("/")[1];
  const size = new DataView(blob.buffer, blob.byteOffset).getUint32(0);
  const { rows: r, confirmations: c, reads, text } = await expand(blob.subarray(4, 4 + size));
  let total = 0;
  const times = reads[2].map((step) => (total += step));
  const word = (n) => (n < 0 ? null : text[n]);
  const ref = (n) => {
    if (reads[1][n] < 0) return word(reads[0][n]);
    const at = 4 + size + reads[1][n] * HASH;
    return `${word(reads[0][n])}${bytesToHex(blob.subarray(at, at + HASH))}.json`;
  };
  const rows = r.read.map((read, n) => {
    const row = {
      store,
      observed_at: times[read],
      source_ref: ref(read),
      state_key: r.state_key[n],
    };
    for (const name of WORDS) row[name] = word(r[name][n]);
    for (const name of NUMBERS) row[name] = r[name][n];
    if (row.state_key === 0) row.state_key = canonicalKey(row);
    return Object.fromEntries(COLUMNS.map((name) => [name, row[name]]));
  });
  const confirmations = c.read.map((read, n) => ({
    store,
    region: word(c.region[n]),
    checkKey: word(c.checkKey[n]),
    fetchedAt: times[read],
    productIds: lists[c.list[n]],
    sourceRoute: word(c.sourceRoute[n]),
    fetchStep: word(c.fetchStep[n]),
    apiSellable: c.apiSellable[n],
    sourceRef: ref(read),
    notModifiedReads: c.notModifiedReads[n],
  }));
  return { rows, confirmations };
}

export const dayPrefix = (store, day) => `history/${store}/${day.replaceAll("-", "/")}/`;
export const dayKey = (store, day) => `${dayPrefix(store, day)}day.bin`;
export const listsKey = (store, day) =>
  `history/${store}/${day.slice(0, 7).replace("-", "/")}/lists.bin`;

const bytesOf = async (object) => new Uint8Array(await object.arrayBuffer());
const loadLists = async (DATA, key) => {
  const object = await DATA.get(key);
  return object === null ? [] : decodeLists(key, await bytesOf(object));
};
const sha256 = async (text) =>
  bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

/** The rows and confirmations of an archived day. */
export async function readDay(DATA, store, day) {
  const key = dayKey(store, day);
  return decodeDay(
    key,
    await bytesOf(await DATA.get(key)),
    await loadLists(DATA, listsKey(store, day)),
  );
}

async function archive({ DB, DATA }, store, day, countChanges) {
  const start = Date.parse(`${day}T00:00:00Z`);
  const prefix = dayPrefix(store, day);
  const { results: rows } = await DB.prepare(
    `SELECT * FROM game_price_snapshot WHERE store = ?1 AND observed_at >= ?2 AND observed_at < ?3
     ORDER BY product_id, region, observed_at`,
  )
    .bind(store, start, start + DAY)
    .all();
  const loose = [];
  for (let cursor; ;) {
    const page = await DATA.list({ prefix: `${prefix}confirmations/`, cursor });
    loose.push(...page.objects.map(({ key }) => key));
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  const confirmations = [];
  for (let n = 0; n < loose.length; n += 6)
    confirmations.push(
      ...(await Promise.all(
        loose.slice(n, n + 6).map(async (key) => (await DATA.get(key)).json()),
      )),
    );
  const lists = await loadLists(DATA, listsKey(store, day));
  const known = lists.length;
  const blob = await encodeDay(dayKey(store, day), rows, confirmations, lists);
  if (lists.length > known)
    await DATA.put(listsKey(store, day), await encodeLists(listsKey(store, day), lists));
  await DATA.put(dayKey(store, day), blob);
  const changes = {};
  for (const { region } of rows) changes[region] = (changes[region] ?? 0) + 1;
  await countChanges(changes);
  const marker = JSON.stringify({ store, day, parts: 1, rows: rows.length });
  await DATA.put(`${prefix}_complete.json`, marker);
  await DATA.put(`history/_complete/${day}/${store}.json`, marker);
  return loose;
}

/** The loose confirmations that are in the day's object. One that came later is not, and stays. */
async function archivedConfirmations(DATA, store, day) {
  const { confirmations } = await readDay(DATA, store, day);
  return Promise.all(
    confirmations.map(
      async ({ region, checkKey, productIds }) =>
        `${dayPrefix(store, day)}confirmations/${region}/${await sha256(list([checkKey, productIds]))}.json`,
    ),
  );
}

/**
 * The daily job: puts the day in one object, packs its rows, then drops the loose confirmations. It
 * can stop anywhere and run again. The marker says the day's object is whole, so it is not remade
 * from the rows that are left.
 */
export async function archiveAndPack(env, store, day, countChanges) {
  const done = await env.DATA.head(`history/_complete/${day}/${store}.json`);
  const loose =
    done === null
      ? await archive(env, store, day, countChanges)
      : await archivedConfirmations(env.DATA, store, day);
  let packed = 0;
  for (let moved = PACK_ROWS; moved === PACK_ROWS; packed += moved)
    moved = await pack(env.DB, store, Date.parse(`${day}T00:00:00Z`) + DAY);
  for (const keys of Array.from({ length: Math.ceil(loose.length / 1_000) }, (_, n) =>
    loose.slice(n * 1_000, (n + 1) * 1_000),
  ))
    await env.DATA.delete(keys);
  return { packed, confirmations: loose.length };
}
