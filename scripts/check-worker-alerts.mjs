#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const account = "209cf7dd678adfb683947dd7874d05af";
const queues = {
  staging: {
    refresh: "91a0d927004a4d5ba13ebc5f2bc2d384",
    saleDelivery: "8bc452e87f614a6184aa090769ebcbae",
    saleDeadLetter: "acbf6d65f63c49aca594fe5f85f4f9b4",
  },
  production: {
    refresh: "57914cb544d740719f094f6f9ae9d660",
    saleDelivery: "8e86063a0b99487b8035f7b53d4e3d98",
    saleDeadLetter: "1d9817f7210d438cbe5166c0d2550b9c",
  },
};
const minute = 60_000;
const poll = 5 * minute;
const metricsWindow = 15 * minute;
const backlogBuckets = metricsWindow / poll;
const incidentLookback = 3 * 60 * minute;
const deadLetterBuckets = incidentLookback / poll;
const fetchSample = 30;
const minErrors = 5;
const errorRate = 0.02;
const latencyUs = 1_000_000;
const backlogMessages = 3_500;
const lagMs = 35 * minute;
const saleLagMs = 10 * minute;
const saleAliases = new Set(["saleBacklog", "saleLag", "saleDeadLetters"]);
const failuresBeforeAlert = 3;
const minGateDenials = 20;
const gateDenialShare = 0.01;
const deliver = promisify(execFile);

