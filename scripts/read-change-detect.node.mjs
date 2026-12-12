import assert from "node:assert/strict";
import test from "node:test";
import {
  evenSample,
  readChangeDetect,
  storeRow,
  summarizeConfirmations,
  summarizeValidators,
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
    { known: summary.known, unknown: summary.unknown, notModified: summary.notModified },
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
    { storeCalls: 40, notModifiedReads: 10 },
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
    { reads: 40, share: 0.25, full: 30, bytes: 2000, label: "measured", source: "status" },
  );
  for (const statusRow of [
    { storeCalls: 40 },
    { storeCalls: 40, notModifiedReads: null },
    { storeCalls: 4, notModifiedReads: 9 },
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
    { storeCalls: 50, notModifiedReads: 0 },
    20,
  );
  assert.equal(none.label, "no_validators_returned");
  const home = storeRow(
    "d",
    "gog",
    summarizeConfirmations([confirmation({ fetchStep: "home", notModifiedReads: 0 })]),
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
    { storeCalls: 50, notModifiedReads: 0 },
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
      { storeCalls, notModifiedReads },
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
