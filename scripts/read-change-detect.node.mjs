import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  evenSample,
  readChangeDetect,
  storeRow,
  summarizeConfirmations,
  summarizeValidators,
  unrankedStores,
} from "./read-change-detect.mjs";

const DAY = "2026-12-07";
const FIRST_304_DAY = "2026-12-06";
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

const assertNothingExact = (row, name = row.store) =>
  assert.deepEqual(
    [
      row.reads,
      row.notModifiedReads,
      row.notModifiedShare,
      row.fullBodyReads,
      row.estimatedBytesAvoided,
    ],
    [null, null, null, null, null],
    name,
  );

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

test("status counters give lower bounds, never a total, share or bytes avoided", () => {
  const validators = summarizeValidators(
    [
      validatorObject(100, { etag: 'W/"a"' }),
      validatorObject(300, { etag: 'W/"b"' }),
      validatorObject(200, { etag: 'W/"c"' }),
    ],
    now,
  );
  const row = storeRow(
    DAY,
    "planetplay",
    summarizeConfirmations([confirmation({ notModifiedReads: 0 })]),
    validators,
    { storeCalls: 40, notModifiedReads: 10, uncountedChanges: 0, failures: 0 },
    20,
    null,
    FIRST_304_DAY,
  );
  assertNothingExact(row);
  assert.deepEqual(
    [row.label, row.readsSource, row.atLeast],
    ["304_count_unknown", "status", { reads: 40, notModifiedReads: 10 }],
  );
  for (const statusRow of [
    { storeCalls: 40, uncountedChanges: 0, failures: 0 },
    { storeCalls: 40, notModifiedReads: null, uncountedChanges: 0, failures: 0 },
    { storeCalls: 4, notModifiedReads: 9, uncountedChanges: 0, failures: 0 },
  ]) {
    const unknown = storeRow(
      DAY,
      "planetplay",
      summarizeConfirmations([]),
      validators,
      statusRow,
      20,
      null,
      FIRST_304_DAY,
    );
    assertNothingExact(unknown);
    assert.equal(unknown.atLeast.notModifiedReads, null);
    assert.equal(unknown.label, "304_count_unknown");
  }
});

test("labels a store with no validators, a home-line store and a store with no 304 on record", () => {
  const none = storeRow(
    DAY,
    "xbox",
    summarizeConfirmations([confirmation({ notModifiedReads: 0 })]),
    summarizeValidators([], now),
    { storeCalls: 50, notModifiedReads: 0, uncountedChanges: 0, failures: 0 },
    20,
    null,
    FIRST_304_DAY,
  );
  assert.equal(none.label, "no_validators_returned");
  const home = storeRow(
    DAY,
    "gog",
    summarizeConfirmations([confirmation({ fetchStep: "home_proxy", notModifiedReads: 0 })]),
    summarizeValidators([], now),
    null,
    1,
  );
  assert.equal(home.label, "home_line_no_conditional_get");
  const zero = storeRow(
    DAY,
    "planetplay",
    summarizeConfirmations([]),
    summarizeValidators([validatorObject(5, { etag: 'W/"x"' })], now),
    { storeCalls: 50, notModifiedReads: 0, uncountedChanges: 0, failures: 0 },
    20,
    null,
    FIRST_304_DAY,
  );
  assert.deepEqual(
    [zero.label, zero.atLeast],
    ["304_count_unknown", { reads: 50, notModifiedReads: 0 }],
  );
  assert.equal(
    storeRow(DAY, "zoom", summarizeConfirmations([]), summarizeValidators([], now), null, 20).label,
    "no_reads_recorded",
  );
});

const etag = () => summarizeValidators([validatorObject(1000, { etag: 'W/"x"' })], now);
const firstReads = (total, notModifiedReads = 0) =>
  summarizeConfirmations(
    Array.from({ length: total }, (_, index) =>
      confirmation({ notModifiedReads: index === 0 ? notModifiedReads : 0 }),
    ),
  );
const counted = (
  store,
  statusRow,
  { confirmations = firstReads(0), archivedChanges, day = DAY, first304Day = FIRST_304_DAY } = {},
) =>
  storeRow(
    day,
    store,
    confirmations,
    etag(),
    statusRow && { failures: 0, ...statusRow },
    20,
    archivedChanges,
    first304Day,
  );

test("lost or unproven counters give lower bounds, never totals, shares or savings", () => {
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
    assertNothingExact(row, name);
  }
});

