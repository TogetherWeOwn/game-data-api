import assert from "node:assert/strict";
import { test } from "node:test";
import { readWinterSaleRouteOutcomes } from "./read-winter-sale-route-outcomes.mjs";

const env = { CF_ACCOUNT_ID: "a".repeat(32), CF_ANALYTICS_TOKEN: "fixture-token" };
const now = Date.parse("2026-12-05T00:00:00Z");
const outcomeCounts = {
  ok: 0, client_error: 0, server_error: 0, rate_limited: 0, quota_exceeded: 0,
  key_revoked: 0, key_expired: 0, account_suspended: 0, forbidden: 0,
};
const deals = {
  ...outcomeCounts, route: "/v1/deals", requests: "20", billableUnits: 13, gatewayOverheadP95Ms: "6.5",
  ok: 9, rate_limited: 5, quota_exceeded: 1, server_error: 4, keyId: "unexpected-identifier",
};

test("runs one weighted aggregate query and reports keyed throttling, server errors and empty routes", async () => {
  let queries = 0;
  const report = await readWinterSaleRouteOutcomes("baseline", env, { now, request: async (url, init) => {
    queries++;
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${env.CF_ANALYTICS_TOKEN}`);
    assert.match(init.body, /FROM game_data_api_production_metering/);
    assert.match(init.body, /SUM\(_sample_interval\) AS requests/);
    assert.match(init.body, /SUM\(_sample_interval \* double4\) AS billableUnits/);
    assert.match(init.body, /quantileExactWeighted\(0\.95\)\(double3, _sample_interval\) AS gatewayOverheadP95Ms/);
    assert.match(init.body, /sumIf\(_sample_interval, blob4 = 'rate_limited'\) AS rate_limited/);
    assert.match(init.body, /WHERE blob2 = 'GET' AND blob3 IN \('\/v1\/prices\/:store\/:productId', '\/v1\/prices\/:store\/:productId\/lows', '\/v1\/deals', '\/v1\/prices\/:store'\)/);
    assert.match(init.body, /timestamp >= toDateTime\('2026-12-03 18:00:00'\)/);
    assert.match(init.body, /timestamp < toDateTime\('2026-12-03 20:00:00'\)/);
    assert.match(init.body, /GROUP BY route\nLIMIT 4/);
    assert.doesNotMatch(init.body, /\b(index1|blob1|blob5|blob6)\b/);
    return Response.json({ data: [deals], rows: 1 });
  } });
  assert.equal(queries, 1);
  assert.equal(report.status, "reported");
  assert.deepEqual(report.routes[2], {
    route: "/v1/deals", requests: 20, billableUnits: 13, gatewayOverheadP95Ms: 6.5,
    outcomes: { ...outcomeCounts, ok: 9, rate_limited: 5, quota_exceeded: 1, server_error: 4, other: 1 },
  });
  assert.deepEqual(report.routes[3], {
    route: "/v1/prices/:store", requests: 0, billableUnits: 0, gatewayOverheadP95Ms: null,
    outcomes: { ...outcomeCounts, other: 0 },
  });
});

test("an empty SQL result reports zero for every route", async () => {
  const report = await readWinterSaleRouteOutcomes("baseline", env, {
    now, request: async () => Response.json({ data: [], rows: 0 }),
  });
  assert.equal(report.status, "reported");
  assert.equal(report.routes.length, 4);
  for (const route of report.routes) {
    assert.equal(route.requests, 0);
    assert.equal(route.billableUnits, 0);
    assert.equal(route.gatewayOverheadP95Ms, null);
  }
});

for (const [reason, request, description = reason] of [
  ["analytics_http_429", async () => new Response(env.CF_ANALYTICS_TOKEN, { status: 429 })],
  ["analytics_http_502", async () => new Response(env.CF_ANALYTICS_TOKEN, { status: 502 })],
  ["invalid_json", async () => new Response(env.CF_ANALYTICS_TOKEN)],
  ["request_failed", async () => { throw new Error(env.CF_ANALYTICS_TOKEN); }],
  ["invalid_analytics_result", async () => Response.json({ success: false, data: [] }), "query error"],
  ["invalid_analytics_result", async () => Response.json({}), "missing data"],
  ["invalid_analytics_result", async () => Response.json({ data: [deals, deals] }), "duplicate route"],
  ["invalid_analytics_result", async () => Response.json({ data: [{ ...deals, route: "/v1/usage" }] }), "unexpected route"],
  ["invalid_analytics_result", async () => Response.json({ data: [{ ...deals, billableUnits: 21 }] }), "units above requests"],
  ["invalid_analytics_result", async () => Response.json({ data: [deals], rows: 2 }), "row count mismatch"],
  ["invalid_analytics_result", async () => Response.json({ data: [{ ...deals, gatewayOverheadP95Ms: null }] }), "missing route p95"],
]) {
  test(`reports analytics unavailable for ${description} without returning measurements or provider details`, async () => {
    const report = await readWinterSaleRouteOutcomes("baseline", env, { now, request });
    assert.equal(report.status, "unavailable");
    assert.equal(report.reason, reason);
    assert.equal(report.routes, null);
    assert.ok(!JSON.stringify(report).includes(env.CF_ANALYTICS_TOKEN));
  });
}

test("opening runs only after the matched two-hour UTC interval and ingestion grace", async () => {
  const pending = await readWinterSaleRouteOutcomes("opening", {}, {
    now: Date.parse("2026-12-17T20:01:59Z"), request: async () => assert.fail("must wait for ingestion"),
  });
  assert.equal(pending.status, "pending");
  assert.equal(pending.routes, null);
  const complete = await readWinterSaleRouteOutcomes("opening", env, {
    now: Date.parse("2026-12-17T20:02:00Z"), request: async (_url, init) => {
      assert.match(init.body, /timestamp >= toDateTime\('2026-12-17 18:00:00'\)/);
      assert.match(init.body, /timestamp < toDateTime\('2026-12-17 20:00:00'\)/);
      return Response.json({ data: [] });
    },
  });
  assert.equal(complete.status, "reported");
  const baseline = await readWinterSaleRouteOutcomes("baseline", {}, { now });
  assert.equal(Date.parse(complete.window.from) - Date.parse(baseline.window.from), 14 * 86_400_000);
  assert.equal(Date.parse(complete.window.to) - Date.parse(baseline.window.to), 14 * 86_400_000);
});

test("missing credentials and expired retention do not read Cloudflare", async () => {
  const request = async () => assert.fail("must not query Cloudflare");
  const missing = await readWinterSaleRouteOutcomes("baseline", {}, { now, request });
  assert.equal(missing.reason, "credentials_missing");
  const expired = await readWinterSaleRouteOutcomes("baseline", env, {
    now: Date.parse("2027-03-03T18:00:00Z"), request,
  });
  assert.equal(expired.reason, "outside_retention");
});
