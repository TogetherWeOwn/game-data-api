import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const codes = [
  "billing_unlinked_paid_subscription",
  "billing_failed_checkout_needs_reconciliation",
  "billing_unmapped_price",
  "webhook_proof_rejected",
];
const day = 86_400_000;
const ingestionLag = 300_000;
const signupWindow = 30 * 60_000;
const signupFailureSpan = 5 * 60_000;
const signupCodes = ["signup_email_failed", "signup_link_failed", "signup_link_withdraw_failed"];
const limit = 100;
const equals = (key, value) => ({ key, value, type: "string", operation: "eq" });
const iso = (time) => new Date(time).toISOString();

class MonitorError extends Error {}

async function readEvents(
  account,
  token,
  worker,
  timeframe,
  request,
  queryId,
  allowedCodes,
  split,
) {
  let payload;
  try {
    const response = await request(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`,
      {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          queryId,
          dry: true,
          view: "events",
          limit,
          timeframe,
          parameters: {
            filters: [
              equals("$metadata.service", worker),
              equals("$metadata.type", "cf-worker"),
              {
                kind: "group",
                filterCombination: "or",
                filters: allowedCodes.map((code) => equals("code", code)),
              },
            ],
          },
        }),
      },
    );
    if (!response.ok) throw new Error();
    payload = await response.json();
  } catch {
    throw new MonitorError("Could not read Cloudflare Workers Logs");
  }
  const { count, events } = payload?.result?.events ?? {};
  if (
    payload?.success !== true ||
    payload.errors?.length ||
    !Array.isArray(events) ||
    !Number.isSafeInteger(count) ||
    count < events.length
  ) {
    throw new MonitorError("Cloudflare Workers Logs query failed or was incomplete");
  }
  if (count !== events.length || events.length >= limit) {
    if (split) return split(timeframe);
    throw new MonitorError("Cloudflare Workers Logs query failed or was incomplete");
  }
  return events.map((row) => {
    const code = row?.source?.code;
    const time = row?.timestamp;
    const metadata = row?.$metadata;
    if (
      !allowedCodes.includes(code) ||
      !Number.isSafeInteger(time) ||
      time < timeframe.from ||
      time > timeframe.to ||
      metadata?.service !== worker ||
      metadata.type !== "cf-worker" ||
      typeof metadata.id !== "string" ||
      !metadata.id ||
      metadata.id.length > 256
    ) {
      throw new MonitorError("Cloudflare returned an invalid Workers Logs record");
    }
    const fingerprint = createHash("sha256").update(metadata.id).digest("hex");
    return { fingerprint, code, timestamp: iso(time) };
  });
}

async function readPrevious(path, worker, observability) {
  let previous;
  try {
    previous = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new MonitorError("Could not read the previous billing report");
  }
  if (
    previous?.worker !== worker ||
    previous.observability !== observability ||
    !Array.isArray(previous.exceptions)
  ) {
    throw new MonitorError("The previous billing report has an invalid format, account or Worker");
  }
  return previous.exceptions.map((event) => {
    const { fingerprint, code, timestamp } = event ?? {};
    const time = Date.parse(timestamp);
    if (
      typeof fingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(fingerprint) ||
      !codes.includes(code) ||
      !Number.isFinite(time) ||
      timestamp !== iso(time)
    ) {
      throw new MonitorError("The previous billing report has an invalid record");
    }
    return { fingerprint, code, timestamp };
  });
}

async function saveReport(path, report) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } catch {
    await unlink(temp).catch(() => {});
    throw new MonitorError("Could not save the private monitor report");
  }
}

function monitorDashboard({ worker, path, account, token }) {
  if (
    !/^game-data-api-(staging|production)$/.test(worker) ||
    !path ||
    !/^[a-f0-9]{32}$/.test(account ?? "") ||
    !token
  ) {
    throw new MonitorError(
      "Specify a Game Data API Worker, report path and Workers Observability Read credentials",
    );
  }
  return `https://dash.cloudflare.com/${account}/workers/services/view/${worker}/production/observability`;
}

function summarize(codes, events, now) {
  return Object.fromEntries(
    codes.map((code) => {
      const matches = events.filter((event) => event.code === code);
      const oldest = matches[0]?.timestamp ?? null;
      return [
        code,
        {
          count: matches.length,
          oldest_at: oldest,
          oldest_age_seconds:
            oldest === null ? null : Math.floor((now - Date.parse(oldest)) / 1000),
        },
      ];
    }),
  );
}

export async function pollBilling({
  worker,
  path,
  account,
  token,
  dryRun = false,
  now = Date.now(),
  request = fetch,
}) {
  const observability = monitorDashboard({ worker, path, account, token });
  const to = now - ingestionLag;
  const from = to - day;
  const previous = await readPrevious(path, worker, observability);
  const events = await readEvents(
    account,
    token,
    worker,
    { from, to },
    request,
    "gda-billing-reconciliation",
    codes,
  );
  const windowStart = iso(from);
  const seen = new Map(
    previous
      .filter((event) => event.timestamp >= windowStart)
      .map((event) => [event.fingerprint, event]),
  );
  const fresh = new Set();
  for (const event of events) {
    if (seen.has(event.fingerprint)) continue;
    seen.set(event.fingerprint, event);
    fresh.add(event.fingerprint);
  }
  const exceptions = [...seen.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const windowEnd = iso(to);
  const signals = summarize(
    codes,
    exceptions.filter((event) => event.timestamp <= windowEnd),
    now,
  );
  const overview = {
    worker,
    window: { from: windowStart, to: windowEnd },
    observability,
    signals,
  };
  if (!dryRun) await saveReport(path, { ...overview, exceptions });
  return {
    ...overview,
    new_exceptions: exceptions
      .filter((event) => fresh.has(event.fingerprint))
      .map(({ code, timestamp }) => ({ code, timestamp })),
  };
}

async function readSignupState(path, worker, observability, to) {
  let previous;
  try {
    previous = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { started: null, pending: false, lastPoll: null };
    throw new MonitorError("The previous signup report has an invalid format, account or Worker");
  }
  const { incident_started_at: started, alert_pending: pending } = previous ?? {};
  const lastPoll = Date.parse(previous?.window?.to);
  if (
    previous?.worker !== worker ||
    previous.observability !== observability ||
    !Number.isSafeInteger(lastPoll) ||
    lastPoll > to ||
    typeof pending !== "boolean" ||
    (started === null
      ? pending
      : !Number.isSafeInteger(started) || started <= 0 || started > lastPoll)
  ) {
    throw new MonitorError("The previous signup report has an invalid format, account or Worker");
  }
  return { started, pending, lastPoll };
}

async function notifySignup(alert) {
  const { sendAlert } = await import("./check-worker-alerts.mjs");
  await sendAlert(alert);
}

export async function pollSignupDelivery({
  worker,
  path,
  account,
  token,
  dryRun = false,
  now = Date.now(),
  request = fetch,
  notify = notifySignup,
}) {
  const observability = monitorDashboard({ worker, path, account, token });
  const to = now - ingestionLag;
  const from = to - signupWindow;
  const previous = await readSignupState(path, worker, observability, to);
  const deadline = AbortSignal.timeout(45_000);
  let queries = 0;
  const requestWithDeadline = (url, init) =>
    request(url, { ...init, signal: AbortSignal.any([deadline, init.signal]) });
  const split = async ({ from, to }) => {
    const mid = Math.floor((from + to) / 2);
    if (mid <= from)
      throw new MonitorError("Cloudflare signup log result exceeded the poll budget");
    return [...(await query({ from, to: mid })), ...(await query({ from: mid, to }))];
  };
  const query = (window) => {
    if (++queries > 15 || deadline.aborted)
      throw new MonitorError("Cloudflare signup log result exceeded the poll budget");
    return readEvents(
      account,
      token,
      worker,
      window,
      requestWithDeadline,
      "gda-signup-delivery",
      signupCodes,
      split,
    );
  };
  let rows;
  try {
    rows = await query({ from, to });
  } catch (error) {
    if (!dryRun && previous.lastPoll !== null && to - previous.lastPoll >= signupWindow) {
      try {
        await notify({
          id: `gda-signup-query-${worker}-${previous.lastPoll}`,
          title: `Game Data API ${worker.split("-").at(-1)} signup logs monitor stale`,
          detail: `Signup failure logs could not be read. The last successful report window ended ${iso(previous.lastPoll)}. Check the private poll log and query the missed UTC interval in Workers Logs.\n${observability}`,
        });
      } catch {
        throw new MonitorError(
          "Signup log query failed and the monitor alert could not be delivered",
        );
      }
    }
    throw error;
  }
  const events = [...new Map(rows.map((row) => [row.fingerprint, row])).values()].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
  const failures = events.filter((event) => event.code !== "signup_link_withdraw_failed");
  const sustained =
    failures.length > 1 &&
    Date.parse(failures.at(-1).timestamp) - Date.parse(failures[0].timestamp) >= signupFailureSpan;
  const newIncident = sustained && previous.started === null;
  const started =
    failures.length > 0 || previous.pending
      ? (previous.started ?? (newIncident ? to : null))
      : null;
  const report = {
    worker,
    window: { from: iso(from), to: iso(to) },
    observability,
    signals: summarize(signupCodes, events, now),
    incident_started_at: started,
    alert_pending: previous.pending || newIncident,
  };
  if (dryRun) return report;
  await saveReport(path, report);
  if (!report.alert_pending) return report;
  try {
    await notify({
      id: `gda-signup-delivery-${worker}-${started}`,
      title: `Game Data API ${worker.split("-").at(-1)} signup delivery failures`,
      detail: `Signup link issuance or email delivery failed repeatedly at least five minutes apart within a 30-minute window ending ${iso(started)}. See the private signup delivery report and check Workers Logs and Cloudflare Email Service.\n${observability}`,
    });
  } catch {
    throw new MonitorError("Could not deliver the signup incident to ops");
  }
  report.alert_pending = false;
  if (failures.length === 0) report.incident_started_at = null;
  await saveReport(path, report);
  return report;
}

async function main() {
  const [worker, path, ...flags] = process.argv.slice(2);
  if (
    flags.some((flag) => flag !== "--dry-run" && flag !== "--signup") ||
    flags.length !== new Set(flags).size
  ) {
    throw new MonitorError(
      "Usage: node scripts/read-billing-reconciliation.mjs WORKER REPORT_PATH [--signup] [--dry-run]",
    );
  }
  const {
    CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_ACCOUNT_IDS,
    CLOUDFLARE_API_TOKEN: token,
  } = process.env;
  const account = CLOUDFLARE_ACCOUNT_ID ?? CLOUDFLARE_ACCOUNT_IDS;
  const poll = flags.includes("--signup") ? pollSignupDelivery : pollBilling;
  const { window, signals, new_exceptions, incident_started_at, alert_pending } = await poll({
    worker,
    path,
    account,
    token,
    dryRun: flags.includes("--dry-run"),
  });
  console.log(
    JSON.stringify({ worker, window, signals, new_exceptions, incident_started_at, alert_pending }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof MonitorError ? error.message : "Unexpected monitor failure");
    process.exitCode = 1;
  });
}
