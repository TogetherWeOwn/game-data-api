import assert from "node:assert/strict";
import test from "node:test";
import { readWinterSaleVisits } from "./read-winter-sale-visits.mjs";

const host = "game-data-api-production.5150.workers.dev";
const path = "/steam-winter-sale";
const source = "steam-winter-sale-2026";
const now = Date.parse("2026-12-19T01:00:00Z");
const env = { CF_ACCOUNT_ID: "a".repeat(32), CF_ANALYTICS_TOKEN: "analytics", GDA_ADMIN_TOKEN: "operator" };
const window = { from: "2026-12-17T18:00:00Z", to: "2026-12-18T00:00:00.000Z" };

const measurement = (count, dimensions = { requestHost: host, requestPath: path }) => [{ dimensions, count }];
const analytics = (rows) => Response.json({ data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: rows }] } } });
const funnel = (data, tag = source, openingHours) => Response.json({
  windowDays: 90,
  cohort: "signup link creation day (UTC)",
  saleSignupCohort: { source: tag, data, openingHours },
});

function fixture(signups, ...loads) {
  const windows = [];
  const request = async (url, options) => {
    assert.equal(options.redirect, "error");
    if (url === `https://${host}/v1/admin/funnel`) {
      assert.equal(options.method, "GET");
      assert.equal(options.headers.Authorization, "Bearer operator");
      return signups;
    }
    assert.equal(url, "https://api.cloudflare.com/client/v4/graphql");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer analytics");
    const { query, variables } = JSON.parse(options.body);
    assert.match(query, /requestHost: \$host, requestPath: \$path, datetime_geq: \$from, datetime_lt: \$to/);
    assert.match(query, /\bcount\b/);
    assert.equal(variables.account, env.CF_ACCOUNT_ID);
    assert.equal(variables.host, host);
    assert.equal(variables.path, path);
    windows.push([variables.from, variables.to]);
    assert.ok(loads.length);
    return loads.shift();
  };
  return { read: (days) => readWinterSaleVisits(days, env, { now, request }), windows };
}

test("matches UTC days and uses the narrower signup count for the opening-hours ratio", async () => {
  const { read, windows } = fixture(funnel([{ day: "2026-12-17", signupAttempts: 5 }], source,
    { ...window, status: "reported", signupAttempts: 3 }),
    analytics(measurement(40)), analytics(measurement(24)), analytics(measurement(50)));
  const report = await read(["2026-12-18", "2026-12-17"]);
  assert.deepEqual(windows, [
    ["2026-12-17T00:00:00.000Z", "2026-12-18T00:00:00.000Z"],
    ["2026-12-17T18:00:00Z", "2026-12-18T00:00:00.000Z"],
    ["2026-12-18T00:00:00.000Z", "2026-12-19T00:00:00.000Z"],
  ]);
  assert.deepEqual(report.days, [
    { day: "2026-12-17", pageLoads: { status: "reported", count: 40 },
      acceptedSignups: { status: "reported", count: 5 }, attemptsPer100PageLoads: 12.5 },
    { day: "2026-12-18", pageLoads: { status: "reported", count: 50 },
      acceptedSignups: { status: "reported", count: 0 }, attemptsPer100PageLoads: 0 },
  ]);
  assert.deepEqual(report.openingHours, { ...window, pageLoads: { status: "reported", count: 24 },
    acceptedSignups: { status: "reported", count: 3 }, attemptsPer100PageLoads: 12.5 });
});

test("distinguishes a reported opening zero from pending, missing and mismatched signup coverage", async () => {
  for (const [opening, expected, ratio] of [
    [{ ...window, status: "reported", signupAttempts: 0 }, "reported", 0],
    [{ ...window, status: "pending", signupAttempts: null }, "pending", null],
    [{ ...window, status: "unavailable", signupAttempts: null }, "unavailable", null],
    [undefined, "unavailable", null],
    [{ ...window, from: "2026-12-17T19:00:00Z", status: "reported", signupAttempts: 0 }, "unavailable", null],
  ]) {
    const { read } = fixture(funnel([], source, opening), analytics(measurement(8)), analytics(measurement(4)));
    const { days, openingHours } = await read(["2026-12-17"]);
    assert.deepEqual(days[0].acceptedSignups, { status: "reported", count: 0 });
    assert.equal(openingHours.acceptedSignups.status, expected);
    assert.equal(openingHours.acceptedSignups.count, expected === "reported" ? 0 : null);
    assert.equal(openingHours.attemptsPer100PageLoads, ratio);
  }
});

test("requires positive measured opening-hours page loads", async () => {
  for (const rows of [[], measurement(0)]) {
    const { read } = fixture(funnel([], source, { ...window, status: "reported", signupAttempts: 2 }),
      analytics(measurement(10)), analytics(rows));
    const { openingHours } = await read(["2026-12-17"]);
    assert.deepEqual(openingHours.acceptedSignups, { status: "reported", count: 2 });
    assert.equal(openingHours.attemptsPer100PageLoads, null);
  }
});

test("keeps empty analytics, measured zero, and tracking rollout distinct", async () => {
  const { read } = fixture(funnel([]), analytics([]), analytics(measurement(10)), analytics(measurement(0)), analytics([]));
  const { days } = await read(["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"]);
  assert.deepEqual(days.map(({ pageLoads }) => [pageLoads.status, pageLoads.count]), [
    ["no_observations", null], ["reported", 10], ["reported", 0], ["no_observations", null],
  ]);
  assert.deepEqual(days.map(({ acceptedSignups }) => [acceptedSignups.status, acceptedSignups.count]), [
    ["before_tracking", null], ["partial_tracking", 0], ["reported", 0], ["reported", 0],
  ]);
  assert.ok(days.every((day) => day.attemptsPer100PageLoads === null));
});

test("keeps provider failures and unexpected dimensions unavailable", async () => {
  const { read } = fixture(funnel([], "other-source"),
    Response.json({ errors: [{ message: "private payload" }] }),
    analytics(measurement(2, { requestHost: host, requestPath: "/pricing" })),
    analytics(measurement(2, { requestHost: "other.example", requestPath: path })),
    analytics(measurement(13)));
  const report = await read(["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]);
  assert.deepEqual(report.days.map(({ pageLoads }) => pageLoads.status), ["unavailable", "unavailable", "unavailable", "reported"]);
  assert.ok(report.days.every((day) => day.acceptedSignups.status === "unavailable" && day.attemptsPer100PageLoads === null));
  assert.doesNotMatch(JSON.stringify(report), /private payload/);
});

test("does not infer zero outside the signup report retention window", async () => {
  const { days } = await readWinterSaleVisits(["2026-12-18"], env, {
    now: Date.parse("2027-03-18T00:00:00Z"),
    request: async (url) => url.endsWith("/funnel") ? funnel([]) : analytics(measurement(1)),
  });
  assert.deepEqual(days[0].acceptedSignups, { status: "outside_retention", count: null });
  assert.equal(days[0].attemptsPer100PageLoads, null);
});

test("rejects current, invalid and duplicate UTC dates before fetching", async () => {
  const request = () => assert.fail("unexpected fetch");
  for (const days of [["2026-12-19"], ["2026-11-31"], ["2026-12-18", "2026-12-18"]]) {
    await assert.rejects(readWinterSaleVisits(days, env, { now, request }), /distinct completed UTC days/);
  }
});
