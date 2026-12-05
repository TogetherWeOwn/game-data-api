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
const limit = 100;
const equals = (key, value) => ({ key, value, type: "string", operation: "eq" });
const iso = (time) => new Date(time).toISOString();

async function readEvents(account, token, worker, timeframe, request) {
  let payload;
  try {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        queryId: "gda-billing-reconciliation", dry: true, view: "events", limit, timeframe,
        parameters: { filters: [
          equals("$metadata.service", worker),
          equals("$metadata.type", "cf-worker"),
          { kind: "group", filterCombination: "or", filters: codes.map((code) => equals("code", code)) },
        ] },
      }),
    });
    if (!response.ok) throw new Error();
    payload = await response.json();
  } catch {
    throw new Error("Could not read Cloudflare Workers Logs");
  }
  const { count, events } = payload?.result?.events ?? {};
  if (payload?.success !== true || payload.errors?.length || !Array.isArray(events) ||
      count !== events.length || events.length >= limit) {
    throw new Error("Cloudflare Workers Logs query failed or was incomplete");
  }
  return events.map((row) => {
    const code = row?.source?.code;
    const time = row?.timestamp;
    const metadata = row?.$metadata;
    if (!codes.includes(code) || !Number.isSafeInteger(time) || time < timeframe.from || time > timeframe.to ||
        metadata?.service !== worker || metadata.type !== "cf-worker" ||
        typeof metadata.id !== "string" || !metadata.id || metadata.id.length > 256) {
      throw new Error("Cloudflare returned an invalid billing log record");
    }
    // The fingerprint identifies a Workers Logs record and never uses billing fields.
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
    throw new Error("Could not read the previous billing report");
  }
  if (previous?.worker !== worker || previous.observability !== observability || !Array.isArray(previous.exceptions)) {
    throw new Error("The previous billing report has an invalid format, account or Worker");
  }
  return previous.exceptions.map((event) => {
    const { fingerprint, code, timestamp } = event ?? {};
    const time = Date.parse(timestamp);
    if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint) ||
        !codes.includes(code) || !Number.isFinite(time) || timestamp !== iso(time)) {
      throw new Error("The previous billing report has an invalid record");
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
    throw new Error("Could not save the private billing report");
  }
}

export async function pollBilling({ worker, path, account, token, dryRun = false, now = Date.now(), request = fetch }) {
  if (!/^game-data-api-(staging|production)$/.test(worker) || !path ||
      !/^[a-f0-9]{32}$/.test(account ?? "") || !token) {
    throw new Error("Specify a Game Data API Worker, report path and Workers Observability Read credentials");
  }
  const to = now - ingestionLag;
  const from = to - day;
  const observability = `https://dash.cloudflare.com/${account}/workers/services/view/${worker}/production/observability`;
  const previous = await readPrevious(path, worker, observability);
  const events = await readEvents(account, token, worker, { from, to }, request);
  const windowStart = iso(from);
  const seen = new Map(previous.filter((event) => event.timestamp >= windowStart).map((event) => [event.fingerprint, event]));
  const fresh = new Set();
  for (const event of events) {
    if (seen.has(event.fingerprint)) continue;
    seen.set(event.fingerprint, event);
    fresh.add(event.fingerprint);
  }
  const exceptions = [...seen.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const windowEnd = iso(to);
  const signals = Object.fromEntries(codes.map((code) => {
    const matches = exceptions.filter((event) => event.code === code && event.timestamp <= windowEnd);
    const oldest = matches[0]?.timestamp ?? null;
    return [code, { count: matches.length, oldest_at: oldest, oldest_age_seconds: oldest === null ? null : Math.floor((now - Date.parse(oldest)) / 1000) }];
  }));
  const overview = {
    worker,
    window: { from: windowStart, to: windowEnd },
    observability,
    signals,
  };
  if (!dryRun) await saveReport(path, { ...overview, exceptions });
  return {
    ...overview,
    new_exceptions: exceptions.filter((event) => fresh.has(event.fingerprint)).map(({ code, timestamp }) => ({ code, timestamp })),
  };
}

async function main() {
  const [worker, path, flag, extra] = process.argv.slice(2);
  if ((flag !== undefined && flag !== "--dry-run") || extra !== undefined) {
    throw new Error("Usage: node scripts/read-billing-reconciliation.mjs WORKER REPORT_PATH [--dry-run]");
  }
  const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ACCOUNT_IDS, CLOUDFLARE_API_TOKEN: token } = process.env;
  const account = CLOUDFLARE_ACCOUNT_ID ?? CLOUDFLARE_ACCOUNT_IDS;
  const report = await pollBilling({ worker, path, account, token, dryRun: flag === "--dry-run" });
  console.log(JSON.stringify(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
