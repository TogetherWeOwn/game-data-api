import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  archivedEntries,
  BATCH_LIMIT,
  EXACT_FLOOR,
  evaluate,
  liveIo,
  parseArguments,
  readback,
  regionReceipt,
} from "./readback-eshop-exact.mjs";

const script = fileURLToPath(new URL("./readback-eshop-exact.mjs", import.meta.url));
const SHA = "f".repeat(40);
const HASH = "a".repeat(64);
const OLD_HASH = "b".repeat(64);
const MARKETS = { gb: { country: "GB", lang: "en", currency: "GBP" }, de: { country: "DE", lang: "de", currency: "EUR" } };
const SWEEP = Date.parse("2026-12-05T18:07:51Z");
const READ = Date.parse("2026-12-05T19:24:09.345Z");
const rawKey = (region, hash = HASH) => `raw/eshop/${region}/eshop_exact_${region}/${hash}.json`;
const nsuid = (index) => `700100000${String(index + 1).padStart(5, "0")}`;

/**
 * One region's stored state: `exact` priced IDs, then `unavailable` (not_found), then `noPrice`
 * (alternating a zero regular price and a missing one). The API rows and the archive agree unless a
 * test breaks them.
 */
function world({ region = "de", exact = 42, unavailable = 3, noPrice = 2, candidates, extraCandidates = 0, hash = HASH } = {}) {
  const market = MARKETS[region];
  const total = exact + unavailable + noPrice;
  const ids = Array.from({ length: total }, (_, index) => nsuid(index));
  const kinds = ids.map((_, index) => (index < exact ? "priced" : index < exact + unavailable ? "unavailable" : "no_price"));
  const prices = ids.map((id, index) => {
    const price = { currency: market.currency, raw_value: `${10 + index}.99` };
    if (kinds[index] === "priced") return { title_id: Number(id), sales_status: "onsale", regular_price: price };
    if (kinds[index] === "unavailable") return { title_id: Number(id), sales_status: "not_found" };
    return index % 2 === 0
      ? { title_id: Number(id), sales_status: "onsale", regular_price: { currency: market.currency, raw_value: "0.00" } }
      : { title_id: Number(id), sales_status: "onsale" };
  });
  const url = `https://api.ec.nintendo.com/v1/price?${new URLSearchParams({ country: market.country, lang: market.lang, ids: ids.join(",") })}`;
  const archive = (body) => JSON.stringify([{ url, body: JSON.stringify(body) }]);
  const latest = archive({ personalized: false, country: market.country, prices });
  const row = (id, index, ref = rawKey(region, hash)) => ({
    region,
    status: kinds[index],
    price: kinds[index] === "priced"
      ? { currency: market.currency, exponent: 2, initialMinor: (10 + index) * 100 + 99, finalMinor: (10 + index) * 100 + 99, discountPercent: 0 }
      : null,
    changedAt: new Date(READ).toISOString(),
    checkedAt: new Date(READ).toISOString(),
    fetched_at: new Date(READ).toISOString(),
    checked_ago_seconds: 100,
    lows: null,
    provenance: {
      store: "eshop",
      storeUrl: `https://ec.nintendo.com/${market.country}/${market.lang}/titles/${id}`,
      route: "store_api",
      fetchStep: "home_proxy",
      fetchedAt: new Date(READ).toISOString(),
      apiSellable: true,
      sourceRef: ref,
    },
  });
  const items = ids.map((id, index) => ({ store: "eshop", productId: id, prices: [row(id, index)] }));
  const job = { region, sweep: "full", sweepAt: SWEEP, entry: { key: `eshop:exact:${region}`, url }, candidates: candidates ?? total + extraCandidates };
  return { region, ids, kinds, prices, url, archive, latest, row, items, job, hash };
}

