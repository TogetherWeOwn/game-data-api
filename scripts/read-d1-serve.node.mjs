import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { report } from "./read-d1-serve.mjs";

const script = fileURLToPath(new URL("./read-d1-serve.mjs", import.meta.url));
const from = Date.parse("2026-12-06T00:00:00Z");
const to = from + 24 * 60 * 60_000;
const event = (route, colo, primary, handler_ms, extra = {}) => ({
  timestamp: from + 1_000,
  source: {
    event: "d1_serve",
    build: "abc1234",
    route,
    colo,
    status: 200,
    handler_ms,
    served_by_primary: primary,
    served_by_region: primary ? "WEUR" : "ENAM",
    served_by_colo: "IAD",
    reads: 2,
    replica_reads: primary ? 0 : 2,
    ...extra,
  },
});

test("reports replica share and handler percentiles per family and location", () => {
  const events = [
    event("/v1/games/:id/rank", "IAD", false, 100),
    event("/v1/games/:id/rank", "IAD", false, 300),
    event("/v1/games/:id/rank", "IAD", true, 700),
    event("/v1/games/:id/rank", "CDG", true, 50),
    event("/v1/deals", "NRT", false, 270),
    event("/v1/games/:id/rank", "IAD", true, 5_000, { status: 503 }),
    event("/v1/prices/:store", "IAD", true, 20),
  ];
  const result = report("game-data-api-production", from, to, events);
  assert.deepEqual(result.builds, ["abc1234"]);
  assert.equal(result.single_build, true);
  assert.equal(result.sampled_events, 7);
  assert.equal(result.successful_events, 6);
  assert.equal(result.other_routes, 1);
  const { rank, deals, offers } = result.families;
  assert.equal(rank.samples, 4);
  assert.equal(rank.replica_samples, 2);
  assert.equal(rank.replica_share, 0.5);
  assert.deepEqual(rank.handler_ms, { p50: 100, p95: 700 });
  assert.deepEqual(
    rank.by_colo.map((row) => row.colo),
    ["CDG", "IAD"],
  );
  const iad = rank.by_colo[1];
  assert.deepEqual([iad.samples, iad.replica_share, iad.handler_ms.p50], [3, 0.667, 300]);
  assert.deepEqual(iad.served_by_region, { ENAM: 2, WEUR: 1 });
  assert.equal(deals.by_colo[0].colo, "NRT");
  assert.deepEqual([offers.samples, offers.replica_share, offers.handler_ms.p50], [0, null, null]);
});

test("flags a window that spans more than one build", () => {
  const result = report(
    "game-data-api-production",
    from,
    to,
    [
      event("/v1/deals", "IAD", true, 1),
      event("/v1/deals", "IAD", true, 1, { build: "def5678" }),
    ].map((e, i) => (i ? { ...e, source: { ...e.source, build: "def5678" } } : e)),
  );
  assert.equal(result.single_build, false);
  assert.deepEqual(result.builds, ["abc1234", "def5678"]);
});

test("ignores events outside the window and rejects malformed ones", () => {
  const outside = { ...event("/v1/deals", "IAD", true, 1), timestamp: to };
  assert.equal(report("w", from, to, [outside]).sampled_events, 0);
  assert.throws(
    () => report("w", from, to, [event("/v1/deals", "IAD", true, -1)]),
    /Invalid d1_serve event/,
  );
  assert.throws(
    () => report("w", from, to, [event("/v1/deals", "IAD", "yes", 1)]),
    /Invalid d1_serve event/,
  );
  assert.throws(
    () => report("w", from, to, [event("/v1/deals", "IAD", true, 1, { replica_reads: 9 })]),
    /Invalid d1_serve event/,
  );
});

const env = {
  CF_ACCOUNT_ID: "a".repeat(32),
  CF_OBSERVABILITY_TOKEN: "fixture-observability-token",
};
const mockFetch = `
  globalThis.fetch = async (url, init) => {
    const details = url + " " + init.headers.Authorization;
    const { timeframe, limit } = JSON.parse(init.body);
    switch (process.env.D1_SERVE_TEST_CASE) {
      case "http": return new Response(details, { status: 503 });
      case "transport": throw new Error(details);
      case "json": return new Response(details);
      case "api": return Response.json({ success: false, errors: [{ message: details }] });
      case "split": {
        const event = (timestamp) => ({ timestamp, source: { event: "d1_serve", build: "b", route: "/v1/deals", colo: "IAD",
          status: 200, handler_ms: 5, served_by_primary: false, served_by_region: "ENAM", reads: 1, replica_reads: 1 } });
        const span = timeframe.to - timeframe.from;
        if (span > 12 * 60 * 60_000) return Response.json({ success: true, result: { events: { count: limit + 1, events: [] } } });
        return Response.json({ success: true, result: { events: { count: 1, events: [event(timeframe.from)] } } });
      }
      default: return Response.json({ success: true, result: { events: { count: 0, events: [] } } });
    }
  };
`;
const preload = "data:text/javascript;base64," + Buffer.from(mockFetch).toString("base64");

function run(mode) {
  return spawnSync(
    process.execPath,
    ["--import", preload, script, "game-data-api-production", "2026-12-01"],
    {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...env, D1_SERVE_TEST_CASE: mode },
    },
  );
}

for (const [mode, diagnostic] of [
  ["http", "HTTP 503"],
  ["transport", "request failed"],
  ["json", "invalid JSON response"],
  ["api", "query failed"],
]) {
  test(`readout reports the ${mode} failure without request details`, () => {
    const result = run(mode);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `Workers Logs: ${diagnostic}\n`);
  });
}

test("readout emits an empty report when nothing was sampled", () => {
  const result = run("empty");
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.sampled_events, 0);
  assert.equal(parsed.single_build, false);
  for (const value of Object.values(env)) assert.ok(!result.stdout.includes(value));
});

test("readout splits a truncated window and merges the halves", () => {
  const result = run("split");
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.sampled_events, 2);
  assert.equal(parsed.families.deals.replica_share, 1);
});
