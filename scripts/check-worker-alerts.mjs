#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const account = "209cf7dd678adfb683947dd7874d05af";
const queues = {
  staging: "91a0d927004a4d5ba13ebc5f2bc2d384",
  production: "57914cb544d740719f094f6f9ae9d660",
};
const minute = 60_000;
const poll = 5 * minute;
const metricsWindow = 15 * minute;
const backlogBuckets = metricsWindow / poll;
const cronLookback = 3 * 60 * minute;
const fetchSample = 30;
const minErrors = 5;
const errorRate = 0.02;
const latencyUs = 1_000_000;
const backlogMessages = 3_500;
const lagMs = 35 * minute;
const failuresBeforeAlert = 3;
const deliver = promisify(execFile);

const query = `
query WorkerAlerts($account: String!, $script: String!, $queue: String!, $start: Time!,
                   $end: Time!, $cronStart: Time!) {
  viewer { accounts(filter: {accountTag: $account}) {
    fetch: workersInvocationsAdaptive(limit: 1, filter: {
      scriptName: $script, eventType: "fetch", isPreview: 0, datetime_geq: $start, datetime_lt: $end
    }) { sum { requests } quantiles { requestDurationP95 } }
    errors: workersInvocationsAdaptive(limit: 1, filter: {
      scriptName: $script, eventType: "fetch", isPreview: 0, datetime_geq: $start, datetime_lt: $end,
      OR: [{httpResponseStatus_geq: 500, httpResponseStatus_lt: 600},
           {status_notin: ["success", "clientDisconnected"]}]
    }) { sum { requests } }
    backlog: queueBacklogAdaptiveGroups(limit: ${backlogBuckets}, filter: {
      queueId: $queue, datetime_geq: $start, datetime_lt: $end
    }) { dimensions { datetimeFiveMinutes } avg { messages } }
    lag: queueMessageOperationsAdaptiveGroups(limit: 1, filter: {
      queueId: $queue, actionType: "ReadMessage", datetime_geq: $start, datetime_lt: $end
    }) { avg { lagTime } }
    cron: workersInvocationsAdaptive(limit: 120, filter: {
      scriptName: $script, eventType: "cron", status_neq: "success", isPreview: 0,
      datetime_geq: $cronStart, datetime_lt: $end
    }) { dimensions { datetimeMinute } }
  } }
}`;

export function evaluationEnd(now) {
  return Math.floor(now / poll) * poll - poll;
}

function measured(rows, key, field, empty = null) {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error("Missing Cloudflare metric result");
  if (rows.length === 0) return empty;
  const value = rows[0]?.[key]?.[field];
  if (!Number.isFinite(value) || value < 0) throw new Error("Invalid Cloudflare metric result");
  return value;
}

function backlogSamples(rows, end) {
  if (!Array.isArray(rows) || rows.length > backlogBuckets) throw new Error("Missing Cloudflare backlog result");
  const samples = Array(backlogBuckets).fill(null);
  for (const row of rows) {
    const time = Date.parse(row?.dimensions?.datetimeFiveMinutes);
    const index = (time - (end - metricsWindow)) / poll;
    if (!Number.isInteger(index) || index < 0 || index >= backlogBuckets || samples[index] !== null) {
      throw new Error("Invalid Cloudflare backlog bucket");
    }
    samples[index] = measured([row], "avg", "messages");
  }
  return samples;
}

export async function readMetrics(environment, end, token, request = fetch) {
  if (!Object.hasOwn(queues, environment) || !token) throw new Error("Cloudflare analytics configuration is missing");
  const iso = (when) => new Date(when).toISOString();
  const response = await request("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ query, variables: {
      account, script: `game-data-api-${environment}`, queue: queues[environment],
      start: iso(end - metricsWindow), end: iso(end), cronStart: iso(end - cronLookback),
    } }),
  });
  if (!response.ok) throw new Error(`Cloudflare analytics returned HTTP ${response.status}`);
  const result = await response.json();
  const accounts = result.data?.viewer?.accounts;
  if (result.errors?.length || accounts?.length !== 1) throw new Error("Cloudflare rejected the analytics query");
  const row = accounts[0];
  const cron = row.cron?.map(({ dimensions }) => Date.parse(dimensions?.datetimeMinute));
  if (!cron || cron.length >= 120 || cron.some((time) => !Number.isInteger(time) ||
    time < end - cronLookback || time >= end)) {
    throw new Error("Invalid Cloudflare cron result");
  }
  return {
    requests: measured(row.fetch, "sum", "requests", 0),
    errors: measured(row.errors, "sum", "requests", 0),
    p95Us: measured(row.fetch, "quantiles", "requestDurationP95"),
    backlog: backlogSamples(row.backlog, end),
    lagMs: measured(row.lag, "avg", "lagTime"),
    cron,
  };
}

