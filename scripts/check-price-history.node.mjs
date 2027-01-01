import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import examples from "../test/fixtures/two/examples.json" with { type: "json" };
import { checkHistory, rebuild } from "./check-price-history.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`../test/fixtures/two/price-${name}.json`, import.meta.url), "utf8"),
  );
const exports = () => fixture("exports");
const labels = () => fixture("labels");
const start = "2026-12-01T00:00:00.000Z";
const midnight = "2026-12-02T00:00:00.000Z";
const end = "2026-12-03T00:00:00.000Z";

function replay(t, files, expected, exit) {
  const dir = mkdtempDisposableSync(join(tmpdir(), "price-history-"));
  t.after(() => dir.remove());
  const paths = [files, expected].map((data, i) => {
    const path = join(dir.path, `${i}.json`);
    writeFileSync(path, JSON.stringify(data));
    return path;
  });
  const script = fileURLToPath(new URL("./check-price-history.mjs", import.meta.url));
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...paths], {
    encoding: "utf8",
  });
  assert.equal(status, exit, stderr || stdout);
  return stdout.trim();
}

test("the CLI rejects inexact labels even when JSON rounding would match a price or free offer", (t) => {
  for (const [name, index, value] of [
    ["B", 1, JSON.rawJSON("1800.0000000000001")],
    ["B", 1, "1800.0000000000001"],
    ["D", 2, JSON.rawJSON("1e-400")],
    ["D", 2, "0"],
    ["B", 1, "1800"],
  ]) {
    const expected = labels();
    const row = expected.series[name][index];
    row[4] = value;
    const report = JSON.parse(replay(t, exports(), expected, 2));
    assert.deepEqual(report, { state: "invalid", compared: 0, error: "Invalid label for " + name });
  }
});

test("the CLI skips comparison for inexact or unsupported exported minor units", (t) => {
  for (const value of [
    JSON.rawJSON("2399.9999999999999"),
    JSON.rawJSON("24000000000000001E-13"),
    "2400",
    10_000_000_001,
    -1,
    null,
  ]) {
    const files = exports();
    files[0].pages[0].history.changes[0].price.initialMinor = value;
    const report = JSON.parse(replay(t, files, labels(), 3));
    assert.equal(report.state, "incomplete");
    assert.equal(report.compared, labels().series.D.length);
    assert.equal(report.uncovered[0].reason, "invalid_amount");
  }
});

test("the CLI accepts exact whole minor units including exponents, the public limit and zero", (t) => {
  const files = exports();
  const expected = labels();
  files[0].pages[0].history.changes[0].price.initialMinor = 10_000_000_000;
  expected.series.B[1][3] = JSON.rawJSON("100000000000e-1");
  expected.series.B[1][4] = JSON.rawJSON("1.8000e3");
  expected.series.D[2][4] = JSON.rawJSON("0.0e-400");
  assert.deepEqual(JSON.parse(replay(t, files, expected, 0)), {
    state: "pass",
    compared: 6,
    mismatches: [],
  });
});

test("the CLI compares signed zero equally on either side after exact validation", (t) => {
  for (const [exportToken, labelToken] of [
    ["-0", "0"],
    ["0", "-0"],
    ["-0.0e-400", "0"],
    ["0", "-0e+10"],
  ]) {
    const files = exports();
    const expected = labels();
    const price = files[1].pages[1].history.changes[0].price;
    price.initialMinor = price.finalMinor = JSON.rawJSON(exportToken);
    expected.series.D[2][3] = expected.series.D[2][4] = JSON.rawJSON(labelToken);
    assert.deepEqual(JSON.parse(replay(t, files, expected, 0)), {
      state: "pass",
      compared: 6,
      mismatches: [],
    });
  }
});

test("the CLI still rejects signed nonzero underflow, fractions and negative money", (t) => {
  for (const token of ["-1e-400", "1e-400", "-0.1", "0.1", "-1"]) {
    const files = exports();
    files[1].pages[1].history.changes[0].price.finalMinor = JSON.rawJSON(token);
    const report = JSON.parse(replay(t, files, labels(), 3));
    assert.equal(report.state, "incomplete");
    assert.equal(report.compared, 3);
    assert.equal(report.uncovered[0].reason, "invalid_amount");

    const expected = labels();
    expected.series.D[2][4] = JSON.rawJSON(token);
    assert.deepEqual(JSON.parse(replay(t, exports(), expected, 2)), {
      state: "invalid",
      compared: 0,
      error: "Invalid label for D",
    });
  }
});

