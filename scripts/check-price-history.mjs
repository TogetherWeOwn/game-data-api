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

function midnight(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day))
    throw new Error("Expected a YYYY-MM-DD date");
  return instant(`${day}T00:00:00.000Z`);
}

// Match isValidMinorAmount in src/prices/money.ts on the public history read path.
const amount = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 10_000_000_000;

function readHistoryJson(path, amountKeys) {
  return JSON.parse(readFileSync(path, "utf8"), (key, value, { source }) => {
    if (typeof value !== "number" || !amountKeys.includes(key) || String(value) === source)
      return value;
    // JSON.parse can round a fraction to a whole minor unit, even to zero. Check the
    // digits after the decimal point shifted by the exponent, without scaling a double.
    if (Number.isSafeInteger(value)) {
      const [mantissa, exponent = "0"] = source.split(/e/i);
      const [whole, fraction = ""] = mantissa.split(".");
      const places = fraction.length - Number(exponent);
      if (places <= 0 || !/[1-9]/.test((whole + fraction).slice(-places)))
        return value === 0 ? 0 : value;
    }
    // Keep the original token in mismatch reports without comparing it as a rounded number.
    return JSON.rawJSON(source);
  });
}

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

  // Even the first request cannot cover anything before this floor.
  const days = plans.get(file.plan);
  const earliest = days === null ? 0 : exported - days * DAY;
  const floor = Math.max(start, earliest);
  if (floor > start) gap("plan_window", start, Math.min(floor, end));
  if (floor >= end) return [];

  const pages = new Map();
  for (const entry of file.pages) {
    const { gameId, history, before } = entry;
    if (
      gameId !== product.gameId ||
      history.store !== product.store ||
      history.productId !== product.productId ||
      history.region !== product.region
    )
      continue;
    if (pages.has(before)) return gap("duplicate_page", floor, end);
    pages.set(before, entry);
  }

  const rows = [];
  function missingPage(before) {
    gap("missing_page", floor, before);
    // Keep only rows from an unambiguous chain rooted at the end of the day.
    return pages.size ? [] : rows.reverse();
  }

  let cursor = end;
  let lastRead = exported;
  while (cursor > floor) {
    const entry = pages.get(cursor);
    if (!entry) return missingPage(cursor);
    pages.delete(cursor);
    const { history: page, readAt } = entry;
    if (readAt !== undefined) {
      const read = instant(readAt);
      if (read < lastRead || read > arrived) throw new Error("Invalid page timing");
      lastRead = read;
    }
    let previous = cursor;
    for (const change of page.changes) {
      const at = instant(change.observedAt);
      if (at >= previous) return gap(at === previous ? "duplicate" : "out_of_order", floor, end);
      if (at < earliest) return gap("out_of_window", floor, end);
      previous = at;
      if (at < floor) continue; // Last page may reach into the preceding UTC date.
      const row = observation(change, product);
      if (typeof row === "string") return gap(row, floor, end);
      rows.push(row);
    }
    if (page.next === null) {
      // Only the terminal page claims exhaustion. Its oldest row (or the exclusive
      // cursor for an empty page) bounds how far the rolling floor could hide rows.
      const latest = readAt === undefined ? arrived : lastRead;
      const boundary = days === null ? start : Math.min(previous, latest - days * DAY);
      if (boundary > floor && (rows.length || !pages.size)) {
        gap("plan_window", floor, boundary);
        if (!rows.length) return boundary < end ? gap("unknown", boundary, end) : [];
      } else if (cursor !== end && !page.changes.length) {
        return missingPage(cursor);
      }
      break;
    }
    // The extra row behind next must be strictly older and still inside the plan window.
    if (!page.changes.length || page.next !== previous || page.next <= earliest)
      return gap("invalid_cursor", floor, cursor);
    cursor = page.next;
  }
  if (pages.size) return gap("unlinked_page", floor, end);
  if (!rows.length) return gap("unknown", floor, end);
  return rows.reverse();
}

function selection(name) {
  const product = name === "alert" ? examples.alert : examples.match.find((p) => p.case === name);
  if (!product) throw new Error("Unknown TWO selection");
  return product;
}

export function rebuild(files, { from, until, asOf }, name) {
  const product = selection(name);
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
  // Future files must not reveal a date, split a gap or count as duplicates.
  const available = files.filter(
    (file) => instant(file.arrivedAt) <= cutoff && instant(file.exportedAt) <= cutoff,
  );
  const byDay = Map.groupBy(available, (file) => midnight(file.day));
  for (let day = start; day < end; day += DAY) {
    const dated = byDay.get(day);
    if (!dated) gap("missing_day", day, day + DAY);
    else if (dated.length !== 1) gap("duplicate_day", day, day + DAY);
    else rows.push(...readDay(dated[0], product, day, gap));
  }
  return { rows, uncovered };
}

function validateSeries(name, rows) {
  const product = selection(name);
  if (!Array.isArray(rows)) throw new Error("Expected an array of labels");
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6) throw new Error("Expected a six-field label");
    const [observedAt, status, currency, initialMinor, finalMinor, saleEndsAt] = row;
    instant(observedAt);
    const price = status === "priced" ? { currency, initialMinor, finalMinor } : null;
    const normalized = observation({ observedAt, status, price, saleEndsAt }, product);
    if (!isDeepStrictEqual(row, normalized)) throw new Error(`Invalid label for ${name}`);
  }
}

export function checkHistory(files, labels) {
  if (!Array.isArray(files)) throw new Error("Expected an array of exports");
  if (!labels?.series || typeof labels.series !== "object" || Array.isArray(labels.series))
    throw new Error("Expected a series object");
  const names = Object.keys(labels.series).sort();
  if (!names.length) throw new Error("No labeled series");
  for (const name of names) validateSeries(name, labels.series[name]);
  const rebuilt = names.map((name) => rebuild(files, labels, name));
  const uncovered = rebuilt.flatMap((result) => result.uncovered);

  let compared = 0;
  const mismatches = [];
  for (const [index, name] of names.entries()) {
    const expected = labels.series[name];
    if (rebuilt[index].uncovered.length) continue;
    const actual = rebuilt[index].rows;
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
  if (uncovered.length) {
    if (mismatches.length) return { state: "fail", compared, mismatches, uncovered };
    return { state: "incomplete", compared, uncovered };
  }
  return { state: mismatches.length ? "fail" : "pass", compared, mismatches };
}

if (import.meta.main) {
  const [exportsPath, labelsPath, asOf, ...rest] = process.argv.slice(2);
  try {
    if (!exportsPath || !labelsPath || rest.length)
      throw new Error(
        "Usage: node scripts/check-price-history.mjs exports.json labels.json [asOf]",
      );
    const files = readHistoryJson(exportsPath, ["initialMinor", "finalMinor"]);
    const labels = readHistoryJson(labelsPath, ["3", "4"]);
    if (asOf !== undefined) labels.asOf = asOf;
    const report = checkHistory(files, labels);
    console.log(JSON.stringify(report));
    process.exitCode = { pass: 0, fail: 1, incomplete: 3 }[report.state];
  } catch (error) {
    console.log(JSON.stringify({ state: "invalid", compared: 0, error: error.message }));
    process.exitCode = 2;
  }
}