/** The sources a readback reads, built from `state` per region; tests alter the returned maps. */
function sources(states, { health = { commit: SHA, d1Reachable: true } } = {}) {
  const byRegion = Object.fromEntries(states.map((state) => [state.region, state]));
  const raw = new Map(states.map((state) => [rawKey(state.region, state.hash), state.latest]));
  const singles = new Map();
  const calls = { raw: [], sql: [] };
  const io = {
    async query(sql, [region]) {
      calls.sql.push(sql);
      const state = byRegion[region];
      if (sql.includes("FROM ingest_followup")) {
        return [{ name: `eshop:${region}:full:${SWEEP}:eshop:exact:${region}`, sweep_at: SWEEP, job: JSON.stringify(state.job), settled_at: READ }];
      }
      return [{ last_success_at: READ, body_hash: state.hash }];
    },
    async readRaw(key) {
      calls.raw.push(key);
      if (!raw.has(key)) throw new Error(`no archive ${key}`);
      return raw.get(key);
    },
    async get(path) {
      const url = new URL(path, "https://game-data-api.test");
      if (url.pathname === "/v1/health") return health;
      const region = url.searchParams.get("region");
      const state = byRegion[region];
      if (url.pathname === "/v1/prices/eshop") return { store: "eshop", region, items: state.items };
      const id = url.pathname.split("/").pop();
      const item = state.items.find(({ productId }) => productId === id);
      return singles.get(`${region}:${id}`) ?? { store: "eshop", productId: id, prices: item.prices.map((offer) => ({ ...offer, checked_ago_seconds: 999 })) };
    },
  };
  return { io, raw, singles, calls };
}

test("a full batch with the stored residue passes and the receipt classifies it", async () => {
  const gb = world({ region: "gb", exact: 40, unavailable: 3, noPrice: 2 });
  const de = world({ region: "de" });
  const { io } = sources([gb, de]);
  const result = await readback(io, { sha: SHA });
  assert.equal(result.pass, true);
  const [first, second] = result.regions;
  assert.deepEqual([first.region, first.requested, first.summary], ["gb", 45, { priced: 40, unavailable: 3, noPrice: 2, omitted: 0, rejected: 0 }]);
  assert.deepEqual([second.region, second.requested, second.summary], ["de", 47, { priced: 42, unavailable: 3, noPrice: 2, omitted: 0, rejected: 0 }]);
  assert.equal(second.candidates, 47);
  assert.equal(second.beyondBatch, 0);
  assert.deepEqual(second.unavailable.map(({ id, salesStatus }) => [id, salesStatus]), de.ids.slice(42, 45).map((id) => [id, "not_found"]));
  assert.deepEqual(second.noPrice, de.ids.slice(45));
  assert.deepEqual(second.routeChecked, [de.ids[0], de.ids[42], de.ids[45]]);
  assert.equal(second.exactShare, 0.8936);
});

test("the receipt reads Nintendo's status from the archive each stored row points to", async () => {
  const state = world();
  // The first unavailable row was last changed by an older read whose archive says sales_termination.
  const { io, raw, calls } = sources([state]);
  raw.set(rawKey("de", OLD_HASH), JSON.stringify([{ url: state.url, body: JSON.stringify({ personalized: false, country: "DE", prices: [{ title_id: Number(state.ids[42]), sales_status: "sales_termination" }] }) }]));
  state.items[42].prices[0].provenance.sourceRef = rawKey("de", OLD_HASH);
  const receipt = await regionReceipt(io, "de");
  assert.deepEqual(receipt.unavailable[0], { id: state.ids[42], salesStatus: "sales_termination", sourceRef: rawKey("de", OLD_HASH) });
  assert.deepEqual(receipt.unavailable.slice(1).map(({ salesStatus }) => salesStatus), ["not_found", "not_found"]);
  assert.equal(calls.raw.filter((key) => key === rawKey("de", OLD_HASH)).length, 1);
});

test("a collapse in exact coverage fails on the floor even though every ID is a stored row", async () => {
  // 1 exact of 47, the other 46 stored as unavailable: the old check (one exact ID per region) passed this.
  const state = world({ exact: 1, unavailable: 44, noPrice: 2 });
  const { io } = sources([state]);
  const result = await readback(io, { sha: SHA, regions: ["de"] });
  assert.equal(result.pass, false);
  assert.deepEqual(result.regions[0].failures, [`exact share 1/47 is below the floor of ${EXACT_FLOOR}`]);
  assert.equal((await readback(io, { sha: SHA, regions: ["de"], floor: 0.01 })).pass, true);
});