export function evaluate(state, environment, end, metrics) {
  const { active, pending } = state;
  const dashboard = `https://dash.cloudflare.com/${account}/workers`;
  const worker = `${dashboard}/services/view/game-data-api-${environment}/production`;
  const workerMetrics = `${worker}/metrics`;
  const queueMetrics = `${dashboard}/queues/view/${queues[environment]}/metrics`;
  const next = {
    environment,
    active: { ...active }, pending: [...pending],
    cron: state.cron.filter((time) => time >= end - cronLookback),
    failures: metrics ? 0 : Math.min(state.failures + 1, failuresBeforeAlert),
  };

  function enqueue(signal, time, title, detail, threshold, link, window = 0) {
    const iso = (when) => new Date(when).toISOString();
    const when = window ? `UTC window ${iso(time - window)} to ${iso(time)}.` : `UTC event time ${iso(time)}.`;
    next.pending.push({
      id: `gda-worker-alerts-${environment}-${signal}-${time}`,
      title: `Game Data API ${environment} — ${title}`,
      detail: `${detail} Threshold ${threshold}. ${when}\n${link}`,
    });
  }

  function incident(signal, breached, title, detail, threshold, link, window) {
    if (breached === null) return;
    if (breached && !active[signal]) enqueue(signal, end, title, detail, threshold, link, window);
    next.active[signal] = breached;
  }

  incident("monitor", next.failures >= failuresBeforeAlert, "analytics monitor failing",
    "Check the ops monitor log and analytics token.", `${failuresBeforeAlert} consecutive failed polls`, workerMetrics);
  if (!metrics) return next;

  const ratio = metrics.requests ? metrics.errors / metrics.requests : 0;
  const availableBacklog = metrics.backlog.filter((messages) => messages !== null);
  const backlogBelowThreshold = availableBacklog.some((messages) => messages < backlogMessages);
  const fullBacklogWindow = availableBacklog.length === backlogBuckets;
  incident("errors", metrics.requests ? metrics.errors >= minErrors && ratio >= errorRate : null,
    "Worker error rate", `${metrics.errors} failures in ${metrics.requests} HTTP invocations (${(100 * ratio).toFixed(1)}%).`,
    `${100 * errorRate}% with at least ${minErrors} failures`, workerMetrics, metricsWindow);
  incident("latency", metrics.requests >= fetchSample && metrics.p95Us !== null ? metrics.p95Us >= latencyUs : null,
    "Worker p95 latency", `p95 was ${Math.round(metrics.p95Us / 1000)} ms across ${metrics.requests} HTTP invocations.`,
    `${latencyUs / 1000} ms with at least ${fetchSample} invocations`, workerMetrics, metricsWindow);
  incident("backlog", backlogBelowThreshold ? false : fullBacklogWindow ? true : null,
    "refresh queue backlog", `Five-minute averages were ${availableBacklog.map(Math.round).join(", ")} queued messages.`,
    `${backlogMessages} queued messages in each of ${backlogBuckets} consecutive five-minute averages`,
    queueMetrics, metricsWindow);
  incident("lag", metrics.lagMs === null ? null : metrics.lagMs >= lagMs,
    "refresh queue lag", `Delivered messages waited an average of ${(metrics.lagMs / minute).toFixed(1)} minutes.`,
    `${lagMs / minute} minutes on average`, queueMetrics, metricsWindow);

  for (const time of [...new Set(metrics.cron)].sort((a, b) => a - b)) {
    if (next.cron.includes(time)) continue;
    enqueue("cron", time, "failed cron run", "Cloudflare recorded a failed scheduled invocation.",
      "one failed invocation", `${worker}/observability`);
    next.cron.push(time);
  }
  return next;
}

export async function sendAlert({ id, title, detail }) {
  // The delivery service deduplicates this ID if a send times out after acceptance.
  await deliver(process.env.OMB_CLI_BIN ?? "openmausbot", [
    "send", "--port", "8799", "Head of Engineering", "--task", "new", "--send-id", id,
    "--title", title, "--text", detail,
  ], { timeout: 30_000 });
}

export async function runCheck(environment, statePath, end, getMetrics, notify, dryRun = false) {
  let state = { environment, active: {}, cron: [], failures: 0, pending: [] };
  try {
    state = JSON.parse(await readFile(statePath, "utf8"));
    if (state?.environment !== environment || !state.active || !Array.isArray(state.cron) ||
      !Array.isArray(state.pending) || !Number.isInteger(state.failures) || state.failures < 0) {
      throw new Error("Invalid Worker alert state");
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Could not read Worker alert state");
      throw error;
    }
  }

  let metrics;
  try {
    metrics = await getMetrics();
  } catch (error) {
    if (dryRun) throw error;
    console.error("Could not read Cloudflare Worker or queue analytics");
  }

  const next = evaluate(state, environment, end, metrics);
  if (dryRun) {
    console.log(JSON.stringify({ metrics, alerts: next.pending }));
    return true;
  }

  const save = async () => {
    const temp = `${statePath}.tmp`;
    await writeFile(temp, JSON.stringify(next), { mode: 0o600 });
    await rename(temp, statePath);
  };

  // Commit the outbox before any delivery. An outage can resolve while a send is still pending.
  if (JSON.stringify(state) !== JSON.stringify(next)) await save();
  if (next.pending.length) {
    for (const alert of next.pending) await notify(alert);
    next.pending = [];
    await save();
  }
  return Boolean(metrics);
}

if (import.meta.main) {
  const [environment, statePath, mode, ...extra] = process.argv.slice(2);
  if (!Object.hasOwn(queues, environment) || !statePath || extra.length || (mode !== undefined && mode !== "--dry-run")) {
    console.error("Usage: check-worker-alerts.mjs staging|production <state file> [--dry-run]");
    process.exitCode = 1;
  } else {
    const end = evaluationEnd(Date.now());
    await runCheck(environment, statePath, end,
      () => readMetrics(environment, end, process.env.CF_ANALYTICS_TOKEN), sendAlert, mode === "--dry-run")
      .then((ok) => { if (!ok) process.exitCode = 1; })
      .catch(() => {
        // The API and delivery client can attach private response bodies to errors.
        console.error("Worker alert check failed");
        process.exitCode = 1;
      });
  }
}
