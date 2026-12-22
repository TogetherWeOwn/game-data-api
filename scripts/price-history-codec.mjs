// Prototype for #384. Packs price observations and gives back the exact rows of game_price_snapshot.
// Nothing in src/ uses it. scripts/benchmark-price-history.mjs measures it.
//
// A series blob holds one offer's observations in time order: when, the price state, and where it
// came from. That is all a price window or a low needs. The rest of the source is the scope (check
// key, route, step, sellable) and the SHA-256 of the body. Reads of many products keep their hashes
// in shared pages. A read of one product keeps its hash in the series blob.
// `refs` lists what a series names: a page id, or minus the scope id for hashes kept in the series.
// Every blob starts with a CRC-32 over its own key and content.

const VERSION = 1;
const STATUSES = ["priced", "no_price", "unavailable"];
export const ROUTES = ["store_api", "scrape", "affiliate_feed"];
export const STEPS = ["direct", "home_proxy"];
const HASH_BYTES = 32;

export const COLUMNS = [
  "store",
  "product_id",
  "region",
  "observed_at",
  "status",
  "currency",
  "initial_minor",
  "final_minor",
  "discount_percent",
  "sale_ends_at",
  "state_key",
  "source_route",
  "fetch_step",
  "api_sellable",
  "source_ref",
  "member_program",
  "member_price_minor",
  "member_price_ends_at",
];

export class PriceHistoryError extends Error {}
const check = (condition, message) => {
  if (!condition) throw new PriceHistoryError(message);
};

// ----------------------------------------------------------------------------------------- bytes

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const NIBBLE = new Uint8Array(256).fill(255);
for (const [n, digit] of [..."0123456789abcdef"].entries())
  NIBBLE[digit.charCodeAt(0)] = NIBBLE[digit.toUpperCase().charCodeAt(0)] = n;

export const hexToBytes = (hex) => {
  check(hex.length % 2 === 0, "hex has half a byte");
  const bytes = new Uint8Array(hex.length / 2);
  let bad = 0;
  for (let n = 0; n < bytes.length; n++) {
    const high = NIBBLE[hex.charCodeAt(2 * n)];
    const low = NIBBLE[hex.charCodeAt(2 * n + 1)];
    bad |= high | low;
    bytes[n] = (high << 4) | low;
  }
  check(bad < 16, "not hex");
  return bytes;
};
export const bytesToHex = (bytes) => {
  let hex = "";
  for (const byte of bytes) hex += HEX[byte];
  return hex;
};