test("a requested ID with no stored row fails as omitted or rejected", async () => {
  const state = world();
  // Nintendo never answered the first residue ID: no row, and the archive has no entry.
  state.items[42].prices = [];
  const archive = JSON.parse(state.latest);
  const body = JSON.parse(archive[0].body);
  body.prices = body.prices.filter(({ title_id }) => String(title_id) !== state.ids[42]);
  archive[0].body = JSON.stringify(body);
  // Nintendo answered the second but the parser rejected it: no row, an entry in the archive.
  state.items[43].prices = [];
  const { io, raw } = sources([state]);
  raw.set(rawKey("de"), JSON.stringify(archive));
  const receipt = await regionReceipt(io, "de");
  assert.deepEqual(receipt.omitted, [state.ids[42]]);
  assert.deepEqual(receipt.rejected, [state.ids[43]]);
  assert.deepEqual(receipt.summary, { priced: 42, unavailable: 1, noPrice: 2, omitted: 1, rejected: 1 });
  assert.deepEqual(evaluate(receipt), ["1 requested IDs were omitted by Nintendo", "1 requested IDs were rejected and not stored"]);
});

test("a stored row that disagrees with Nintendo's archived answer is never counted as exact or residue", async () => {
  const state = world();
  const { io, calls } = sources([state]);
  state.items[0].prices[0].price.finalMinor += 1; // price differs from the archive
  state.items[2].prices[0].provenance.storeUrl = "https://ec.nintendo.com/DE/de/titles/70010000099999";
  state.items[42].prices[0].status = "no_price"; // stored no_price, Nintendo said not_found
  state.items[43].prices[0].provenance.sourceRef = "raw/eshop/de/eshop_exact_de/../../elsewhere.json"; // outside the pattern
  state.items[44].prices[0].provenance.fetchStep = "direct"; // a listing row, not an exact read
  state.items[1].prices[0].status = "no_price"; // stored no_price, Nintendo showed a regular price
  state.items[45].prices[0].status = "priced"; // stored priced, Nintendo showed none
  state.items[3].prices[0].price.initialMinor += 1; // regular price differs from the archive
  state.items[4].prices[0].status = "unavailable"; // stored unavailable, Nintendo said onsale
  const receipt = await regionReceipt(io, "de");
  assert.deepEqual(receipt.unexplained.map(({ id }) => id), [0, 1, 2, 3, 4, 42, 43, 45].map((index) => state.ids[index]));
  // A listing row (fetchStep direct) is no exact read: Nintendo answered the id, nothing exact is stored.
  assert.deepEqual(receipt.rejected, [state.ids[44]]);
  assert.ok(evaluate(receipt).some((failure) => failure.includes("neither exact nor a stored unavailable or no_price")));
  assert.equal(calls.raw.some((key) => key.includes("elsewhere")), false);
});

test("a sale price is exact only when both the regular and the discounted price match the archive", async () => {
  const state = world();
  const { io, raw } = sources([state]);
  const archive = JSON.parse(state.latest);
  const body = JSON.parse(archive[0].body);
  for (const index of [5, 6, 7]) body.prices[index].discount_price = { currency: "EUR", raw_value: "5.00" };
  archive[0].body = JSON.stringify(body);
  raw.set(rawKey("de"), JSON.stringify(archive));
  state.items[5].prices[0].price.finalMinor = 500; // the sale, as stored
  state.items[6].prices[0].price.finalMinor = 500;
  state.items[6].prices[0].price.initialMinor += 1; // right sale, wrong regular price
  state.items[7].prices[0].price.finalMinor = 501; // right regular price, wrong sale
  const receipt = await regionReceipt(io, "de");
  assert.deepEqual(receipt.unexplained.map(({ id }) => id), [state.ids[6], state.ids[7]]);
  assert.equal(receipt.summary.priced, 40); // 42 minus the two bad rows
});

