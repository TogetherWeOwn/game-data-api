import assert from "node:assert/strict";
import test from "node:test";
import {
  evenSample,
  readChangeDetect,
  storeRow,
  summarizeConfirmations,
  summarizeValidators,
  unrankedStores,
  worstStores,
} from "./read-change-detect.mjs";

const account = "a".repeat(32);
const env = { CF_ACCOUNT_ID: account, CF_R2_TOKEN: "r2-read" };
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/game-data-api-production-data`;
const now = Date.parse("2026-12-05T12:00:00Z");

const validatorObject = (size, extra = {}) => ({
  size,
  custom_metadata: { fetchedAt: String(now - 3_600_000), ...extra },
});
const confirmation = (extra = {}) => ({
  store: "steam",
  region: "us",
  fetchStep: "direct",
  productIds: ["1"],
  ...extra,
});

test("a confirmation without notModifiedReads is unknown, not zero", () => {
  const summary = summarizeConfirmations([
    confirmation(),
    confirmation({ notModifiedReads: 0 }),
    confirmation({ notModifiedReads: 2 }),
  ]);
  assert.deepEqual(
    {
      known: summary.known,
      unknown: summary.unknown,
      notModified: summary.notModified,
    },
    { known: 2, unknown: 1, notModified: 2 },
  );
  const old = storeRow(
    "2026-12-04",
    "steam",
    summarizeConfirmations([confirmation(), confirmation()]),
    summarizeValidators([validatorObject(10, { modified: "x" })], now),
    null,
    1,
  );
  assert.equal(old.firstReadSample.notModifiedReads, null);
  assert.equal(old.notModifiedReads, null);
  assert.equal(old.label, "304_count_unknown");
});

test("only the status counters measure the 304 share and bytes avoided", () => {
  const validators = summarizeValidators(
    [
      validatorObject(100, { etag: 'W/"a"' }),
      validatorObject(300, { etag: 'W/"b"' }),
      validatorObject(200, { etag: 'W/"c"' }),
    ],
    now,
  );
  const row = storeRow(
    "2026-12-05",
    "planetplay",
    summarizeConfirmations([confirmation({ notModifiedReads: 0 })]),
    validators,
    { storeCalls: 40, notModifiedReads: 10, uncountedChanges: 0 },
    20,
  );
  assert.deepEqual(
    {
      reads: row.reads,
      share: row.notModifiedShare,
      full: row.fullBodyReads,
      bytes: row.estimatedBytesAvoided,
      label: row.label,
      source: row.readsSource,
    },
    {
      reads: 40,
      share: 0.25,
      full: 30,
      bytes: 2000,
      label: "measured",
      source: "status",
    },
  );
  for (const statusRow of [
    { storeCalls: 40, uncountedChanges: 0 },
    { storeCalls: 40, notModifiedReads: null, uncountedChanges: 0 },
    { storeCalls: 4, notModifiedReads: 9, uncountedChanges: 0 },
  ]) {
    const unknown = storeRow(
      "2026-12-05",
      "planetplay",
      summarizeConfirmations([]),
      validators,
      statusRow,
      20,
    );
    assert.equal(unknown.notModifiedReads, null);
    assert.equal(unknown.estimatedBytesAvoided, null);
    assert.equal(unknown.label, "304_count_unknown");
  }
});

test("labels a store with no validators, a home-line store and a zero-304 store", () => {
  const none = storeRow(
    "d",
    "xbox",
    summarizeConfirmations([confirmation({ notModifiedReads: 0 })]),
    summarizeValidators([], now),
    { storeCalls: 50, notModifiedReads: 0, uncountedChanges: 0 },
    20,
  );
  assert.equal(none.label, "no_validators_returned");
  const home = storeRow(
    "d",
    "gog",
    summarizeConfirmations([confirmation({ fetchStep: "home_proxy", notModifiedReads: 0 })]),
    summarizeValidators([], now),
    null,
    1,
  );
  assert.equal(home.label, "home_line_no_conditional_get");
  const zero = storeRow(
    "d",
    "planetplay",
    summarizeConfirmations([]),
    summarizeValidators([validatorObject(5, { etag: 'W/"x"' })], now),
    { storeCalls: 50, notModifiedReads: 0, uncountedChanges: 0 },
    20,
  );
  assert.equal(zero.label, "zero_304");
  assert.equal(
    storeRow("d", "zoom", summarizeConfirmations([]), summarizeValidators([], now), null, 20).label,
    "no_direct_reads",
  );
});

test("ranks the stores with the most full-body reads and no 304, ignoring thin stores", () => {
  const validators = summarizeValidators([validatorObject(5, { etag: 'W/"x"' })], now);
  const row = (store, storeCalls, notModifiedReads) =>
    storeRow(
      "d",
      store,
      summarizeConfirmations([]),
      validators,
      { storeCalls, notModifiedReads, uncountedChanges: 0 },
      20,
    );
  const ranked = worstStores([
    row("a", 30, 0),
    row("b", 500, 0),
    row("c", 900, 3),
    row("d", 19, 0),
    row("e", 200, 0),
    row("f", 100, 0),
  ]);
  assert.deepEqual(
    ranked.map(({ store, fullBodyReads }) => [store, fullBodyReads]),
    [
      ["b", 500],
      ["e", 200],
      ["f", 100],
    ],
  );
});

const etag = () => summarizeValidators([validatorObject(1000, { etag: 'W/"x"' })], now);
const firstReads = (total, notModifiedReads = 0) =>
  summarizeConfirmations(
    Array.from({ length: total }, (_, index) =>
      confirmation({ notModifiedReads: index === 0 ? notModifiedReads : 0 }),
    ),
  );
const counted = (store, statusRow, { confirmations = firstReads(0), archivedChanges } = {}) =>
  storeRow("d", store, confirmations, etag(), statusRow, 20, archivedChanges);

test("lost or unproven counters give lower bounds, never totals, shares, savings or a zero-304 claim", () => {
  const status = (storeCalls, notModifiedReads, uncountedChanges) => ({
    storeCalls,
    notModifiedReads,
    changes: 2,
    uncountedChanges,
  });
  for (const [name, statusRow, options, label, atLeast, meetsMinReads] of [
    ["every counter lost", status(0, 0, 8), {}, "incomplete", [0, 0], null],
    ["some lost, no 304 seen", status(40, 0, 8), {}, "incomplete", [40, 0], true],
    ["some lost, 304s seen", status(40, 5, 8), {}, "incomplete", [40, 5], true],
    ["counters still arriving", status(60, 4, 5), {}, "incomplete", [60, 4], true],
    ["unreadable gap", status(40, 0, "8"), {}, "incomplete", [40, 0], true],
    [
      "more first reads than calls",
      status(5, 0, null),
      { confirmations: firstReads(30) },
      "incomplete",
      [30, 0],
      true,
    ],
    [
      "more first-read 304s than counted",
      status(40, 0, 0),
      { confirmations: firstReads(9, 2) },
      "incomplete",
      [40, 2],
      true,
    ],
    ["null, not shown compared", status(40, 0, null), {}, "unverified", [40, 0], true],
    [
      "null, more changes archived than counted",
      status(40, 0, null),
      { archivedChanges: 10 },
      "incomplete",
      [40, 0],
      true,
    ],
    ["field absent", status(40, 0), { archivedChanges: 2 }, "unverified", [40, 0], true],
  ]) {
    const row = counted("epic", statusRow, options);
    assert.deepEqual(
      [row.label, row.atLeast, row.meetsMinReads],
      [`counters_${label}`, { reads: atLeast[0], notModifiedReads: atLeast[1] }, meetsMinReads],
      name,
    );
    for (const field of [
      "reads",
      "notModifiedReads",
      "notModifiedShare",
      "fullBodyReads",
      "estimatedBytesAvoided",
    ])
      assert.equal(row[field], null, `${name}: ${field}`);
    assert.deepEqual(worstStores([row]), [], name);
  }
});

test("counters that match the archive keep their totals and say what showed it", () => {
  for (const [uncountedChanges, archivedChanges, counters] of [
    [0, null, "reconciled"],
    [null, 3, "no_gap_recorded"],
  ]) {
    const status = { storeCalls: 60, changes: 3, uncountedChanges };
    const hits = counted("gmg", { ...status, notModifiedReads: 15 }, { archivedChanges });
    assert.deepEqual(
      [hits.label, hits.counters, hits.reads, hits.notModifiedShare, hits.estimatedBytesAvoided],
      ["measured", counters, 60, 0.25, 15_000],
    );
    const none = counted("steam", { ...status, notModifiedReads: 0 }, { archivedChanges });
    assert.deepEqual([none.label, none.fullBodyReads, none.atLeast], ["zero_304", 60, null]);
  }
});

test("a mixed report ranks only complete counters and lists the stores it cannot place", () => {
  const rows = [
    counted(
      "steam",
      { storeCalls: 30, notModifiedReads: 0, changes: 3, uncountedChanges: null },
      { archivedChanges: 3 },
    ),
    counted("zoom", { storeCalls: 900, notModifiedReads: 0, changes: 3, uncountedChanges: null }),
    counted("gmg", { storeCalls: 900, notModifiedReads: 0, changes: 3 }),
    counted("fanatical", {
      storeCalls: 80,
      notModifiedReads: 0,
      uncountedChanges: 0,
    }),
    counted(
      "planetplay",
      { storeCalls: 400, notModifiedReads: 0, uncountedChanges: 8 },
      { confirmations: firstReads(50) },
    ),
    counted("humble", {
      storeCalls: 400,
      notModifiedReads: 5,
      uncountedChanges: 8,
    }),
    counted("ea", null, { confirmations: firstReads(70) }),
  ];
  assert.deepEqual(
    worstStores(rows).map(({ store, fullBodyReads }) => [store, fullBodyReads]),
    [
      ["fanatical", 80],
      ["steam", 30],
    ],
  );
  assert.deepEqual(
    unrankedStores(rows).map(({ store }) => store),
    ["zoom", "gmg", "planetplay", "ea"],
  );
});

test("first reads and an empty validator listing never rank a store, but a 304 they show counts", () => {
  const none = summarizeValidators([], now);
  const home = summarizeConfirmations(
    Array.from({ length: 90 }, () =>
      confirmation({ fetchStep: "home_proxy", notModifiedReads: 0 }),
    ),
  );
  const rows = [
    storeRow("d", "ea", firstReads(70), none, null, 20),
    counted("epic", null, { confirmations: home }),
    counted("steam", null, { confirmations: firstReads(80) }),
    counted("gmg", null, { confirmations: firstReads(85, 1) }),
  ];
  assert.deepEqual(worstStores(rows), []);
  assert.deepEqual(
    unrankedStores(rows).map(({ store, label }) => [store, label]),
    [
      ["ea", "no_validators_returned"],
      ["epic", "home_line_no_conditional_get"],
      ["steam", "304_count_unknown"],
    ],
  );
});

test("the home-line and no-validator labels need every record and give way to a 304", () => {
  const none = summarizeValidators([], now);
  const home = (extra) => confirmation({ fetchStep: "home_proxy", notModifiedReads: 0, ...extra });
  const label = (records, { listed = records.length, validators = etag(), status = null } = {}) =>
    storeRow("d", "epic", { ...summarizeConfirmations(records), listed }, validators, status, 1)
      .label;
  const hits = { storeCalls: 60, notModifiedReads: 15, uncountedChanges: 0 };
  for (const [name, actual, expected] of [
    ["every record on the home line", label([home(), home()]), "home_line_no_conditional_get"],
    [
      "a home-line record without a 304 count",
      label([home(), home({ notModifiedReads: undefined })]),
      "home_line_no_conditional_get",
    ],
    ["a partial sample", label([home()], { listed: 2 }), "304_count_unknown"],
    ["an unknown step", label([home(), home({ fetchStep: undefined })]), "304_count_unknown"],
    ["mixed steps", label([home(), home({ fetchStep: "direct" })]), "304_count_unknown"],
    ["home line, 304s counted", label([home()], { status: hits }), "measured"],
    ["no validators now, 304s counted", label([], { validators: none, status: hits }), "measured"],
    [
      "no validators now, a 304 in a first read",
      label([home({ fetchStep: "direct", notModifiedReads: 1 })], { validators: none }),
      "304_count_unknown",
    ],
  ])
    assert.equal(actual, expected, name);
  const unusable = counted(
    "gmg",
    { storeCalls: 60, notModifiedReads: 61, uncountedChanges: 0 },
    { confirmations: firstReads(30, 1) },
  );
  assert.deepEqual(unusable.atLeast, { reads: 60, notModifiedReads: 1 });
  assert.deepEqual(unrankedStores([unusable]), []);
});

test("reads the day's confirmations and validators from R2 with paging, without writing", async () => {
  const keys = [
    "history/steam/2026/12/05/confirmations/us/a.json",
    "history/steam/2026/12/05/confirmations/us/b.json",
  ];
  const bodies = new Map([
    [keys[0], confirmation({ notModifiedReads: 1 })],
    [keys[1], confirmation()],
  ]);
  const seen = [];
  const marker = "history/steam/2026/12/05/_complete.json";
  bodies.set(marker, { store: "steam", day: "2026-12-05", parts: 1, rows: 3 });
  const request = async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.method, undefined);
    assert.equal(options.headers.Authorization, "Bearer r2-read");
    seen.push(url);
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/objects")) {
      const prefix = searchParams.get("prefix");
      if (prefix === "history/")
        return Response.json({
          success: true,
          result: [],
          result_info: { delimited: ["history/_complete/", "history/steam/"] },
        });
      if (prefix.endsWith("/confirmations/")) {
        return searchParams.get("cursor") === null
          ? Response.json({
              success: true,
              result: [{ key: keys[0] }],
              result_info: { is_truncated: true, cursor: "next" },
            })
          : Response.json({
              success: true,
              result: [{ key: keys[1] }],
              result_info: { is_truncated: false },
            });
      }
      if (prefix === marker)
        return Response.json({
          success: true,
          result: [{ key: marker, last_modified: "2026-12-06T01:00:00.000Z" }],
        });
      assert.equal(prefix, "raw/validators/v1/steam/");
      return Response.json({
        success: true,
        result: [
          {
            size: 16_000,
            custom_metadata: {
              fetchedAt: String(Date.now() - 7_200_000),
              modified: "Sat, 05 Dec 2026 10:00:00 GMT",
            },
          },
        ],
      });
    }
    return Response.json(
      bodies.get(
        decodeURIComponent(pathname.slice(pathname.indexOf("/objects/") + "/objects/".length)),
      ),
    );
  };
  const report = await readChangeDetect(["production", "2026-12-05"], env, request, async () => "");
  assert.equal(report.stores.length, 1);
  const [steam] = report.stores;
  assert.equal(steam.store, "steam");
  assert.deepEqual(
    {
      confirmations: steam.firstReadSample.confirmations,
      known: steam.firstReadSample.withKnown304Count,
      unknown: steam.firstReadSample.withUnknown304Count,
    },
    { confirmations: 2, known: 1, unknown: 1 },
  );
  assert.equal(steam.validators.withLastModified, 1);
  const labelWith = async (newestSuccess, counters) => {
    const row = { day: "2026-12-05", store: "steam", storeCalls: 40, notModifiedReads: 4 };
    const { stores } = await readChangeDetect(
      ["production", "2026-12-05", "--status", "status.json"],
      env,
      request,
      async () =>
        JSON.stringify({
          days: [{ ...row, changes: 3, ...counters }],
          freshness: [{ newestSuccess }],
        }),
    );
    return stores[0].label;
  };
  const before = "2026-12-06T00:59:00.000Z";
  const after = "2026-12-06T01:01:00.000Z";
  for (const [newestSuccess, counters, label] of [
    [before, { uncountedChanges: null }, "counters_unverified"],
    [null, { uncountedChanges: null }, "counters_unverified"],
    [after, {}, "counters_unverified"],
    [after, { uncountedChanges: null, changes: 2 }, "counters_incomplete"],
    [after, { uncountedChanges: null }, "measured"],
    [null, { uncountedChanges: 0 }, "measured"],
  ])
    assert.equal(await labelWith(newestSuccess, counters), label);
  assert.ok(seen.every((url) => url.startsWith(base)));
});

test("rejects bad arguments and a missing token", async () => {
  await assert.rejects(readChangeDetect(["production", "2026-13-40"], env), /Usage/);
  await assert.rejects(readChangeDetect(["prod", "2026-12-05"], env), /Usage/);
  await assert.rejects(readChangeDetect(["production", "2026-12-05"], {}), /CF_R2_TOKEN/);
  await assert.rejects(
    readChangeDetect(["production", "2026-12-05", "--bogus", "1"], env),
    /Unknown option/,
  );
});

test("samples a large store evenly and reports how many records it listed", () => {
  const items = Array.from({ length: 1000 }, (_, index) => index);
  const picked = evenSample(items, 4);
  assert.deepEqual(picked, [0, 250, 500, 750]);
  assert.equal(evenSample(items, 1000), items);
});
