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
  const summary = (hour, jobs) => ({
    timestamp: Date.parse("2026-12-01T00:00:00Z") + hour * 3_600_000 + 7 * 60_000,
    source: {
      event: "cron_summary", build: "abc", scheduled_time: Date.parse("2026-12-01T00:00:00Z") + hour * 3_600_000 + 7 * 60_000,
      wall_ms: 100, jobs: jobs.map(([name, outcome, error_class]) => ({ name, outcome, wall_ms: 10, ...(error_class && { error_class }) })),
    },
  });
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
      case "classes": return Response.json({ success: true, result: { events: { count: 3, events: [
        summary(7, [["prices", "rejected", "d1_busy"], ["signup_prune", "fulfilled"]]),
        summary(8, [["prices", "rejected", "d1_busy"], ["signup_prune", "rejected", "other"]]),
        summary(9, [["prices", "rejected"], ["signup_prune", "fulfilled"]]),
      ] } } });
      case "bad_class": return Response.json({ success: true, result: { events: { count: 1, events: [
        summary(7, [["prices", "rejected", "SELECT secret FROM accounts"]]),
      ] } } });
      case "class_on_success": return Response.json({ success: true, result: { events: { count: 1, events: [
        summary(7, [["prices", "fulfilled", "d1_busy"]]),
      ] } } });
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

test("cron timings breaks rejected jobs out by error class", () => {
  const result = run("classes");
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  const jobs = Object.fromEntries(JSON.parse(result.stdout).jobs.map((job) => [job.name, job]));
  assert.equal(jobs.prices.rejected, 3);
  assert.deepEqual(jobs.prices.rejected_by_class, { d1_busy: 2, unclassified: 1 });
  assert.equal(jobs.signup_prune.rejected, 1);
  assert.deepEqual(jobs.signup_prune.rejected_by_class, { other: 1 });
});

for (const mode of ["bad_class", "class_on_success"]) {
  test(`cron timings refuses a ${mode.replaceAll("_", " ")} row without echoing it`, () => {
    const result = run(mode);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Invalid cron job timing\n");
  });
}
