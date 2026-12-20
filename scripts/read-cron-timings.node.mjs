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
      const invocations = JSON.parse(process.env.CRON_TIMINGS_TEST_INVOCATIONS ?? "[]");
      return Response.json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: invocations }] } } });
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
      case "legacy-mapping": {
        const event = summary(7, [["mapping_status", "fulfilled"]]);
        Object.assign(event.source.jobs[0], { d1_rows_read: 42, r2_heads: 1, r2_puts: 1 });
        return Response.json({ success: true, result: { events: { count: 1, events: [event] } } });
      }
      case "rows": case "partial-rows": case "failed-mapping": {
        const partial = process.env.CRON_TIMINGS_TEST_CASE === "partial-rows";
        const at = Date.parse("2026-12-01T00:07:00Z");
        const job = (name, read, written) => ({ name, outcome: "fulfilled", wall_ms: 5, d1_rows_read: read, ...(partial ? {} : { d1_rows_written: written }) });
        const events = [100, 300].map((read, i) => ({ timestamp: at + i * 3_600_000, source: {
          event: "cron_summary", build: "abc", scheduled_time: at + i * 3_600_000, wall_ms: 50,
          jobs: [job("sale_windows", read, 0), job("prices", 2 * read, 7),
            ...(process.env.CRON_TIMINGS_TEST_CASE === "failed-mapping" ? [{ ...job("mapping_status", 40, 0), outcome: "rejected" }] : [])],
        } }));
        return Response.json({ success: true, result: { events: { count: 2, events } } });
      }
      case "uncounted": return Response.json({ success: true, result: { events: { events: [
        summary(7, [["prices", "fulfilled"]]),
      ] } } });
      default: return Response.json({ success: true, result: { events: { count: 0, events: [] } } });
    }
  };
`;
const preload = "data:text/javascript;base64," + Buffer.from(mockFetch).toString("base64");

function run(mode, invocations = []) {
  return spawnSync(
    process.execPath,
    ["--import", preload, script, "game-data-api-staging", "2026-12-01"],
    {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...env,
        CRON_TIMINGS_TEST_CASE: mode,
        CRON_TIMINGS_TEST_INVOCATIONS: JSON.stringify(invocations),
      },
    },
  );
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

test("cron timings reports each job's D1 rows and rejects a summary with half the counts", () => {
  const ok = run("rows");
  assert.ifError(ok.error);
  assert.equal(ok.status, 0);
  const report = JSON.parse(ok.stdout);
  const prices = report.jobs.find(({ name }) => name === "prices");
  assert.deepEqual(prices.d1_rows_read, { samples: 2, p50: 200, p95: 600 });
  assert.deepEqual(prices.d1_rows_written, { samples: 2, p50: 7, p95: 7 });
  assert.equal(report.heaviest_observed_job_by_d1_rows_read_p95, "prices");
  assert.equal(report.d1_rows_reported_by_every_job, true);
  const partial = run("partial-rows");
  assert.equal(partial.status, 1);
  assert.equal(partial.stdout, "");
  assert.equal(partial.stderr, "Invalid cron job D1 row counts\n");
});

test("cron timings counts a failed mapping_status run's rows without mapping usage", () => {
  const result = run("failed-mapping");
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  const mapping = report.jobs.find(({ name }) => name === "mapping_status");
  assert.equal(mapping.rejected, 2);
  assert.deepEqual(mapping.d1_rows_read, { samples: 2, p50: 40, p95: 40 });
  assert.equal(report.mapping_status_usage, null);
});

test("cron timings marks a day without per-job rows as not reporting them", () => {
  const report = JSON.parse(run("success").stdout);
  assert.equal(report.d1_rows_reported_by_every_job, false);
  assert.equal(report.heaviest_observed_job_by_d1_rows_read_p95, null);
});

test("keeps historical mapping reads without inventing write counts", () => {
  const report = JSON.parse(run("legacy-mapping").stdout);
  assert.equal(report.mapping_status_usage.d1_rows_read, 42);
  assert.equal(report.jobs[0].d1_rows_read.p95, 42);
  assert.equal(report.jobs[0].d1_rows_written.samples, 0);
  assert.equal(report.d1_rows_reported_by_every_job, false);
});

test("cron timings separates measured zero invocations from unmeasured ones", () => {
  const quantiles = { wallTimeP50: 1_000, wallTimeP95: 2_000 };
  const measured = (requests) => run("success", [{ sum: { requests }, quantiles }]);
  assert.equal(JSON.parse(run("success").stdout).invocation_wall_ms.requests, null);
  assert.deepEqual(JSON.parse(measured(0).stdout).invocation_wall_ms, {
    requests: 0,
    p50: 1,
    p95: 2,
  });
  assert.equal(JSON.parse(measured(24).stdout).invocation_wall_ms.requests, 24);
  for (const invalid of [null, undefined, -1, 1.5, "24"]) {
    const result = measured(invalid);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Invalid cron invocation analytics\n");
  }
});

test("cron timings refuses a log result that does not say how many events matched", () => {
  const result = run("uncounted");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Incomplete Workers Logs or Analytics result\n");
});
