import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./read-cron-timings.mjs", import.meta.url));
const env = {
  CF_ACCOUNT_ID: "a".repeat(32),
  CF_ANALYTICS_TOKEN: "fixture-analytics-token",
  CF_OBSERVABILITY_TOKEN: "fixture-observability-token",
};
const mockFetch = `
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname.endsWith("/graphql")) {
      return Response.json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [] }] } } });
    }
    const requestDetails = url + " " + init.headers.Authorization;
    switch (process.env.CRON_TIMINGS_TEST_CASE) {
      case "http": return new Response(requestDetails, { status: 503 });
      case "transport": throw new Error(requestDetails);
      case "json": return new Response(requestDetails);
      case "api": return Response.json({ success: false, errors: [{ message: requestDetails }] });
      default: return Response.json({ success: true, result: { events: { count: 0, events: [] } } });
    }
  };
`;
const preload = "data:text/javascript;base64," + Buffer.from(mockFetch).toString("base64");

function run(mode) {
  return spawnSync(process.execPath, ["--import", preload, script, "game-data-api-staging", "2026-12-01"], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...env, CRON_TIMINGS_TEST_CASE: mode },
  });
}

for (const [mode, diagnostic] of [
  ["http", "HTTP 503"],
  ["transport", "request failed"],
  ["json", "invalid JSON response"],
  ["api", "query failed"],
]) {
  test(`cron timings reports the ${mode} failure without request details`, () => {
    const result = run(mode);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `Workers Logs: ${diagnostic}\n`);
  });
}

test("cron timings still emits its JSON report on success", () => {
  const result = run("success");
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.worker, "game-data-api-staging");
  assert.equal(report.complete, false);
  assert.equal(report.missing_scheduled_slots.length, 24);
  for (const value of Object.values(env)) assert.ok(!result.stdout.includes(value));
});
