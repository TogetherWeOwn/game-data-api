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
// Aliases whose failure leaves the Worker and refresh metrics usable and counts as a failed poll.
const optionalAliases = new Set(["saleBacklog", "saleLag", "saleDeadLetters", "d1Window", "d1Days"]);
const failuresBeforeAlert = 3;
const minGateDenials = 20;
const gateDenialShare = 0.01;
const deliver = promisify(execFile);

// Production D1 monitoring. Production only: shared staging pauses bulk collection and would page on noise.
// The database id is the production `database_id` in wrangler.jsonc; the test keeps them equal.
const d1Databases = { production: "a1dd15f5-a442-4fb8-8f1e-96eac721ce29" };
const dayMs = 24 * 60 * minute;
const d1WindowBuckets = 12;
const d1Windows = [{ buckets: 3, name: "15 minutes" }, { buckets: d1WindowBuckets, name: "60 minutes" }];
const baselineDays = 7;
const minBaselineDays = 3;
// A window alerts when its rows, scaled to 24 hours, reach this multiple of the 7-day median daily total.
const rateMultiple = 12;
// Day-to-date alerts at this multiple of the same median.
const dayMultiple = 3;
// Absolute floors apply with or without a baseline. Written: 15 minutes and 60 minutes are about 4x and 1.5x
// the busiest normal windows since the Dec 5 release (131,438 and 685,379), and 5,000,000 a day is the plan's
// day total. Read: three times the busiest normal windows since that release (4.8 M, 10.0 M, 96.3 M a day).
// Source: production D1 analytics, 5-minute buckets from Dec 3 18:15 to Dec 5 23:55 UTC (test fixture).
const d1Floors = {
  written: { "15 minutes": 500_000, "60 minutes": 1_000_000, day: 5_000_000 },
  read: { "15 minutes": 15_000_000, "60 minutes": 30_000_000, day: 300_000_000 },
};
// A metric that has just paged does not page again for a newly opened check inside the longest window.
const d1PageGap = d1WindowBuckets * poll;
const d1EscalationMultiple = 4;
const d1CheckKeys = [...d1Windows.map(({ name }) => name), "day"];
const d1Names = { written: "rows written", read: "rows read" };