test("candidates beyond the 50-ID batch must be recorded; a short batch or a missing count fails", async () => {
  const full = world({ exact: 45, unavailable: 3, noPrice: 2, extraCandidates: 70 });
  const { io } = sources([full]);
  const [receipt] = (await readback(io, { sha: SHA, regions: ["de"] })).regions;
  assert.equal(receipt.requested, BATCH_LIMIT);
  assert.equal(receipt.candidates, 120);
  assert.equal(receipt.beyondBatch, 70);
  assert.equal(receipt.pass, true);

  const missing = world();
  delete missing.job.candidates;
  assert.deepEqual(
    (await readback(sources([missing]).io, { sha: SHA, regions: ["de"] })).regions[0].failures,
    ["the reservation records no candidate count, so a truncated batch could not be seen"],
  );
  const short = world({ extraCandidates: 30 }); // 47 requested of 77 candidates
  assert.deepEqual(
    (await readback(sources([short]).io, { sha: SHA, regions: ["de"] })).regions[0].failures,
    ["30 candidates were left out of a batch of 47, below the 50-ID limit"],
  );
  const fewer = world({ candidates: 40 });
  assert.deepEqual(
    (await readback(sources([fewer]).io, { sha: SHA, regions: ["de"] })).regions[0].failures,
    ["the reservation records 40 candidates for 47 requested IDs"],
  );
});

test("the single-product route must show what the list route shows for each stored class", async () => {
  const state = world();
  const { io, singles } = sources([state]);
  const drifted = structuredClone(state.items[42]);
  drifted.prices[0].status = "no_price";
  singles.set(`de:${state.ids[42]}`, drifted);
  const [receipt] = (await readback(io, { sha: SHA, regions: ["de"] })).regions;
  assert.equal(receipt.pass, false);
  assert.deepEqual(receipt.failures, [`${state.ids[42]}: the single-product route differs from the list route`]);
  // The per-request age differs between the two calls and must not count as a difference.
  const same = sources([world()]);
  assert.equal((await readback(same.io, { sha: SHA, regions: ["de"] })).pass, true);
});

test("the readback refuses a deployment that is not the expected commit or has no D1", async () => {
  const state = world();
  await assert.rejects(readback(sources([state], { health: { commit: "0".repeat(40), d1Reachable: true } }).io, { sha: SHA }), /not f{40}/);
  await assert.rejects(readback(sources([state], { health: { commit: SHA, d1Reachable: false } }).io, { sha: SHA }), /D1 unreachable/);
  let calls = 0;
  const moving = sources([state]);
  const get = moving.io.get;
  moving.io.get = async (path, keyed) => {
    const result = await get(path, keyed);
    return path === "/v1/health" && ++calls === 2 ? { ...result, commit: "1".repeat(40) } : result;
  };
  await assert.rejects(readback(moving.io, { sha: SHA, regions: ["de"] }), /deployment changed/);
});

test("the archive must be the reserved request for the reserved market", async () => {
  const state = world();
  const other = sources([state]);
  other.raw.set(rawKey("de"), JSON.stringify([{ url: state.url.replace("lang=de", "lang=en"), body: JSON.parse(state.latest)[0].body }]));
  await assert.rejects(regionReceipt(other.io, "de"), /not the reserved request/);
  const wrongMarket = sources([state]);
  wrongMarket.raw.set(rawKey("de"), state.archive({ personalized: false, country: "GB", prices: [] }));
  await assert.rejects(regionReceipt(wrongMarket.io, "de"), /another market/);
  const twice = sources([state]);
  twice.raw.set(rawKey("de"), JSON.stringify([JSON.parse(state.latest)[0], JSON.parse(state.latest)[0]]));
  await assert.rejects(regionReceipt(twice.io, "de"), /not one stored response/);
});