function incomplete(files, expected, reason, from = start, until = midnight, cases = ["B"]) {
  const covered = Object.keys(expected.series).filter((name) => !cases.includes(name));
  assert.deepEqual(checkHistory(files, expected), {
    state: "incomplete",
    compared: covered.reduce((sum, name) => sum + expected.series[name].length, 0),
    uncovered: cases.map((name) => ({ case: name, from, until, reason })),
  });
}

test("rebuilds B and D independently by observation time, even with shuffled deliveries and pages", () => {
  const files = exports().reverse();
  for (const file of files) file.pages.reverse();
  assert.deepEqual(checkHistory(files, labels()), { state: "pass", compared: 6, mismatches: [] });
  assert.deepEqual(
    rebuild(files, labels(), "B").rows.map((r) => r[4]),
    [2400, 1800, null],
  );
  assert.deepEqual(
    rebuild(files, labels(), "D").rows.map((r) => r[4]),
    [1500, 1200, 0],
  );
});

test("a covered mismatch fails even when another series has a missing day", () => {
  const files = exports();
  files[0].pages.pop();
  const expected = labels();
  expected.series.B[1][4] = 1799;
  assert.deepEqual(checkHistory(files, expected), {
    state: "fail",
    compared: 2,
    mismatches: [
      { case: "B", index: 1, expected: expected.series.B[1], actual: labels().series.B[1] },
    ],
    uncovered: [{ case: "D", from: start, until: midnight, reason: "missing_page" }],
  });
});

test("a labeled case with no pages stays uncovered while both covered cases match", () => {
  const expected = labels();
  expected.series.C = [];
  assert.deepEqual(checkHistory(exports(), expected), {
    state: "incomplete",
    compared: 6,
    uncovered: [{ case: "C", from: start, until: end, reason: "missing_page" }],
  });
});

test("missing coverage cannot hide malformed labels", () => {
  const expected = labels();
  expected.series.C = null;
  assert.throws(() => checkHistory(exports(), expected), /Expected an array of labels/);
});

test("wrong prices, omitted labels and extra labels cannot pass on a common prefix", () => {
  for (const mutate of [
    (rows) => {
      rows[1][4] = 1799;
    },
    (rows) => rows.pop(),
    (rows) => rows.push(["2026-12-02T13:00:00.000Z", "unavailable", null, null, null, null]),
  ]) {
    const expected = labels();
    mutate(expected.series.B);
    const report = checkHistory(exports(), expected);
    assert.equal(report.state, "fail");
    assert.equal(report.mismatches.length, 1);
    assert.equal(report.mismatches[0].case, "B");
  }
});

test("a terminal cursor cannot prove a clipped prefix, even when every labeled row matches", () => {
  for (const [plan, days] of [
    ["free", 7],
    ["starter", 90],
    ["pro", 365],
  ]) {
    const files = exports();
    const expected = labels();
    const first = files[0];
    first.plan = plan;
    const at = Date.parse(start) + days * 86_400_000;
    const capture = (time) => {
      expected.asOf = first.exportedAt = first.arrivedAt = new Date(time).toISOString();
    };
    assert.equal(first.pages[1].history.next, null);
    capture(at);
    assert.equal(checkHistory(files, expected).state, "pass");
    capture(at + 1);
    incomplete(files, expected, "plan_window", start, "2026-12-01T00:00:00.001Z", ["B", "D"]);
    capture(at + 12 * 3_600_000);
    // The D response cannot include its 11:00 row once the plan floor reaches noon.
    const d = first.pages[2].history.changes;
    const excluded = d.pop();
    assert.equal(excluded.observedAt, "2026-12-01T11:00:00.000Z");
    incomplete(files, expected, "plan_window", start, "2026-12-01T12:00:00.000Z", ["B", "D"]);
    d.push(excluded);
    assert.equal(checkHistory(files, expected).uncovered.at(-1).reason, "out_of_window");
    first.plan = "business";
    assert.equal(checkHistory(files, expected).state, "pass");
  }
});