const query = (withD1) => `
query WorkerAlerts($account: String!, $script: String!, $queue: String!,
                   $saleDelivery: String!, $saleDeadLetter: String!,
                   $start: Time!, $end: Time!, $incidentStart: Time!${withD1 ?
    ", $d1: String!, $d1Start: Time!, $d1DaysStart: Time!" : ""}) {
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
    }) { dimensions { datetimeMinute } }${withD1 ? `
    d1Window: d1AnalyticsAdaptiveGroups(limit: ${d1WindowBuckets}, filter: {
      databaseId: $d1, datetime_geq: $d1Start, datetime_lt: $end
    }) { dimensions { datetimeFiveMinutes } sum { rowsRead rowsWritten } }
    d1Days: d1AnalyticsAdaptiveGroups(limit: ${baselineDays + 2}, filter: {
      databaseId: $d1, datetime_geq: $d1DaysStart, datetime_lt: $end
    }) { dimensions { date } sum { rowsRead rowsWritten } }` : ""}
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

function d1Metrics(row, end) {
  const last = end - 1;
  const dayStart = Math.floor(last / dayMs) * dayMs;
  const windowStart = end - d1WindowBuckets * poll;
  if (!Array.isArray(row.d1Window) || row.d1Window.length === 0 || row.d1Window.length > d1WindowBuckets ||
    !Array.isArray(row.d1Days) || row.d1Days.length === 0 || row.d1Days.length > baselineDays + 2) {
    // The production database writes every hour. An empty hour is a gap in analytics, not a quiet database.
    throw new Error("Missing Cloudflare D1 result");
  }
  const five = Array(d1WindowBuckets).fill(null);
  for (const entry of row.d1Window) {
    const index = (Date.parse(entry?.dimensions?.datetimeFiveMinutes) - windowStart) / poll;
    if (!Number.isInteger(index) || index < 0 || index >= d1WindowBuckets || five[index] !== null) {
      throw new Error("Invalid Cloudflare D1 bucket");
    }
    five[index] = { read: measured([entry], "sum", "rowsRead"), written: measured([entry], "sum", "rowsWritten") };
  }
  const seen = new Set();
  const days = row.d1Days.map((entry) => {
    const day = entry?.dimensions?.date;
    const time = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
    if (!Number.isInteger(time / dayMs) || time < dayStart - baselineDays * dayMs || time > dayStart || seen.has(day)) {
      throw new Error("Invalid Cloudflare D1 day");
    }
    seen.add(day);
    return { day, read: measured([entry], "sum", "rowsRead"), written: measured([entry], "sum", "rowsWritten") };
  }).sort((a, b) => a.day.localeCompare(b.day));
  return { five, days };
}

export async function readMetrics(environment, end, token, request = fetch) {
  if (!Object.hasOwn(queues, environment) || !token) throw new Error("Cloudflare analytics configuration is missing");
  const { refresh, saleDelivery, saleDeadLetter } = queues[environment];
  const d1 = d1Databases[environment];
  const iso = (when) => new Date(when).toISOString();
  const dayStart = Math.floor((end - 1) / dayMs) * dayMs;
  const response = await request("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ query: query(Boolean(d1)), variables: {
      account, script: `game-data-api-${environment}`, queue: refresh, saleDelivery, saleDeadLetter,
      start: iso(end - metricsWindow), end: iso(end), incidentStart: iso(end - incidentLookback),
      ...(d1 && { d1, d1Start: iso(end - d1WindowBuckets * poll), d1DaysStart: iso(dayStart - baselineDays * dayMs) }),
    } }),
  });
  if (!response.ok) throw new Error(`Cloudflare analytics returned HTTP ${response.status}`);
  const result = await response.json();
  const accounts = result.data?.viewer?.accounts;
  if (accounts?.length !== 1 || result.errors?.some(({ path }) =>
    path?.[0] !== "viewer" || path[1] !== "accounts" || path[2] !== 0 || !optionalAliases.has(path[3]))) {
    throw new Error("Cloudflare rejected the analytics query");
  }
  const row = accounts[0];
  const failed = new Set(result.errors?.map(({ path }) => path[3]));
  const cron = row.cron?.map(({ dimensions }) => Date.parse(dimensions?.datetimeMinute));
  if (!cron || cron.length >= 120 || cron.some((time) => !Number.isInteger(time) ||
    time < end - incidentLookback || time >= end)) {
    throw new Error("Invalid Cloudflare cron result");
  }
  let sale = null;
  if (!["saleBacklog", "saleLag", "saleDeadLetters"].some((alias) => failed.has(alias))) {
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
  const metrics = {
    requests: measured(row.fetch, "sum", "requests", 0),
    errors: measured(row.errors, "sum", "requests", 0),
    p95Us: measured(row.fetch, "quantiles", "requestDurationP95"),
    backlog: backlogSamples(row.backlog, end),
    lagMs: measured(row.lag, "avg", "lagTime"),
    sale,
    cron,
  };
  if (d1) {
    // null means D1 analytics failed. The key is absent where D1 is not monitored.
    metrics.d1 = null;
    if (!failed.has("d1Window") && !failed.has("d1Days")) {
      try {
        metrics.d1 = d1Metrics(row, end);
      } catch {
        // Bad D1 analytics leave the Worker and queue metrics usable.
      }
    }
  }
  return metrics;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The windows of one D1 metric that sit at or above their limit. */
export function d1Check(metric, d1, end) {
  const dayStart = Math.floor((end - 1) / dayMs) * dayMs;
  const today = new Date(dayStart).toISOString().slice(0, 10);
  const prior = d1.days.filter(({ day }) => day < today).map((entry) => entry[metric]);
  const baseline = prior.length >= minBaselineDays ? median(prior) : null;
  const floors = d1Floors[metric];
  const checks = d1Windows.map(({ buckets, name }) => {
    const rows = d1.five.slice(-buckets).reduce((sum, bucket) => sum + (bucket ? bucket[metric] : 0), 0);
    const scaled = baseline === null ? 0 : rateMultiple * baseline * (buckets * poll) / dayMs;
    return { key: name, name: `${name} before ${new Date(end).toISOString()}`, rows, window: buckets * poll,
      limit: Math.ceil(Math.max(floors[name], scaled)) };
  });
  checks.push({
    key: "day", name: `UTC day ${today} so far`, rows: d1.days.find(({ day }) => day === today)?.[metric] ?? 0,
    window: end - dayStart, limit: Math.ceil(Math.max(floors.day, baseline === null ? 0 : dayMultiple * baseline)),
  });
  const over = checks.filter(({ rows, limit }) => rows >= limit);
  return { today, baseline, baselineDays: prior.length, checks, over };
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
    gateFailures: !metrics ? (state.gateFailures ?? 0)
      : metrics.gateError ? Math.min((state.gateFailures ?? 0) + 1, failuresBeforeAlert) : 0,
    d1Alerts: { ...state.d1Alerts },
    // A poll with missing sale or D1 analytics counts as failed; D1 is absent from metrics where it is not monitored.
    failures: complete(metrics) ? 0 : Math.min(state.failures + 1, failuresBeforeAlert),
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

  if (metrics.d1) {
    for (const metric of ["written", "read"]) {
      const { baseline, baselineDays: days, checks, over } = d1Check(metric, metrics.d1, end);
      // The 15-minute, 60-minute and day checks each open when they cross their limit and close once they fall
      // under a quarter of it. A newly opened check pages unless the metric paged within the last hour, so one
      // burst that grows from the 15-minute window into the 60-minute total, and a burst that crosses midnight
      // UTC, page once. Inside that hour a check that opens at four times its limit still pages, so a runaway
      // that follows a small alert is not hidden. The day total crossing its limit does not page a metric that
      // already paged that UTC day.
      const saved = next.d1Alerts[metric];
      const open = new Set(saved?.open);
      const held = checks.filter(({ key, rows, limit }) => rows >= limit || (open.has(key) && rows >= limit / 4))
        .map(({ key }) => key);
      const dayStart = Math.floor((end - 1) / dayMs) * dayMs;
      const paged = Number.isInteger(saved?.paged) && saved.paged <= end ? saved.paged : undefined;
      const fresh = over.filter(({ key }) => !open.has(key));
      const pages = fresh.some(({ key, rows, limit }) => paged === undefined || end - paged >= d1PageGap
        ? !(key === "day" && paged >= dayStart) : rows >= d1EscalationMultiple * limit);
      next.d1Alerts[metric] = { open: held, ...(paged !== undefined && { paged }) };
      if (!pages) continue;
      next.d1Alerts[metric].paged = end;
      const peak = metrics.d1.five.reduce((best, bucket, index) =>
        bucket && bucket[metric] > best.rows ? { rows: bucket[metric], index } : best, { rows: -1, index: 0 });
      const rows = (count) => count.toLocaleString("en-US");
      const peakTime = new Date(end - (d1WindowBuckets - peak.index) * poll).toISOString();
      enqueue(`d1-${metric}`, end, `D1 ${d1Names[metric]} above the 7-day baseline`,
        `${over.map(({ name, rows: count, limit }) => `${rows(count)} in the ${name} (limit ${rows(limit)})`).join("; ")}. ` +
        `The busiest five minutes of the last hour started ${peakTime} with ${rows(peak.rows)}. ` +
        (baseline === null ? `No 7-day baseline yet (${days} prior day${days === 1 ? "" : "s"} of data, ${minBaselineDays} needed), so only the fixed limits apply.`
          : `The 7-day median is ${rows(Math.round(baseline))} a day over ${days} days.`),
        `${rateMultiple}x the 7-day median daily total scaled to the window, day to date ${dayMultiple}x, never below ` +
        `${Object.entries(d1Floors[metric]).map(([name, floor]) => `${rows(floor)} (${name})`).join(", ")}`,
        `${dashboard}/d1/databases/${d1Databases[environment]}/metrics`,
        Math.min(...over.map(({ window }) => window)));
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

function validD1Alerts(alerts) {
  return alerts !== null && typeof alerts === "object" && Object.entries(alerts).every(([metric, entry]) =>
    Object.hasOwn(d1Names, metric) && Array.isArray(entry?.open) && entry.open.every((key) => d1CheckKeys.includes(key)) &&
    (entry.paged === undefined || (Number.isSafeInteger(entry.paged) && entry.paged % poll === 0)));
}

/** True when every analytics source the environment is expected to report was read. */
const complete = (metrics) => Boolean(metrics?.sale) && metrics.d1 !== null;

export async function runCheck(environment, statePath, end, getMetrics, notify, dryRun = false) {
  let state = { environment, active: {}, cron: [], failures: 0, pending: [] };
  try {
    state = JSON.parse(await readFile(statePath, "utf8"));
    if (state?.environment !== environment || !state.active || !Array.isArray(state.cron) ||
      (state.saleDeadLetterAt !== undefined && (!Array.isArray(state.saleDeadLetterAt) ||
        state.saleDeadLetterAt.some((time) => !Number.isInteger(time / poll)))) ||
      (state.d1Alerts !== undefined && !validD1Alerts(state.d1Alerts)) ||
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
    if (metrics.d1 === null) console.error("Could not read Cloudflare D1 analytics");
  } catch (error) {
    if (dryRun) throw error;
    console.error("Could not read Cloudflare Worker or queue analytics");
  }

  const next = evaluate(state, environment, end, metrics);
  if (dryRun) {
    if (!complete(metrics)) throw new Error("Incomplete Cloudflare sale queue or D1 analytics");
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
  return complete(metrics);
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
