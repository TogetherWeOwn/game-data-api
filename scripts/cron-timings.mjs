#!/usr/bin/env node
// Read-only operator report. Both Cloudflare queries use the same half-open UTC window.
const api = "https://api.cloudflare.com/client/v4";
const summaryEvent = "cron_jobs_timing";
const pageSize = 100;
const eventFilter = (key, value) => ({ key, operation: "eq", type: "string", value });
const elapsed = (value) => Number.isFinite(value) && value >= 0;

const analyticsQuery = `
query CronWall($account: String!, $worker: String!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: {accountTag: $account}) {
    workersInvocationsAdaptive(limit: 1, filter: {
      scriptName: $worker, eventType: "cron", isPreview: 0, datetime_geq: $start, datetime_lt: $end
    }) { sum { requests } quantiles { wallTimeP50 wallTimeP95 cpuTimeP50 cpuTimeP95 } }
  } }
}`;

async function post(path, token, body) {
  const res = await fetch(`${api}/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Cloudflare ${path === "graphql" ? "Analytics" : "Logs"} returned HTTP ${res.status}`);
  return res.json();
}

async function readLogs(account, token, worker, timeframe) {
  const body = {
    queryId: "gda-cron-timings",
    dry: true,
    view: "events",
    limit: pageSize,
    timeframe,
    parameters: { filters: [
      eventFilter("$metadata.service", worker),
      eventFilter("$workers.eventType", "scheduled"),
      eventFilter("event", summaryEvent),
    ] },
  };
  const rows = [];
  for (;;) {
    const reply = await post(`accounts/${account}/workers/observability/telemetry/query`, token, body);
    const page = reply.result?.events?.events;
    if (!reply.success || !Array.isArray(page)) throw new Error("Cloudflare Logs returned no event list");
    rows.push(...page);
    if (page.length < pageSize) return rows;
    const offset = page.at(-1)?.$metadata?.id;
    if (!offset || offset === body.offset) throw new Error("Cloudflare Logs pagination did not advance");
    body.offset = offset;
  }
}

async function readAnalytics(account, token, worker, start, end) {
  const reply = await post("graphql", token, { query: analyticsQuery, variables: { account, worker, start, end } });
  const rows = reply.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (reply.errors?.length || !Array.isArray(rows)) throw new Error("Cloudflare Analytics returned no cron series");
  if (!rows.length) return { invocations: 0, p50_ms: null, p95_ms: null, cpu_p50_ms: null, cpu_p95_ms: null };
  const { sum, quantiles } = rows[0];
  return {
    invocations: sum.requests,
    p50_ms: quantiles.wallTimeP50 / 1000,
    p95_ms: quantiles.wallTimeP95 / 1000,
    cpu_p50_ms: quantiles.cpuTimeP50 / 1000,
    cpu_p95_ms: quantiles.cpuTimeP95 / 1000,
  };
}

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95) };
}

function readTimings(source) {
  if (source?.event !== summaryEvent || !elapsed(source.elapsed_ms)
    || !Number.isSafeInteger(source.scheduled_time_ms) || !Object.keys(source.jobs ?? {}).length) {
    throw new Error("Cloudflare Logs returned an invalid cron timing summary");
  }
  const timings = Object.entries(source.jobs);
  for (const [name, timing] of timings) {
    if (!/^[a-z][a-z_]*$/.test(name) || !elapsed(timing?.elapsed_ms)
      || !["fulfilled", "rejected"].includes(timing.outcome)) {
      throw new Error("Cloudflare Logs returned an invalid job timing");
    }
  }
  return timings;
}

function summarize(rows) {
  const jobs = new Map();
  const invocationTimings = [];
  const sizes = [];
  for (const { source } of rows) {
    const timings = readTimings(source);
    const longest = Math.max(...timings.map(([, timing]) => timing.elapsed_ms));
    for (const [name, timing] of timings) {
      if (!jobs.has(name)) jobs.set(name, { times: [], rejected: 0, longest: 0 });
      const job = jobs.get(name);
      job.times.push(timing.elapsed_ms);
      job.rejected += Number(timing.outcome === "rejected");
      job.longest += Number(timing.elapsed_ms === longest);
    }
    sizes.push(Buffer.byteLength(JSON.stringify(source)));
    invocationTimings.push(source.elapsed_ms);
  }
  const byJob = Array.from(jobs, ([job, { times, rejected, longest }]) => ({
    job, ...distribution(times), rejected, longest_or_tied: longest,
  })).sort((a, b) => b.p95 - a.p95 || b.p50 - a.p50 || a.job.localeCompare(b.job));
  return {
    jobs_ms: byJob,
    handler_before_log_ms: distribution(invocationTimings),
    logging: {
      added_events: sizes.length,
      payload_bytes_total: sizes.reduce((sum, size) => sum + size, 0),
      payload_bytes_per_event: distribution(sizes),
    },
  };
}

async function main() {
  const [worker, start, end] = process.argv.slice(2);
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  const timeframe = { from: Date.parse(start), to: Date.parse(end) };
  if (!/^game-data-api-(?:production|staging)$|^ts-game-data-api-[a-z0-9]{1,38}-api$/.test(worker)
    || !utc.test(start) || !utc.test(end) || !(timeframe.from < timeframe.to)) {
    throw new Error("Usage: node scripts/cron-timings.mjs WORKER FROM_UTC TO_UTC (YYYY-MM-DDTHH:mm:ssZ)");
  }
  const { CF_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: logs, CF_ANALYTICS_TOKEN: analytics } = process.env;
  if (!/^[a-f0-9]{32}$/.test(account) || !logs || !analytics) {
    throw new Error("Set CF_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (Logs read), and CF_ANALYTICS_TOKEN (Analytics read)");
  }
  const [rows, invocation] = await Promise.all([
    readLogs(account, logs, worker, timeframe),
    readAnalytics(account, analytics, worker, start, end),
  ]);
  // Logs may include the upper bound. Use the same timestamp boundaries as Analytics.
  const report = summarize(rows.filter(({ timestamp }) => timestamp >= timeframe.from && timestamp < timeframe.to));
  console.log(JSON.stringify({ worker, from_utc: start, to_utc: end, ...report, analytics_invocation: invocation }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