const query = `
query WorkerAlerts($account: String!, $script: String!, $queue: String!,
                   $saleDelivery: String!, $saleDeadLetter: String!,
                   $start: Time!, $end: Time!, $incidentStart: Time!) {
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
    saleBacklog: queueBacklogAdaptiveGroups(limit: ${backlogBuckets}, filter: {
      queueId: $saleDelivery, datetime_geq: $start, datetime_lt: $end
    }) { dimensions { datetimeFiveMinutes } avg { messages } }
    saleLag: queueMessageOperationsAdaptiveGroups(limit: 1, filter: {
      queueId: $saleDelivery, actionType: "ReadMessage", datetime_geq: $start, datetime_lt: $end
    }) { avg { lagTime } }
    saleDeadLetters: queueMessageOperationsAdaptiveGroups(limit: ${deadLetterBuckets}, filter: {
      queueId: $saleDeadLetter, actionType: "WriteMessage", datetime_geq: $incidentStart, datetime_lt: $end
    }) { dimensions { datetimeFiveMinutes } sum { billableOperations } }
    cron: workersInvocationsAdaptive(limit: 120, filter: {
      scriptName: $script, eventType: "cron", status_neq: "success", isPreview: 0,
      datetime_geq: $incidentStart, datetime_lt: $end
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

function deadLetterSamples(rows, end) {
  if (!Array.isArray(rows) || rows.length > deadLetterBuckets) throw new Error("Missing Cloudflare dead-letter result");
  const seen = new Set();
  return rows.map((row) => {
    const time = Date.parse(row?.dimensions?.datetimeFiveMinutes);
    if (!Number.isInteger(time / poll) || time < end - incidentLookback || time >= end || seen.has(time)) {
      throw new Error("Invalid Cloudflare dead-letter bucket");
    }
    seen.add(time);
    // Queue payloads are small delivery pointers, each billed as one write operation.
    return { time, writes: measured([row], "sum", "billableOperations") };
  });
}

/**
 * Sum of the `denials` the Worker logged on `auth_gate_denied` lines in the window (see
 * src/auth-gate-log.ts). Needs a Workers Observability Read token, which the Analytics Read token lacks.
 */
export async function readGateDenials(environment, end, token, request = fetch) {
  if (!Object.hasOwn(queues, environment) || !token) throw new Error("Workers Observability configuration is missing");
  const response = await request(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      queryId: "gda-auth-gate-denials", dry: true, view: "calculations", limit: 1,
      timeframe: { from: end - metricsWindow, to: end },
      parameters: {
        filters: [
          { key: "$metadata.service", value: `game-data-api-${environment}`, type: "string", operation: "eq" },
          { key: "event", value: "auth_gate_denied", type: "string", operation: "eq" },
        ],
        calculations: [{ operator: "sum", key: "denials", keyType: "number" }],
      },
    }),
  });
  if (!response.ok) throw new Error(`Workers Logs returned HTTP ${response.status}`);
  const result = await response.json();
  const value = result?.result?.calculations?.[0]?.aggregates?.[0]?.value;
  if (result?.success === false || result?.errors?.length || !Number.isFinite(value) || value < 0) {
    throw new Error("Invalid Workers Logs result");
  }
  return value;
}

export async function readMetrics(environment, end, token, request = fetch) {
  if (!Object.hasOwn(queues, environment) || !token) throw new Error("Cloudflare analytics configuration is missing");
  const { refresh, saleDelivery, saleDeadLetter } = queues[environment];
  const iso = (when) => new Date(when).toISOString();
  const response = await request("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ query, variables: {
      account, script: `game-data-api-${environment}`, queue: refresh, saleDelivery, saleDeadLetter,
      start: iso(end - metricsWindow), end: iso(end), incidentStart: iso(end - incidentLookback),
    } }),
  });
  if (!response.ok) throw new Error(`Cloudflare analytics returned HTTP ${response.status}`);
  const result = await response.json();
  const accounts = result.data?.viewer?.accounts;
  if (accounts?.length !== 1 || result.errors?.some(({ path }) =>
    path?.[0] !== "viewer" || path[1] !== "accounts" || path[2] !== 0 || !saleAliases.has(path[3]))) {
    throw new Error("Cloudflare rejected the analytics query");
  }
  const row = accounts[0];
  const cron = row.cron?.map(({ dimensions }) => Date.parse(dimensions?.datetimeMinute));
  if (!cron || cron.length >= 120 || cron.some((time) => !Number.isInteger(time) ||
    time < end - incidentLookback || time >= end)) {
    throw new Error("Invalid Cloudflare cron result");
  }
  let sale = null;
  if (!result.errors?.length) {
    try {
      sale = {
        backlog: backlogSamples(row.saleBacklog, end),
        lagMs: measured(row.saleLag, "avg", "lagTime"),
        deadLetters: deadLetterSamples(row.saleDeadLetters, end),
      };
    } catch {
      // Bad sale analytics leave the existing Worker and refresh metrics usable.
    }
  }
  return {
    requests: measured(row.fetch, "sum", "requests", 0),
    errors: measured(row.errors, "sum", "requests", 0),
    p95Us: measured(row.fetch, "quantiles", "requestDurationP95"),
    backlog: backlogSamples(row.backlog, end),
    lagMs: measured(row.lag, "avg", "lagTime"),
    sale,
    cron,
  };
}

export function evaluate(state, environment, end, metrics) {
  const { active, pending } = state;
  const dashboard = `https://dash.cloudflare.com/${account}/workers`;
  const worker = `${dashboard}/services/view/game-data-api-${environment}/production`;
  const workerMetrics = `${worker}/metrics`;
  const queueMetrics = (id) => `${dashboard}/queues/view/${id}/metrics`;
  const { refresh, saleDelivery, saleDeadLetter } = queues[environment];
  const next = {
    environment,
    active: { ...active }, pending: [...pending],
    cron: state.cron.filter((time) => time >= end - incidentLookback),
    saleDeadLetterAt: (state.saleDeadLetterAt ?? []).filter((time) => time >= end - incidentLookback),
    failures: metrics?.sale ? 0 : Math.min(state.failures + 1, failuresBeforeAlert),
    gateFailures: !metrics ? (state.gateFailures ?? 0)
      : metrics.gateError ? Math.min((state.gateFailures ?? 0) + 1, failuresBeforeAlert) : 0,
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
    queueMetrics(refresh), metricsWindow);
  incident("lag", metrics.lagMs === null ? null : metrics.lagMs >= lagMs,
    "refresh queue lag", `Delivered messages waited an average of ${(metrics.lagMs / minute).toFixed(1)} minutes.`,
    `${lagMs / minute} minutes on average`, queueMetrics(refresh), metricsWindow);

  incident("gate-monitor", next.gateFailures >= failuresBeforeAlert, "gate denial monitor failing",
    "Workers Logs reads for auth_gate_denied failed. Check the Observability Read token and the ops monitor log.",
    `${failuresBeforeAlert} consecutive failed reads with CF_OBSERVABILITY_TOKEN set`, workerMetrics);

  // Logged denials are a floor: an isolate's last denials inside its 10 s interval go unlogged.
  // Total HTTP invocations stand in for keyed requests, so the share is an underestimate.
  const denials = metrics.gateDenials ?? null;
  const gateShare = denials !== null && metrics.requests ? denials / metrics.requests : null;
  incident("auth-gate", denials === null ? null : denials >= minGateDenials && (gateShare === null || gateShare >= gateDenialShare),
    "key-lookup gate denials",
    `${denials} requests with unrecognised API keys were refused by the per-IP gate${gateShare === null ? "" : ` (${(100 * gateShare).toFixed(1)}% of ${metrics.requests} HTTP invocations)`}. Filter Workers Logs to event auth_gate_denied for route, colo and address bucket.`,
    `${minGateDenials} denials and ${100 * gateDenialShare}% of HTTP invocations`, `${worker}/observability`, metricsWindow);

  if (metrics.sale) {
    const { backlog, lagMs: saleLag, deadLetters } = metrics.sale;
    const saleBacklogHeld = backlog.every((messages) => messages !== null && messages >= 1);
    const saleBacklogLow = backlog.some((messages) => messages !== null && messages < 1);
    const stalled = saleLag !== null ? saleLag >= saleLagMs : saleBacklogHeld ? true : saleBacklogLow ? false : null;
    const saleDetail = saleLag === null
      ? `No reads recorded. Five-minute average backlog samples were ${backlog.map(Math.round).join(", ")} messages.`
      : `Reads lagged by ${(saleLag / minute).toFixed(1)} minutes on average.`;
    incident("sale-stall", stalled, "price-drop webhook queue stalled", saleDetail,
      `${saleLagMs / minute} minutes of mean read lag or 15 minutes of sustained backlog without reads`,
      queueMetrics(saleDelivery), metricsWindow);

    for (const { time, writes } of [...deadLetters].sort((a, b) => a.time - b.time)) {
      if (writes < 1 || next.saleDeadLetterAt.includes(time)) continue;
      // Include later buckets already seen when Cloudflare reports an earlier bucket late.
      if (!next.saleDeadLetterAt.some((seen) => Math.abs(time - seen) <= metricsWindow)) {
        enqueue("sale-dead-letter", time + poll, "price-drop webhook queue retries exhausted",
          `Cloudflare counted ${writes} writes to the dead-letter queue.`,
          "one dead-letter write after three quiet five-minute buckets", queueMetrics(saleDeadLetter), poll);
      }
      next.saleDeadLetterAt.push(time);
    }
  }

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
  ], { timeout: 30_000, env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^CF_.*TOKEN$/.test(name))) });
}