test("a reservation that is not a valid 50-ID request is refused", async () => {
  for (const mutate of [
    (job) => (job.entry.url = job.entry.url.replace("api.ec.nintendo.com", "example.com")),
    (job) => (job.entry.url = job.entry.url.replace("country=DE", "country=GB")),
    (job) => (job.entry.url += ["99991", "99992", "99993", "99994"].map((tail) => `%2C700100000${tail}`).join("")),
    (job) => (job.entry.url = "not a url"),
    (job) => (job.entry.url = job.entry.url.replace(/ids=[^&]*/, "ids=" + nsuid(0) + "%2C" + nsuid(0))),
    (job) => (job.entry.url = job.entry.url.replace(/ids=[^&]*/, "ids=12345")),
    (job) => (job.region = "gb"),
  ]) {
    const state = world();
    mutate(state.job);
    await assert.rejects(regionReceipt(sources([state]).io, "de"), /reservation/);
  }
  const unreadable = sources([world()]);
  const query = unreadable.io.query;
  unreadable.io.query = async (sql, params) => {
    const rows = await query(sql, params);
    return sql.includes("FROM ingest_followup") ? [{ ...rows[0], job: "{not json" }] : rows;
  };
  await assert.rejects(regionReceipt(unreadable.io, "de"), /not JSON/);
});

test("a terminal or priced row the latest read did not confirm is omitted or rejected, never residue", async () => {
  const state = world();
  const { io, raw } = sources([state]);
  const stale = new Date(READ - 6 * 3600_000).toISOString();
  // Unavailable and no_price rows left over from an earlier read; the latest read omitted the first
  // and answered the second in a way the parser would reject (no row written).
  state.items[42].prices[0].checkedAt = stale;
  state.items[45].prices[0].checkedAt = stale;
  state.items[0].prices[0].checkedAt = stale; // an exact row the latest read also left unconfirmed
  const archive = JSON.parse(state.latest);
  const body = JSON.parse(archive[0].body);
  body.prices = body.prices.filter(({ title_id }) => String(title_id) !== state.ids[42]);
  body.prices.find(({ title_id }) => String(title_id) === state.ids[45]).sales_status = "mystery";
  archive[0].body = JSON.stringify(body);
  raw.set(rawKey("de"), JSON.stringify(archive));
  const receipt = await regionReceipt(io, "de");
  assert.deepEqual(receipt.omitted, [state.ids[42]]);
  assert.deepEqual(receipt.rejected, [state.ids[0], state.ids[45]]);
  assert.deepEqual(receipt.summary, { priced: 41, unavailable: 2, noPrice: 1, omitted: 1, rejected: 2 });
  assert.ok(evaluate(receipt).length >= 2);
});

test("an active sale in the archive must be the stored final price; an expired one must not be", async () => {
  const state = world();
  const { io, raw } = sources([state]);
  const archive = JSON.parse(state.latest);
  const body = JSON.parse(archive[0].body);
  const sale = (extra) => ({ currency: "EUR", raw_value: "5.00", ...extra });
  const readAt = new Date(READ).getTime();
  body.prices[0].discount_price = sale({ start_datetime: new Date(readAt - 1000).toISOString(), end_datetime: new Date(readAt + 1000).toISOString() }); // active
  body.prices[1].discount_price = sale({ end_datetime: new Date(readAt - 1000).toISOString() }); // ended
  body.prices[2].discount_price = sale({ start_datetime: new Date(readAt + 1000).toISOString() }); // not started
  body.prices[3].discount_price = sale({ end_datetime: "soon" }); // unreadable date: the parser rejects it
  body.prices[4].discount_price = { currency: "USD", raw_value: "5.00" }; // wrong currency
  body.prices[5].regular_price.raw_value = "0.00"; // a zero regular price is no_price, never a priced row
  state.items[5].prices[0].price.initialMinor = 0;
  state.items[5].prices[0].price.finalMinor = 0;
  archive[0].body = JSON.stringify(body);
  raw.set(rawKey("de"), JSON.stringify(archive));
  // Row 0 is still stored at the regular price although its sale is active (wrong); row 1 holds the
  // sale price although it ended (wrong); row 2 is right (not started, regular price).
  state.items[1].prices[0].price.finalMinor = 500;
  const receipt = await regionReceipt(io, "de");
  assert.deepEqual(receipt.unexplained.map(({ id }) => id), [0, 1, 3, 4, 5].map((index) => state.ids[index]));
  assert.equal(receipt.summary.priced, 37);
});