test("CLI checks the final page's retention window even when every visible price matches", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "price-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./check-price-history.mjs", import.meta.url));
  const exportsPath = join(dir, "exports.json");
  const labelsPath = join(dir, "labels.json");
  const [file] = exports();
  file.plan = "free";
  file.exportedAt = "2026-12-07T23:59:59.999Z";
  file.arrivedAt = "2026-12-08T00:00:00.001Z";
  const [first, last] = file.pages;
  file.pages = [last, first];
  first.readAt = file.exportedAt;
  const B = labels().series.B.slice(0, 2);
  const expected = { from: file.day, until: "2026-12-02", asOf: file.arrivedAt, series: { B } };
  function run(status) {
    writeFileSync(exportsPath, JSON.stringify([file]));
    writeFileSync(labelsPath, JSON.stringify(expected));
    const result = spawnSync(process.execPath, [script, exportsPath, labelsPath], {
      encoding: "utf8",
    });
    assert.equal(result.status, status, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  }

  // Both pages completed in time, even though delivery crossed the cutoff.
  last.readAt = "2026-12-08T00:00:00.000Z";
  assert.deepEqual(run(0), { state: "pass", compared: 2, mismatches: [] });
  B[0][4]--;
  assert.equal(run(1).mismatches[0].index, 0);
  B[0][4]++;

  // With a midnight snapshot aged out, limit=1 still returns noon, limit=2 returns nothing.
  const gap = { case: "B", from: start, until: "2026-12-01T00:00:00.001Z", reason: "plan_window" };
  const clipped = { state: "incomplete", compared: 0, uncovered: [gap] };
  last.readAt = file.arrivedAt;
  assert.deepEqual(run(3), clipped);
  last.readAt = "2026-12-08T00:00:00.002Z";
  assert.match(run(2).error, /Invalid page timing/);
  delete last.readAt;
  assert.deepEqual(run(3), clipped);
  first.history.changes.push(last.history.changes.pop());
  last.before = first.history.next = Date.parse(B[0][0]);
  assert.deepEqual(run(3), clipped);

  // A returned midnight row itself proves the page reached the inclusive lower bound.
  last.history.changes.push({
    observedAt: start,
    status: "no_price",
    price: null,
    saleEndsAt: null,
  });
  B.unshift([start, "no_price", null, null, null, null]);
  assert.equal(run(0).compared, 3);
});

test("a delayed delivery is indistinguishable from a missing day until it arrives", () => {
  const [delayed, onTime] = exports();
  const expected = labels();
  expected.asOf = "2026-12-03T01:59:59.999Z";
  incomplete([onTime], expected, "missing_day", start, midnight, ["B", "D"]);
  const before = checkHistory([onTime], expected);
  for (const files of [
    [delayed, onTime],
    [onTime, delayed, delayed],
  ]) {
    assert.deepEqual(checkHistory(files, expected), before);
  }
  incomplete([], expected, "missing_day", start, end, ["B", "D"]);
  incomplete([delayed], expected, "missing_day", start, end, ["B", "D"]);

  expected.asOf = delayed.arrivedAt;
  incomplete([delayed], expected, "missing_day", midnight, end, ["B", "D"]);
  const future = { ...delayed, arrivedAt: "2026-12-04T00:00:00.000Z" };
  assert.deepEqual(checkHistory([future, onTime, delayed], expected), {
    state: "pass",
    compared: 6,
    mismatches: [],
  });
  incomplete([delayed, onTime, delayed], expected, "duplicate_day", start, midnight, ["B", "D"]);
});

test("an early arrival stamp cannot make a later export available or duplicate a day", () => {
  const [first, second] = exports();
  const expected = labels();
  const later = { ...first, exportedAt: "2026-12-03T02:00:00.001Z" };
  assert.deepEqual(checkHistory([second, later], expected), checkHistory([second], expected));
  assert.deepEqual(
    checkHistory([later, second, first], expected),
    checkHistory([first, second], expected),
  );
  expected.asOf = later.exportedAt;
  assert.throws(() => checkHistory([later, second], expected), /Invalid export timing/);
});

test("requires explicit dates for delivered history", () => {
  for (const field of ["day", "exportedAt", "arrivedAt"]) {
    const files = exports();
    delete files[0][field];
    const expected =
      field === "day" ? /Expected a YYYY-MM-DD date/ : /Expected an ISO UTC timestamp/;
    assert.throws(() => checkHistory(files, labels()), expected);
  }
});

