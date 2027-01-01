import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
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

function incomplete(files, expected, reason, from = start, until = midnight) {
  const report = checkHistory(files, expected);
  assert.equal(report.state, "incomplete");
  assert.equal(report.compared, 0);
  assert.deepEqual(report.uncovered[0], { case: "B", from, until, reason });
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
    incomplete(files, expected, "plan_window", start, "2026-12-01T00:00:00.001Z");
    capture(at + 12 * 3_600_000);
    incomplete(files, expected, "plan_window", start, "2026-12-01T12:00:00.000Z");
    first.plan = "business";
    assert.equal(checkHistory(files, expected).state, "pass");
  }
});

test("late files cannot fill an earlier as-of run, and absent dates coalesce", () => {
  const expected = labels();
  expected.asOf = "2026-12-03T01:59:59.999Z";
  incomplete(exports(), expected, "late");
  incomplete([], expected, "missing_day", start, end);
  incomplete(exports().slice(0, 1), labels(), "missing_day", midnight, end);
  const files = exports();
  const future = { ...files[0], arrivedAt: "2026-12-04T00:00:00.000Z" };
  assert.equal(checkHistory([...files, future], labels()).state, "pass");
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
  incomplete([...files, files[0]], labels(), "duplicate_day");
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