test("counters that match the archive are still lower bounds", () => {
  // An attempt that fails before its counter write and changes no price leaves these same inputs.
  for (const [uncountedChanges, archivedChanges, counters] of [
    [0, null, "reconciled"],
    [null, 3, "no_gap_recorded"],
  ])
    for (const notModifiedReads of [0, 15]) {
      const row = counted(
        "gmg",
        { storeCalls: 60, changes: 3, uncountedChanges, notModifiedReads },
        { archivedChanges },
      );
      assertNothingExact(row);
      assert.deepEqual(
        [row.label, row.counters, row.atLeast, row.meetsMinReads],
        ["304_count_unknown", counters, { reads: 60, notModifiedReads }, true],
      );
    }
});

test("a mixed report lists every store with no 304 on record, whatever its counters", () => {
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
    unrankedStores(rows).map(({ store }) => store),
    ["steam", "zoom", "gmg", "fanatical", "planetplay", "ea"],
  );
});

test("a store leaves the list only for a 304 its first reads show", () => {
  const none = summarizeValidators([], now);
  const home = summarizeConfirmations(
    Array.from({ length: 90 }, () =>
      confirmation({ fetchStep: "home_proxy", notModifiedReads: 0 }),
    ),
  );
  const rows = [
    storeRow(DAY, "ea", firstReads(70), none, null, 20),
    counted("epic", null, { confirmations: home }),
    counted("steam", null, { confirmations: firstReads(80) }),
    counted("gmg", null, { confirmations: firstReads(85, 1) }),
  ];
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
    storeRow(
      DAY,
      "epic",
      { ...summarizeConfirmations(records), listed },
      validators,
      status,
      1,
      null,
      FIRST_304_DAY,
    ).label;
  const hits = { storeCalls: 60, notModifiedReads: 15, uncountedChanges: 0, failures: 0 };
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
    ["home line, 304s counted", label([home()], { status: hits }), "304_count_unknown"],
    [
      "no validators now, 304s counted",
      label([], { validators: none, status: hits }),
      "304_count_unknown",
    ],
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

test("a known loss or an unchecked comparison is the label, whatever else the row shows", () => {
  const none = summarizeValidators([], now);
  const home = summarizeConfirmations([
    confirmation({ fetchStep: "home_proxy", notModifiedReads: 0 }),
  ]);
  const gaps = [
    [{ uncountedChanges: 8 }, null, "counters_incomplete"],
    [{ uncountedChanges: null }, 4, "counters_incomplete"],
    [{}, null, "counters_unverified"],
    [{ uncountedChanges: null }, null, "counters_unverified"],
    [{ uncountedChanges: 0 }, null, null],
    [{ uncountedChanges: null }, 3, null],
  ];
  for (const [store, storeCalls, confirmations, validators, structural] of [
    ["no-validators", 40, firstReads(1), none, "no_validators_returned"],
    ["all-home", 40, home, etag(), "home_line_no_conditional_get"],
    ["no-reads", 0, firstReads(0), etag(), "no_reads_recorded"],
    ["no-reads-or-validators", 0, firstReads(0), none, "no_reads_recorded"],
  ])
    for (const [gap, archivedChanges, warning] of gaps) {
      const row = (notModifiedReads) =>
        storeRow(
          DAY,
          store,
          confirmations,
          validators,
          { storeCalls, notModifiedReads, changes: 3, failures: 0, ...gap },
          20,
          archivedChanges,
          FIRST_304_DAY,
        );
      const name = `${store} ${JSON.stringify(gap)} ${archivedChanges}`;
      const unseen = row(0);
      assert.equal(unseen.label, warning ?? structural, name);
      assert.deepEqual(
        unrankedStores([unseen]).map(({ label }) => label),
        [warning ?? structural],
        name,
      );
      if (storeCalls === 0) continue;
      const seen = row(5);
      assert.equal(seen.label, warning ?? "304_count_unknown", name);
      assert.deepEqual(unrankedStores([seen]), [], name);
    }
});

test("lists only stores with history in R2, and names the others in the status file without reading them", async () => {
  const prefixes = [];
  const request = async (url) => {
    const prefix = new URL(url).searchParams.get("prefix");
    prefixes.push(prefix);
    return Response.json({
      success: true,
      result: [],
      result_info: { delimited: prefix === "history/" ? ["history/steam/"] : [] },
    });
  };
  const day = (store, extra) => ({
    day: DAY,
    store,
    storeCalls: 30,
    uncountedChanges: 0,
    ...extra,
  });
  const read = (...days) =>
    readChangeDetect(["production", DAY, "--status", "status.json"], env, request, async () =>
      JSON.stringify({ days }),
    );
  const report = await read(
    day("steam"),
    day("status-only", { uncountedChanges: null }),
    day("other-day", { day: "2026-12-06" }),
  );
  const listed = ({ store }) => store;
  assert.deepEqual(
    [report.stores.map(listed), report.notRanked.map(listed)],
    [["steam"], ["steam"]],
  );
  assert.match(report.storesNote, /not listed: status-only$/);
  const withStatusOnly = prefixes.splice(0);
  assert.match((await read(day("steam"))).storesNote, /not listed: none$/);
  assert.deepEqual(withStatusOnly, prefixes);
});

test("an unreadable archive marker stops the report, and a missing or malformed one proves nothing", async () => {
  const marker = "history/steam/2026/12/07/_complete.json";
  const read = (list, body) =>
    readChangeDetect(
      ["production", DAY, "--status", "status.json"],
      env,
      async (url) => {
        const { pathname, searchParams } = new URL(url);
        if (!pathname.endsWith("/objects")) return body();
        const prefix = searchParams.get("prefix");
        if (prefix === marker) return list();
        return Response.json({
          success: true,
          result: [],
          result_info: { delimited: prefix === "history/" ? ["history/steam/"] : [] },
        });
      },
      async () =>
        JSON.stringify({
          days: [{ day: DAY, store: "steam", storeCalls: 30, changes: 3, uncountedChanges: null }],
          freshness: [{ newestSuccess: "2026-12-08T01:01:00.000Z" }],
        }),
    );
  const found =
    (...result) =>
    () =>
      Response.json({ success: true, result });
  const archived = found({ key: marker, last_modified: "2026-12-08T01:00:00.000Z" });
  const denied = () => new Response(null, { status: 403 });
  await assert.rejects(read(denied, denied), /R2 HTTP 403/);
  await assert.rejects(
    read(() => Response.json({ success: false }), denied),
    /R2 list failed/,
  );
  await assert.rejects(read(archived, denied), /R2 HTTP 403/);
  for (const [list, rows] of [
    [found(), 3],
    [archived, undefined],
    [archived, "3"],
  ]) {
    const { stores } = await read(list, () => Response.json({ rows }));
    assert.equal(stores[0].label, "counters_unverified");
  }
});

test("only a day that counted 304s from start to end shows that none was recorded", () => {
  const evidence = [
    [{ uncountedChanges: 0 }, {}],
    [{ uncountedChanges: null }, { archivedChanges: 3 }],
  ];
  for (const [gap, archive] of evidence) {
    const row = (store, notModifiedReads, options) =>
      counted(
        store,
        { storeCalls: 60, changes: 3, notModifiedReads, ...gap },
        { ...archive, ...options },
      );
    const before = row("before", 0, { day: "2026-12-01" });
    const partial = row("partial", 0, { day: "2026-12-05" });
    const partialHits = row("partial-hits", 15, { day: "2026-12-05" });
    const sampled = row("sampled", 0, { day: "2026-12-05", confirmations: firstReads(30, 2) });
    const noEvidence = row("no-evidence", 0, { first304Day: null });
    const none = row("none", 0, { day: FIRST_304_DAY });
    const hits = row("hits", 15, { day: FIRST_304_DAY });
    for (const [unknown, atLeast] of [
      [before, null],
      [partial, null],
      [partialHits, 15],
      [sampled, 2],
      [noEvidence, null],
      [none, 0],
      [hits, 15],
    ]) {
      assertNothingExact(unknown);
      assert.deepEqual(
        [unknown.label, unknown.atLeast],
        ["304_count_unknown", { reads: 60, notModifiedReads: atLeast }],
        unknown.store,
      );
    }
    assert.deepEqual(
      unrankedStores([before, partial, partialHits, sampled, noEvidence, none, hits]).map(
        ({ store }) => store,
      ),
      ["before", "partial", "no-evidence", "none"],
    );
  }
});

test("a row shows the recorded failures, and keeps its lower bound", () => {
  for (const [gap, archive] of [
    [{ uncountedChanges: 0 }, {}],
    [{ uncountedChanges: null }, { archivedChanges: 3 }],
  ]) {
    const row = (store, notModifiedReads, failures, confirmations) =>
      counted(
        store,
        { storeCalls: 60, changes: 3, notModifiedReads, failures, ...gap },
        { ...archive, confirmations },
      );
    const failed = row("failed", 0, 1);
    const failedHits = row("failed-hits", 2, 1);
    const sampled = row("sampled", 3, 1, firstReads(30, 2));
    const absent = row("absent", 0, undefined);
    const absentHits = row("absent-hits", 2, undefined);
    const unreadable = row("unreadable", 0, "0");
    for (const [unproven, failures, atLeast] of [
      [failed, 1, 0],
      [failedHits, 1, 2],
      [sampled, 1, 3],
      [absent, null, 0],
      [absentHits, null, 2],
      [unreadable, null, 0],
    ]) {
      assertNothingExact(unproven);
      assert.deepEqual(
        [unproven.label, unproven.failures, unproven.atLeast],
        ["304_count_unknown", failures, { reads: 60, notModifiedReads: atLeast }],
        unproven.store,
      );
    }
  }
});

test("the report never ranks, and shows a recorded zero only from the first full day per environment", async () => {
  for (const target of ["production", "staging"])
    for (const [day, recorded] of [
      ["2026-12-01", null],
      ["2026-12-05", null],
      ["2026-12-06", 0],
    ]) {
      const request = async (url) => {
        const prefix = new URL(url).searchParams.get("prefix");
        return Response.json({
          success: true,
          result: prefix.startsWith("raw/") ? [validatorObject(5, { etag: 'W/"x"' })] : [],
          result_info: { delimited: prefix === "history/" ? ["history/steam/"] : [] },
        });
      };
      const status = {
        days: [
          {
            day,
            store: "steam",
            storeCalls: 25,
            notModifiedReads: 0,
            uncountedChanges: 0,
            failures: 0,
          },
        ],
      };
      for (const [threshold, meetsMinReads] of [
        [[], true],
        [["--min-reads", "25"], true],
        [["--min-reads", "26"], null],
      ]) {
        const report = await readChangeDetect(
          [target, day, "--status", "status.json", ...threshold],
          env,
          request,
          async () => JSON.stringify(status),
        );
        assert.deepEqual([report.first304Day, report.worstThree], [FIRST_304_DAY, []]);
        assert.deepEqual(
          report.notRanked,
          [
            {
              store: "steam",
              label: "304_count_unknown",
              counters: "reconciled",
              meetsMinReads,
              atLeast: { reads: 25, notModifiedReads: recorded },
            },
          ],
          `${target} ${day} ${threshold}`,
        );
      }
    }
});

test("reads the day's confirmations and validators from R2 with paging, without writing", async () => {
  const keys = [
    "history/steam/2026/12/07/confirmations/us/a.json",
    "history/steam/2026/12/07/confirmations/us/b.json",
  ];
  const bodies = new Map([
    [keys[0], confirmation({ notModifiedReads: 1 })],
    [keys[1], confirmation()],
  ]);
  const seen = [];
  const marker = "history/steam/2026/12/07/_complete.json";
  bodies.set(marker, { store: "steam", day: "2026-12-07", parts: 1, rows: 3 });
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
          result: [{ key: marker, last_modified: "2026-12-08T01:00:00.000Z" }],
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
    const key = decodeURIComponent(
      pathname.slice(pathname.indexOf("/objects/") + "/objects/".length),
    );
    const text = JSON.stringify(bodies.get(key));
    // Newer confirmations are stored as gzip, older ones as plain text.
    return new Response(key === keys[0] ? gzipSync(text) : text);
  };
  const report = await readChangeDetect(["production", "2026-12-07"], env, request, async () => "");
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
    const row = {
      day: "2026-12-07",
      store: "steam",
      storeCalls: 40,
      notModifiedReads: 4,
      failures: 0,
    };
    const { stores } = await readChangeDetect(
      ["production", "2026-12-07", "--status", "status.json"],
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
  const before = "2026-12-08T00:59:00.000Z";
  const after = "2026-12-08T01:01:00.000Z";
  for (const [newestSuccess, counters, label] of [
    [before, { uncountedChanges: null }, "counters_unverified"],
    [null, { uncountedChanges: null }, "counters_unverified"],
    [after, {}, "counters_unverified"],
    [after, { uncountedChanges: null, changes: 2 }, "counters_incomplete"],
    [after, { uncountedChanges: null }, "304_count_unknown"],
    [null, { uncountedChanges: 0 }, "304_count_unknown"],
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