test("a no_price row needs an absent or zero regular price in the market currency", async () => {
  const state = world();
  const { io, raw } = sources([state]);
  const archive = JSON.parse(state.latest);
  const body = JSON.parse(archive[0].body);
  body.prices[45].regular_price = { currency: "USD", raw_value: "0.00" }; // wrong currency: the parser rejects it
  body.prices[46].regular_price = "free"; // not an object: malformed
  archive[0].body = JSON.stringify(body);
  raw.set(rawKey("de"), JSON.stringify(archive));
  const receipt = await regionReceipt(io, "de");
  assert.deepEqual(receipt.noPrice, []);
  assert.deepEqual(receipt.unexplained.map(({ id }) => id), [state.ids[45], state.ids[46]]);
});

test("an archived response is read from the viewer's pre block and ignores a duplicated id", () => {
  const body = `<html><body><pre>${JSON.stringify({ personalized: false, country: "GB", prices: [
    { title_id: 70010000000001, sales_status: "onsale" },
    { title_id: "70010000000002", sales_status: "not_found" },
    { title_id: 70010000000002, sales_status: "onsale" },
  ] }).replaceAll('"', "&quot;")}</pre></body></html>`;
  const { entries } = archivedEntries(JSON.stringify([{ url: "https://api.ec.nintendo.com/v1/price", body }]), "gb");
  assert.equal(entries.get("70010000000001").sales_status, "onsale");
  assert.equal(entries.get("70010000000002"), null);
  assert.throws(() => archivedEntries(JSON.stringify([{ url: "u", body: "<html></html>" }]), "gb"), /readable body/);
  assert.throws(() => archivedEntries("not json", "gb"), /not JSON/);
});

test("the live sources only ever run one SELECT", async () => {
  const requests = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({ success: true, result: [{ results: [{ n: 1 }] }] });
  };
  try {
    const io = liveIo({ apiKey: "gda_live_x", origin: "https://api.test", token: "token", accountId: "a".repeat(32), databaseId: "db", bucket: "bucket" });
    assert.deepEqual(await io.query("SELECT 1 AS n WHERE ?1 = ?1", ["x"]), [{ n: 1 }]);
    for (const sql of ["DELETE FROM price_current", "INSERT INTO x VALUES (1)", "SELECT 1; DROP TABLE x", "  update x set y = 1", "PRAGMA writable_schema = 1"]) {
      await assert.rejects(io.query(sql, []), /only a single SELECT/);
    }
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.redirect, "error");
  } finally {
    globalThis.fetch = real;
  }
});

test("usage errors name the problem without printing any credential", () => {
  const env = { GDA_API_KEY: "gda_live_secretkey", CLOUDFLARE_API_TOKEN: "secrettoken", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) };
  assert.deepEqual(parseArguments(["--sha", SHA], env).regions, ["gb", "de"]);
  assert.equal(parseArguments(["--sha", SHA, "--floor", "0.5", "--regions", "de"], env).floor, 0.5);
  for (const [argv, pattern] of [
    [[], /--sha/],
    [["--sha", "abc"], /--sha/],
    [["--sha", SHA, "--floor", "0"], /--floor/],
    [["--sha", SHA, "--floor", "1.5"], /--floor/],
    [["--sha", SHA, "--regions", "us"], /--regions/],
    [["--sha", SHA, "--regions", "de,de"], /--regions/],
    [["--sha", SHA, "--origin", "http://x.test"], /https/],
    [["--sha", SHA, "--bogus", "1"], /unknown/],
    [["--sha", SHA, "--floor"], /incomplete/],
  ]) {
    assert.throws(() => parseArguments(argv, env), pattern, argv.join(" "));
  }
  assert.throws(() => parseArguments(["--sha", SHA], { ...env, GDA_API_KEY: "gda_test_x" }), /gda_live_/);
  assert.throws(() => parseArguments(["--sha", SHA], { ...env, CLOUDFLARE_API_TOKEN: "" }), /CLOUDFLARE_API_TOKEN/);
  const run = spawnSync(process.execPath, [script, "--sha", "nope"], { encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--sha must be/);
  assert.equal(`${run.stdout}${run.stderr}`.includes("secret"), false);
});