test("rebuilds the shared Steam alert without using its expected values as input", () => {
  const { gameId, store, region, productId, currency, updates } = examples.alert;
  const changes = updates.toReversed().map(({ observedAt, quote }) => ({
    observedAt,
    status: quote.status,
    saleEndsAt: null,
    price: { currency, initialMinor: quote.initialMinor, finalMinor: quote.finalMinor },
  }));
  const [file] = exports();
  file.pages = [
    {
      gameId,
      before: Date.parse(midnight),
      history: { store, productId, region, changes, next: null },
    },
  ];
  const alert = [
    ["2026-12-01T09:00:00.000Z", "priced", "USD", 2400, 2400, null],
    ["2026-12-01T12:00:00.000Z", "priced", "USD", 2400, 2000, null],
  ];
  const report = checkHistory([file], {
    ...labels(),
    until: file.exportedAt.slice(0, 10),
    series: { alert },
  });
  assert.equal(report.state, "pass");
});

test("a missing continuation leaves the prefix up to the exclusive cursor uncovered", () => {
  const files = exports();
  files[0].pages[1].history.changes = [];
  incomplete(files, labels(), "missing_page", start, "2026-12-01T12:15:00.000Z");
  files[0].pages.splice(1, 1);
  incomplete(files, labels(), "missing_page", start, "2026-12-01T12:15:00.000Z");
  files[0].pages[0].history.next++;
  incomplete(files, labels(), "invalid_cursor");
});

test("rebuild retains validated rows when the older continuation is missing", () => {
  const [file] = exports();
  const [first, second, other] = file.pages;
  const morning = "2026-12-01T09:00:00.000Z";
  const noon = "2026-12-01T12:00:00.000Z";
  const afternoon = "2026-12-01T14:00:00.000Z";
  first.history.changes[0].observedAt = afternoon;
  first.history.changes[0].saleEndsAt = null;
  second.before = first.history.next = Date.parse(afternoon);
  const older = structuredClone(second);
  older.before = second.history.next = Date.parse(noon);
  older.history.changes[0].observedAt = morning;

  const expected = labels();
  expected.until = "2026-12-02";
  expected.series.B = [
    [morning, "priced", "USD", 2400, 2400, "2026-12-01T13:00:00.000Z"],
    expected.series.B[0],
    [afternoon, "priced", "USD", 2400, 1800, null],
  ];
  expected.series.D.pop();
  const empty = { ...older, history: { ...older.history, changes: [] } };

  for (const [pages, rows, reason, until] of [
    [[second, first], expected.series.B.slice(1), "missing_page", noon],
    [[empty, second, first], expected.series.B.slice(1), "missing_page", noon],
    [[first], expected.series.B.slice(2), "missing_page", afternoon],
    [[second, older], [], "missing_page", midnight],
    [[first, second, second], [], "duplicate_page", midnight],
    [[first, second, { ...older, before: older.before - 1 }], [], "missing_page", noon],
  ]) {
    file.pages = [...pages, other];
    assert.deepEqual(rebuild([file], expected, "B"), {
      rows,
      uncovered: [{ case: "B", from: start, until, reason }],
    });
    incomplete([file], expected, reason, start, until);
  }

  file.pages = [older, second, other, first];
  expected.asOf = "2026-12-03T01:59:59.999Z";
  incomplete([file], expected, "missing_day", start, midnight, ["B", "D"]);
  expected.asOf = file.arrivedAt;
  assert.deepEqual(rebuild([file], expected, "B"), { rows: expected.series.B, uncovered: [] });
  assert.deepEqual(checkHistory([file], expected), { state: "pass", compared: 5, mismatches: [] });
});

test("a continuation must start strictly before the previous page's last observation", () => {
  const files = exports();
  const [first, second] = files[0].pages;
  const boundary = first.history.next;
  second.before = boundary - 1;
  incomplete(files, labels(), "missing_page", start, "2026-12-01T12:15:00.000Z");
  second.before = boundary;
  const change = second.history.changes[0];
  change.observedAt = new Date(boundary).toISOString();
  incomplete(files, labels(), "duplicate");
  change.observedAt = new Date(boundary + 1).toISOString();
  incomplete(files, labels(), "out_of_order");
});

test("the plan floor may end a page but cannot promise another observation", () => {
  const files = exports();
  const expected = labels();
  const first = files[0];
  first.plan = "free";
  expected.asOf = first.exportedAt = first.arrivedAt = "2026-12-08T00:00:00.000Z";
  const last = first.pages[1].history;
  last.changes[0].observedAt = expected.series.B[0][0] = start;
  assert.equal(checkHistory(files, expected).state, "pass");
  last.next = Date.parse(start);
  incomplete(files, expected, "invalid_cursor", start, "2026-12-01T12:15:00.000Z");
  first.plan = "business";
  assert.equal(checkHistory(files, expected).state, "pass");
});