const crc32 = (key, content) => {
  let c = 0xffffffff;
  for (const byte of encoder.encode(key)) c = CRC[(c ^ byte) & 255] ^ (c >>> 8);
  for (const byte of content) c = CRC[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
export const seal = (key, content) => {
  const blob = new Uint8Array(content.length + 4);
  new DataView(blob.buffer).setUint32(0, crc32(key, content));
  blob.set(content, 4);
  return blob;
};
export const open = (key, blob) => {
  check(blob instanceof Uint8Array && blob.length > 4, "blob is truncated");
  const content = blob.subarray(4);
  const stored = new DataView(blob.buffer, blob.byteOffset, 4).getUint32(0);
  check(stored === crc32(key, content), `checksum differs for ${key}`);
  return content;
};

class Writer {
  bytes = [];
  byte(value) {
    this.bytes.push(value);
  }
  uint(value) {
    check(Number.isSafeInteger(value) && value >= 0, `not an unsigned integer: ${value}`);
    while (value > 127) {
      this.bytes.push((value % 128) | 128);
      value = Math.floor(value / 128);
    }
    this.bytes.push(value);
  }
  int(value) {
    this.uint(value < 0 ? -2 * value - 1 : 2 * value);
  }
  text(value) {
    const bytes = encoder.encode(value);
    this.uint(bytes.length);
    for (const byte of bytes) this.bytes.push(byte);
  }
}

class Reader {
  at = 0;
  constructor(bytes) {
    this.bytes = bytes;
  }
  byte() {
    check(this.at < this.bytes.length, "blob is truncated");
    return this.bytes[this.at++];
  }
  uint() {
    let value = 0;
    for (let scale = 1; scale <= 128 ** 7; scale *= 128) {
      const byte = this.byte();
      value += (byte & 127) * scale;
      if (byte < 128) {
        check(Number.isSafeInteger(value), "integer is too large");
        return value;
      }
    }
    throw new PriceHistoryError("integer is too long");
  }
  int() {
    const value = this.uint();
    return value % 2 === 1 ? -(value + 1) / 2 : value / 2;
  }
  raw(length) {
    check(this.at + length <= this.bytes.length, "blob is truncated");
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }
  text() {
    const bytes = this.raw(this.uint());
    try {
      return decoder.decode(bytes);
    } catch {
      throw new PriceHistoryError("text is not UTF-8");
    }
  }
}

// ------------------------------------------------------------------------------------------ rows

const whole = (value) => Number.isSafeInteger(value) && value >= 0;
const isText = (value) => typeof value === "string" && value.isWellFormed();

/** The rules of the game_price_snapshot table. A row the table refuses is refused here too. */
export function checkRow(row) {
  for (const name of ["store", "product_id", "region", "state_key", "source_ref"])
    check(isText(row[name]), `${name} must be text`);
  check(whole(row.observed_at), "observed_at must be an epoch time");
  check(STATUSES.includes(row.status), `unknown status ${row.status}`);
  check(ROUTES.includes(row.source_route), `unknown source_route ${row.source_route}`);
  check(STEPS.includes(row.fetch_step), `unknown fetch_step ${row.fetch_step}`);
  check(row.api_sellable === 0 || row.api_sellable === 1, "api_sellable must be 0 or 1");
  const { currency, initial_minor: initial, final_minor: final, discount_percent: discount } = row;
  const ends = row.sale_ends_at;
  if (row.status === "priced") {
    check(isText(currency), "a price needs a currency");
    check(whole(initial) && whole(final) && final <= initial, "a price needs both amounts");
    check(whole(discount) && discount <= 100, "discount_percent is not a percentage");
    check(ends === null || Number.isSafeInteger(ends), "sale_ends_at must be an epoch time");
  } else {
    check(
      [currency, initial, final, discount, ends].every((value) => value === null),
      `${row.status} has amounts`,
    );
  }
  const { member_program: program, member_price_minor: price, member_price_ends_at: until } = row;
  if (program === null) check(price === null && until === null, "a member price needs a program");
  else {
    check(isText(program) && program !== "" && [...program].length <= 32, "bad member_program");
    check(whole(price) && price <= 10_000_000_000, "bad member_price_minor");
    check(until === null || (whole(until) && until > 0), "bad member_price_ends_at");
  }
}

/** The state_key src/prices/refresh.ts writes for these fields. */
export const canonicalKey = (row) =>
  (row.status === "priced"
    ? `priced|${row.currency}|${row.initial_minor}|${row.final_minor}|${row.discount_percent}|${row.sale_ends_at ?? ""}`
    : row.status) +
  (row.member_program === null
    ? ""
    : `|member:${row.member_program}:${row.member_price_minor}:${row.member_price_ends_at ?? ""}`);

const REF = /^raw\/([^/]*)\/([^/]*)\/([^/]*)\/([0-9a-f]{64})\.json$/;
const PRODUCT = "{product}";
const safeId = (productId) => productId.replace(/[^a-z0-9_-]/gi, "_");

/** Splits a row's source into its scope and hash. `ref` holds a source_ref of any other form. */
export function sourceOf(row) {
  const match = REF.exec(row.source_ref);
  const scope = {
    check_key: null,
    ref: null,
    route: ROUTES.indexOf(row.source_route),
    step: STEPS.indexOf(row.fetch_step),
    sellable: row.api_sellable,
    inline: 1,
  };
  if (match === null || match[1] !== row.store || match[2] !== row.region)
    return { scope: { ...scope, ref: row.source_ref }, hash: null };
  const id = safeId(row.product_id);
  const own = match[3].endsWith(`_${id}`);
  const key = own ? match[3].slice(0, match[3].length - id.length) + PRODUCT : match[3];
  return { scope: { ...scope, check_key: key, inline: own ? 1 : 0 }, hash: match[4] };
}

export const scopeKey = (scope) =>
  JSON.stringify([
    scope.check_key,
    scope.ref,
    scope.route,
    scope.step,
    scope.sellable,
    scope.inline,
  ]);

/** `place` is where the hash is: `{ ref, offset }` in a page, or `{ ref, hash }` in the series. */
export function toRecord(row, place) {
  checkRow(row);
  return {
    at: row.observed_at,
    status: row.status,
    ref: place.ref,
    offset: place.offset ?? null,
    hash: place.hash ?? null,
    unsellable: row.api_sellable === 0,
    feed: row.source_route === "affiliate_feed",
    key: row.state_key === canonicalKey(row) ? null : row.state_key,
    currency: row.currency,
    initial: row.initial_minor,
    final: row.final_minor,
    discount: row.discount_percent,
    ends: row.sale_ends_at,
    program: row.member_program,
    memberPrice: row.member_price_minor,
    memberEnds: row.member_price_ends_at,
  };
}

/** `source(record)` gives the record's `{ scope, hash }`, with the hash as hex text. */
export function toRow(series, record, source) {
  const { scope, hash } = source(record);
  check(scope !== undefined && hash !== undefined, `source ${record.ref} is missing`);
  check(
    record.unsellable === (scope.sellable === 0) &&
      record.feed === (ROUTES[scope.route] === "affiliate_feed") &&
      record.ref < 0 === (scope.inline === 1) &&
      (hash === null) === (scope.ref !== null),
    `source ${record.ref} does not match the observation`,
  );
  const key =
    scope.inline && scope.ref === null
      ? scope.check_key.slice(0, -PRODUCT.length) + safeId(series.product_id)
      : scope.check_key;
  const row = {
    store: series.store,
    product_id: series.product_id,
    region: series.region,
    observed_at: record.at,
    status: record.status,
    currency: record.currency,
    initial_minor: record.initial,
    final_minor: record.final,
    discount_percent: record.discount,
    sale_ends_at: record.ends,
    state_key: record.key,
    source_route: ROUTES[scope.route],
    fetch_step: STEPS[scope.step],
    api_sellable: scope.sellable,
    source_ref: scope.ref ?? `raw/${series.store}/${series.region}/${key}/${hash}.json`,
    member_program: record.program,
    member_price_minor: record.memberPrice,
    member_price_ends_at: record.memberEnds,
  };
  row.state_key ??= canonicalKey(row);
  checkRow(row);
  return row;
}

// ----------------------------------------------------------------------------------------- pages

export const encodePage = (id, hashes) => {
  const content = new Uint8Array(hashes.length * HASH_BYTES);
  for (const [n, hash] of hashes.entries()) {
    check(/^[0-9a-f]{64}$/.test(hash), "a page holds SHA-256 hashes only");
    content.set(hexToBytes(hash), n * HASH_BYTES);
  }
  return seal(`page ${id}`, content);
};

export function decodePage(id, blob) {
  const content = open(`page ${id}`, blob);
  check(content.length % HASH_BYTES === 0, "page has part of a hash");
  const length = content.length / HASH_BYTES;
  return {
    length,
    at: (n) =>
      n < length ? bytesToHex(content.subarray(n * HASH_BYTES, (n + 1) * HASH_BYTES)) : undefined,
  };
}

// ---------------------------------------------------------------------------------------- series

const seriesKey = ({ store, product_id, region, page }) =>
  `series ${JSON.stringify([store, product_id, region, page])}`;

const SAME_REF = 1 << 2;
const OWN_KEY = 1 << 3;
const SAME_CURRENCY = 1 << 4;
const SAME_INITIAL = 1 << 5;
const FULL_PRICE = 1 << 6;
const MORE = 1 << 7;
const END = { none: 0, same: 1, seconds: 2, exact: 3 };
const OWN_DISCOUNT = 1 << 2;
const MEMBER = 1 << 3;
const MEMBER_END = 1 << 4;
const SAME_PROGRAM = 1 << 5;
const UNSELLABLE = 1 << 6;
const FEED = 1 << 7;

const roundedDiscount = (initial, final) =>
  initial === 0 ? 0 : Math.round((1 - final / initial) * 100);
const start = () => ({
  slot: null,
  at: 0,
  currency: null,
  initial: null,
  ends: null,
  program: null,
});

export function encodeSeries(series, records) {
  const writer = new Writer();
  const refs = [];
  const hashes = [];
  const last = start();
  let previous = -1;
  writer.byte(VERSION);
  writer.uint(records.length);
  for (const record of records) {
    check(record.at > previous, "observations must be in time order, one per time");
    previous = record.at;
    const priced = record.status === "priced";
    const full = priced && record.final === record.initial && record.discount === 0;
    let slot = refs.indexOf(record.ref);
    if (slot < 0) slot = refs.push(record.ref) - 1;
    let end = END.none;
    if (record.ends !== null) {
      end = record.ends % 1000 === 0 ? END.seconds : END.exact;
      if (record.ends === last.ends) end = END.same;
    }
    const more =
      end |
      (priced && !full && record.discount !== roundedDiscount(record.initial, record.final)
        ? OWN_DISCOUNT
        : 0) |
      (record.program !== null ? MEMBER : 0) |
      (record.memberEnds !== null ? MEMBER_END : 0) |
      (record.program !== null && record.program === last.program ? SAME_PROGRAM : 0) |
      (record.unsellable ? UNSELLABLE : 0) |
      (record.feed ? FEED : 0);
    writer.byte(
      STATUSES.indexOf(record.status) |
        (slot === last.slot ? SAME_REF : 0) |
        (record.key !== null ? OWN_KEY : 0) |
        (priced && record.currency === last.currency ? SAME_CURRENCY : 0) |
        (priced && record.initial === last.initial ? SAME_INITIAL : 0) |
        (full ? FULL_PRICE : 0) |
        (more ? MORE : 0),
    );
    if (more) writer.byte(more);
    writer.uint(record.at - last.at);
    last.at = record.at;
    if (slot !== last.slot) writer.uint((last.slot = slot));
    if (record.ref >= 0) writer.uint(record.offset);
    else if (record.hash === null) writer.uint(0);
    else {
      const seen = hashes.lastIndexOf(record.hash);
      writer.uint(seen < 0 ? 1 : hashes.length - seen + 1);
      if (seen < 0) {
        for (const byte of hexToBytes(record.hash)) writer.byte(byte);
        hashes.push(record.hash);
      }
    }
    if (record.key !== null) writer.text(record.key);
    if (priced) {
      if (record.currency !== last.currency) writer.text((last.currency = record.currency));
      if (record.initial !== last.initial) writer.uint((last.initial = record.initial));
      if (!full) writer.uint(record.final);
      if (more & OWN_DISCOUNT) writer.byte(record.discount);
      if (end === END.seconds) writer.int(record.ends / 1000 - Math.floor(record.at / 1000));
      if (end === END.exact) writer.int(record.ends);
      if (end !== END.none) last.ends = record.ends;
    }
    if (more & MEMBER) {
      if (!(more & SAME_PROGRAM)) writer.text((last.program = record.program));
      writer.uint(record.memberPrice);
      if (more & MEMBER_END) writer.uint(record.memberEnds);
    }
  }
  return { refs, data: seal(seriesKey(series), Uint8Array.from(writer.bytes)) };
}

/** Everything about each observation except its scope, and its hash where that is in a page. */
export function decodeSeries(series, refs, blob) {
  const reader = new Reader(open(seriesKey(series), blob));
  check(reader.byte() === VERSION, "unknown version");
  const count = reader.uint();
  const records = [];
  const hashes = [];
  const last = start();
  for (let n = 0; n < count; n++) {
    const flags = reader.byte();
    const more = flags & MORE ? reader.byte() : 0;
    const status = STATUSES[flags & 3];
    check(status !== undefined, "unknown status");
    const elapsed = reader.uint();
    check(n === 0 || elapsed > 0, "observations are out of order");
    last.at += elapsed;
    if (!(flags & SAME_REF)) last.slot = reader.uint();
    const record = {
      at: last.at,
      status,
      ref: refs[last.slot],
      offset: null,
      hash: null,
      unsellable: (more & UNSELLABLE) !== 0,
      feed: (more & FEED) !== 0,
      key: null,
      currency: null,
      initial: null,
      final: null,
      discount: null,
      ends: null,
      program: null,
      memberPrice: null,
      memberEnds: null,
    };
    check(Number.isSafeInteger(record.ref), "source is not in refs");
    const place = reader.uint();
    if (record.ref >= 0) record.offset = place;
    else if (place === 1) hashes.push((record.hash = bytesToHex(reader.raw(HASH_BYTES))));
    else if (place > 1) {
      check(place - 1 <= hashes.length, "hash is not in the series");
      record.hash = hashes[hashes.length - place + 1];
    }
    if (flags & OWN_KEY) record.key = reader.text();
    if (status === "priced") {
      if (!(flags & SAME_CURRENCY)) last.currency = reader.text();
      if (!(flags & SAME_INITIAL)) last.initial = reader.uint();
      record.currency = last.currency;
      record.initial = last.initial;
      record.final = flags & FULL_PRICE ? last.initial : reader.uint();
      record.discount = 0;
      if (more & OWN_DISCOUNT) record.discount = reader.byte();
      else if (!(flags & FULL_PRICE))
        record.discount = roundedDiscount(record.initial, record.final);
      const end = more & 3;
      if (end === END.seconds) last.ends = (Math.floor(last.at / 1000) + reader.int()) * 1000;
      if (end === END.exact) last.ends = reader.int();
      if (end !== END.none) record.ends = last.ends;
    }
    if (more & MEMBER) {
      if (!(more & SAME_PROGRAM)) last.program = reader.text();
      record.program = last.program;
      record.memberPrice = reader.uint();
      if (more & MEMBER_END) record.memberEnds = reader.uint();
    }
    records.push(record);
  }
  check(reader.at === reader.bytes.length, "blob has extra bytes");
  return records;
}

// ----------------------------------------------------------------------------------------- lows

/**
 * What the snapshot triggers keep in price_history_candidate and price_history_minimum, worked out
 * from the observations. `events` are the sale events of the store and region.
 */
export function lowsOf(records, events) {
  const candidates = [];
  const minimums = new Map();
  const later = new Map();
  for (let n = records.length - 1; n >= 0; n--) {
    const { at, status, currency, initial, final, unsellable, feed } = records[n];
    if (status !== "priced" || unsellable || feed) continue;
    if (final < (later.get(currency) ?? Infinity)) {
      later.set(currency, final);
      candidates.push({ currency, at, final });
    }
    const keep = (scope) => {
      const key = `${currency} ${scope}`;
      if (final < (minimums.get(key)?.final ?? Infinity))
        minimums.set(key, { scope, currency, at, final });
    };
    keep("all-time");
    if (final < initial)
      for (const { id, starts_at, ends_at } of events)
        if (starts_at <= at && at < ends_at) keep(id);
  }
  return { candidates, minimums: [...minimums.values()] };
}
