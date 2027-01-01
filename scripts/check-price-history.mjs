import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { publicPlans } from "../src/plans.ts";
import examples from "../test/fixtures/two/examples.json" with { type: "json" };

const DAY = 86_400_000;
const iso = (at) => new Date(at).toISOString();
const plans = new Map(publicPlans().map((p) => [p.id, p.priceHistoryDays]));

function instant(value) {
  const at = Date.parse(value);
  if (!Number.isFinite(at) || iso(at) !== value) throw new Error("Expected an ISO UTC timestamp");
  return at;
}

const midnight = (day) => instant(`${day}T00:00:00.000Z`);
const amount = (n) => Number.isSafeInteger(n) && n >= 0;

function observation({ observedAt, status, price, saleEndsAt }, product) {
  if (status === "stale" || (saleEndsAt !== null && instant(saleEndsAt) <= instant(observedAt)))
    return "expired";
  if (status === "no_price" || status === "unavailable") {
    if (price !== null || saleEndsAt !== null) return "invalid_absence";
    return [observedAt, status, null, null, null, null];
  }
  if (status !== "priced" || !price) return "unknown";
  const { currency, initialMinor, finalMinor } = price;
  if (currency !== product.currency) return "currency_change";
  if (!amount(initialMinor) || !amount(finalMinor) || finalMinor > initialMinor)
    return "invalid_amount";
  return [observedAt, status, currency, initialMinor, finalMinor, saleEndsAt];
}

function readDay(file, product, start, gap) {
  const end = start + DAY;
  const exported = instant(file.exportedAt);
  const arrived = instant(file.arrivedAt);
  if (arrived < exported || exported < end || !plans.has(file.plan))
    throw new Error("Invalid export timing or plan");

  // The SQL lower bound moves with the read time, independently of the before cursor.
  const days = plans.get(file.plan);
  const floor = days === null ? start : Math.max(start, exported - days * DAY);
  if (floor > start) gap("plan_window", start, Math.min(floor, end));
  if (floor >= end) return [];

  const pages = new Map();
  for (const { gameId, history, before } of file.pages) {
    if (
      gameId !== product.gameId ||
      history.store !== product.store ||
      history.productId !== product.productId ||
      history.region !== product.region
    )
      continue;
    if (pages.has(before)) return gap("duplicate_page", floor, end);
    pages.set(before, history);
  }

  const rows = [];
  let cursor = end;
  while (cursor > floor) {
    const page = pages.get(cursor);
    // A non-null next means the reader saw at least one more change at this read time.
    if (!page || (cursor !== end && !page.changes.length))
      return gap("missing_page", floor, cursor);
    pages.delete(cursor);
    let previous = cursor;
    for (const change of page.changes) {
      const at = instant(change.observedAt);
      if (at >= previous) return gap(at === previous ? "duplicate" : "out_of_order", floor, end);
      previous = at;
      if (at < floor) continue; // Last page may reach into the preceding UTC date.
      const row = observation(change, product);
      if (typeof row === "string") return gap(row, floor, end);
      rows.push(row);
    }
    if (page.next === null) break;
    if (!page.changes.length || page.next !== previous) return gap("invalid_cursor", floor, cursor);
    cursor = page.next;
  }
  if (pages.size) return gap("unlinked_page", floor, end);
  if (!rows.length) return gap("unknown", floor, end);
  return rows.reverse();
}

export function rebuild(files, { from, until, asOf }, name) {
  const product = name === "alert" ? examples.alert : examples.match.find((p) => p.case === name);
  if (!product) throw new Error("Unknown TWO selection");
  const start = midnight(from);
  const end = midnight(until);
  const cutoff = instant(asOf);
  if (start >= end) throw new Error("Empty date range");
  const uncovered = [];
  const rows = [];
  function gap(reason, left, right) {
    const last = uncovered.at(-1);
    if (last?.reason === reason && last.until === iso(left)) last.until = iso(right);
    else uncovered.push({ case: name, from: iso(left), until: iso(right), reason });
    return [];
  }
  const byDay = Map.groupBy(files, (file) => midnight(file.day));
  for (let day = start; day < end; day += DAY) {
    const dated = byDay.get(day);
    const available = dated?.filter((file) => instant(file.arrivedAt) <= cutoff);
    if (!available) gap("missing_day", day, day + DAY);
    else if (!available.length) gap("late", day, day + DAY);
    else if (available.length !== 1) gap("duplicate_day", day, day + DAY);
    else rows.push(...readDay(available[0], product, day, gap));
  }
  return { rows, uncovered };
}

export function checkHistory(files, labels) {
  const names = Object.keys(labels.series).sort();
  if (!names.length) throw new Error("No labeled series");
  const rebuilt = names.map((name) => rebuild(files, labels, name));
  const uncovered = rebuilt.flatMap((result) => result.uncovered);
  if (uncovered.length) return { state: "incomplete", compared: 0, uncovered };

  let compared = 0;
  const mismatches = [];
  for (const [index, name] of names.entries()) {
    const actual = rebuilt[index].rows;
    const expected = labels.series[name];
    if (!Array.isArray(expected)) throw new Error("Expected an array of labels");
    for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
      compared++;
      if (isDeepStrictEqual(actual[i], expected[i])) continue;
      mismatches.push({
        case: name,
        index: i,
        expected: expected[i] ?? null,
        actual: actual[i] ?? null,
      });
      break;
    }
  }
  return { state: mismatches.length ? "fail" : "pass", compared, mismatches };
}

if (import.meta.main) {
  const [exportsPath, labelsPath, asOf, ...rest] = process.argv.slice(2);
  try {
    if (!exportsPath || !labelsPath || rest.length) throw new Error("Invalid arguments");
    const files = JSON.parse(readFileSync(exportsPath, "utf8"));
    const labels = JSON.parse(readFileSync(labelsPath, "utf8"));
    if (asOf !== undefined) labels.asOf = asOf;
    const report = checkHistory(files, labels);
    console.log(JSON.stringify(report));
    process.exitCode = { pass: 0, fail: 1, incomplete: 3 }[report.state];
  } catch (error) {
    console.error(error.message);
    console.error("Usage: node scripts/check-price-history.mjs exports.json labels.json [asOf]");
    process.exitCode = 2;
  }
}