test("even ignored rows from the preceding date must be inside the plan window", () => {
  const files = exports();
  const expected = labels();
  const second = files[1];
  second.plan = "free";
  expected.asOf = second.exportedAt = second.arrivedAt = "2026-12-08T12:15:00.000Z";
  incomplete(files, expected, "invalid_cursor", midnight, end);
  second.pages[0].history.next = null;
  assert.equal(checkHistory(files, expected).state, "pass");
  expected.asOf = second.exportedAt = second.arrivedAt = "2026-12-08T12:15:00.001Z";
  incomplete(files, expected, "out_of_window", midnight, end);
});

test("an empty first page with no next cursor is an unknown day", () => {
  const files = exports();
  const history = files[1].pages[0].history;
  history.changes = [];
  history.next = null;
  incomplete(files, labels(), "unknown", midnight, end);
});

const freeBoundary = "2026-12-08T00:00:00.000Z";
const beforeFreeBoundary = "2026-12-07T23:59:59.999Z";
const afterFreeBoundary = "2026-12-08T00:00:00.001Z";
const agedOut = "2026-12-09T00:00:00.000Z";
const clippedPrefix = "2026-12-01T00:00:00.001Z";

function freeBoundaryFixture() {
  const [file] = exports();
  file.plan = "free";
  file.exportedAt = beforeFreeBoundary;
  file.arrivedAt = agedOut;
  return {
    file,
    expected: { from: file.day, until: "2026-12-02", asOf: agedOut, series: { B: [] } },
  };
}

for (const [when, readAt, intervals] of [
  ["before the boundary", beforeFreeBoundary, [["unknown", start, midnight]]],
  ["at the boundary", freeBoundary, [["unknown", start, midnight]]],
  [
    "just after the boundary",
    afterFreeBoundary,
    [
      ["plan_window", start, clippedPrefix],
      ["unknown", clippedPrefix, midnight],
    ],
  ],
  ["after the full day ages out", agedOut, [["plan_window", start, midnight]]],
  ["with only a late arrival time", undefined, [["plan_window", start, midnight]]],
]) {
  test(`CLI diagnoses a terminal empty page ${when}`, (t) => {
    const { file, expected } = freeBoundaryFixture();
    const [page] = file.pages;
    page.history.changes = [];
    page.history.next = null;
    page.readAt = readAt;
    file.pages = [page];
    assert.deepEqual(JSON.parse(replay(t, [file], expected, 3)), {
      state: "incomplete",
      compared: 0,
      uncovered: intervals.map(([reason, from, until]) => ({ case: "B", from, until, reason })),
    });
  });
}

test("the rolling cutoff preserves interrupted empty and partial page diagnoses", () => {
  for (const readAt of [beforeFreeBoundary, freeBoundary, afterFreeBoundary]) {
    const { file, expected } = freeBoundaryFixture();
    const [first, continuation] = file.pages;
    file.arrivedAt = readAt;
    first.readAt = continuation.readAt = readAt;

    file.pages = [];
    incomplete([file], expected, "missing_page");

    file.pages = [first];
    const cursor = first.history.changes[0].observedAt;
    incomplete([file], expected, "missing_page", start, cursor);

    file.pages.push(continuation);
    continuation.history.changes = [];
    if (readAt === afterFreeBoundary)
      incomplete([file], expected, "plan_window", start, clippedPrefix);
    else incomplete([file], expected, "missing_page", start, cursor);

    first.history.changes = [];
    file.pages = [first];
    incomplete([file], expected, "invalid_cursor");
  }
});

test("late empty pages with an unlinked page remain uncovered", () => {
  const { file, expected } = freeBoundaryFixture();
  const [first, continuation] = file.pages;
  first.history.changes = [];
  first.history.next = null;
  first.readAt = agedOut;
  file.pages = [first, continuation];
  incomplete([file], expected, "unlinked_page");
});

test("never borrows a different title, store, edition or region", () => {
  for (const key of ["gameId", "store", "productId", "region"]) {
    const files = exports();
    const page = files[0].pages[0];
    (key === "gameId" ? page : page.history)[key] = "other";
    incomplete(files, labels(), "missing_page");
  }
});

test("no change is unknown, even if the labels omit it too, and no_price is distinct from zero", () => {
  const files = exports();
  const expected = labels();
  const history = files[1].pages[0].history;
  const change = history.changes.shift();
  expected.series.B.pop();
  incomplete(files, expected, "unknown", midnight, end);
  history.changes.unshift(change);
  change.status = "priced";
  incomplete(files, labels(), "unknown", midnight, end);
  change.price = { currency: "USD", initialMinor: 0, finalMinor: 0 };
  assert.equal(checkHistory(files, labels()).state, "fail");
});