export async function runCheck(environment, statePath, end, getMetrics, notify, dryRun = false) {
  let state = { environment, active: {}, cron: [], failures: 0, pending: [] };
  try {
    state = JSON.parse(await readFile(statePath, "utf8"));
    if (state?.environment !== environment || !state.active || !Array.isArray(state.cron) ||
      (state.saleDeadLetterAt !== undefined && (!Array.isArray(state.saleDeadLetterAt) ||
        state.saleDeadLetterAt.some((time) => !Number.isInteger(time / poll)))) ||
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
    if (!metrics.sale) console.error("Could not read Cloudflare sale queue analytics");
  } catch (error) {
    if (dryRun) throw error;
    console.error("Could not read Cloudflare Worker or queue analytics");
  }

  const next = evaluate(state, environment, end, metrics);
  if (dryRun) {
    if (!metrics.sale) throw new Error("Incomplete Cloudflare sale queue analytics");
    console.log(JSON.stringify({ queues: queues[environment], metrics, alerts: next.pending }));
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
  return Boolean(metrics?.sale);
}

if (import.meta.main) {
  const [environment, statePath, mode, ...extra] = process.argv.slice(2);
  if (!Object.hasOwn(queues, environment) || !statePath || extra.length || (mode !== undefined && mode !== "--dry-run")) {
    console.error("Usage: check-worker-alerts.mjs staging|production <state file> [--dry-run]");
    process.exitCode = 1;
  } else {
    const end = evaluationEnd(Date.now());
    await runCheck(environment, statePath, end, async () => {
      const metrics = await readMetrics(environment, end, process.env.CF_ANALYTICS_TOKEN);
      if (process.env.CF_OBSERVABILITY_TOKEN) {
        try {
          metrics.gateDenials = await readGateDenials(environment, end, process.env.CF_OBSERVABILITY_TOKEN);
        } catch (error) {
          if (mode === "--dry-run") throw error;
          // Only the gate alert depends on this read; the others keep working.
          metrics.gateError = true;
          console.error(`Could not read Workers Logs for key-lookup gate denials: ${error.message}`);
        }
      } else {
        console.error("Key-lookup gate alert is off: CF_OBSERVABILITY_TOKEN is not set");
      }
      return metrics;
    }, sendAlert, mode === "--dry-run")
      .then((ok) => {
        if (!ok) process.exitCode = 1;
        else if (mode !== "--dry-run") console.log(JSON.stringify({
          event: "worker_alert_poll", environment, end: new Date(end).toISOString(), queues: queues[environment],
        }));
      })
      .catch(() => {
        // The API and delivery client can attach private response bodies to errors.
        console.error("Worker alert check failed");
        process.exitCode = 1;
      });
  }
}