test("refuses expired observations at the boundary, stale offers and currency changes", () => {
  const files = exports();
  const change = files[0].pages[0].history.changes[0];
  change.saleEndsAt = change.observedAt;
  incomplete(files, labels(), "expired");
  change.saleEndsAt = null;
  change.price.currency = "CAD";
  incomplete(files, labels(), "currency_change");
  change.status = "stale";
  change.price = null;
  incomplete(files, labels(), "expired");
});

test("duplicate dates, pages and conflicting observations cannot win by array order", () => {
  const files = exports();
  incomplete([...files, files[0]], labels(), "duplicate_day", start, midnight, ["B", "D"]);
  const pages = files[0].pages;
  pages.push(pages[0]);
  incomplete(files, labels(), "duplicate_page");
  pages.pop();
  const changes = pages[0].history.changes;
  changes.push(structuredClone(changes[0]));
  incomplete(files, labels(), "duplicate");
  changes[1].price.finalMinor++;
  incomplete(files, labels(), "duplicate");
});

const cli = fileURLToPath(new URL("./check-price-history.mjs", import.meta.url));
const invalid = [2, "invalid", 0];

for (const [name, outcome, change] of [
  ["match", [0, "pass", 6]],
  ["different price", [1, "fail", 5], ({ row }) => row[4]--],
  ["missing evidence", [3, "incomplete", 0], (c) => (c.files = [])],
  ["late override", [3, "incomplete", 0], (c) => c.args.push(end)],
  ["exports string", invalid, (c) => (c.files = "")],
  ["labels array", invalid, (c) => (c.expected = [])],
  ["empty series", invalid, ({ expected }) => (expected.series = {})],
  [
    "bad series with missing evidence",
    invalid,
    ({ files, expected }) => {
      files.length = 0;
      expected.series.D = null;
    },
  ],
  ["null tuple", invalid, ({ expected }) => (expected.series.D[0] = null)],
  ["bad sale end", invalid, ({ row }) => (row[5] = "tomorrow")],
  ["short tuple", invalid, ({ row }) => row.pop()],
  ["bad time", invalid, ({ row }) => (row[0] = "yesterday")],
  ["bad status", invalid, ({ row }) => (row[1] = "unknown")],
  ["wrong currency", invalid, ({ row }) => (row[2] = "CAD")],
  ["fractional price", invalid, ({ row }) => (row[4] = 1.5)],
  ["price above initial", invalid, ({ row }) => (row[4] = 2401)],
  ["expired sale", invalid, ({ row }) => (row[5] = row[0])],
  ["priced absence", invalid, ({ expected }) => (expected.series.B[2][4] = 0)],
  ["array from", invalid, ({ expected }) => (expected.from = [expected.from])],
  ["array until", invalid, ({ expected }) => (expected.until = [expected.until])],
  ["impossible until", invalid, ({ expected }) => (expected.until = "2026-12-32")],
  ["empty interval", invalid, ({ expected }) => (expected.until = expected.from)],
  ["reversed interval", invalid, ({ expected }) => (expected.from = "2026-12-04")],
  ["array export day", invalid, ({ files }) => (files[0].day = [files[0].day])],
  ["bad cutoff", invalid, (c) => c.args.push("bad")],
  ["extra argument", invalid, (c) => c.args.push(end, "extra")],
]) {
  test(`CLI: ${name}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "price-history-"));
    t.after(() => rmSync(dir, { recursive: true }));
    const paths = ["exports.json", "labels.json"].map((file) => join(dir, file));
    const expected = labels();
    const input = { files: exports(), expected, row: expected.series.B[1], args: [] };
    change?.(input);
    writeFileSync(paths[0], JSON.stringify(input.files));
    writeFileSync(paths[1], JSON.stringify(input.expected));
    const result = spawnSync(process.execPath, [cli, ...paths, ...input.args], {
      encoding: "utf8",
    });
    const [status, state, compared] = outcome;
    assert.equal(result.status, status, result.stderr || result.stdout);
    assert.match(result.stdout, /^.+\n$/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.state, state);
    assert.equal(report.compared, compared);
    if (state === "invalid") assert.ok(report.error);
    if (state === "fail") assert.equal(report.mismatches[0].index, 1);
    if (state === "incomplete") assert.ok(report.uncovered.length);
  });
}
