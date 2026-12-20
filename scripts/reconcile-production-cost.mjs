import { createHash, createHmac } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const api = "https://api.cloudflare.com/client/v4";
const dayMs = 86_400_000;
const worker = "game-data-api-production";
export const productionDatabase = "a1dd15f5-a442-4fb8-8f1e-96eac721ce29";
export const bucket = "game-data-api-production-data";
const costKey = "operator/scorecard-cost-v1.json";
export const aiTag = "game-data-api:live:";
export const tolerance = 0.005;
const gbMonthBytes = 30 * 10 ** 9;

const r2ClassA = new Set([
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
]);
const r2ClassB = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);

const storageLines = new Set(["D1 - Storage", "R2 Data Storage", "Durable Objects SQL Storage"]);
export const meteredLines = [
  ["D1 - Rows Written", "d1RowsWritten"],
  ["D1 - Rows Read", "d1RowsRead"],
  ["D1 - Storage", "d1Storage"],
  ["Queues - Standard operations", "queueOperations"],
  ["R2 Storage Class A Operations", "r2ClassA"],
  ["R2 Storage Class B Operations", "r2ClassB"],
  ["R2 Data Storage", "r2Storage"],
  ["Workers Standard Requests", "workerRequests"],
  ["Workers CPU ms", "workerCpuMs"],
  ["Durable Objects Compute Requests", "doRequests"],
  ["Durable Objects Compute Duration", "doDuration"],
  ["Durable Objects Storage Rows Read", "doRowsRead"],
  ["Durable Objects Storage Rows Written", "doRowsWritten"],
  ["Durable Objects SQL Storage", "doSqlStorage"],
];
const aiLine = "Regular Twitch Neurons";
const unusedServices = [
  "Artifacts ",
  "Container ",
  "Cache Reserve ",
  "Dynamic Workers ",
  "Stream ",
  "Smart Shield ",
  "KV ",
  "Workflow ",
  "Images ",
  "Browser Rendering",
  "Vectorize",
  "Hyperdrive",
  "Pipelines",
  "Zero Trust",
  "Load Balancing",
  "Spectrum",
];
// A charge day counts as landed once these daily account rows exist; later rows can still arrive and the next run picks them up.
const landedLines = [
  "D1 - Rows Written",
  "D1 - Rows Read",
  "Queues - Standard operations",
  "R2 Data Storage",
  "Workers Standard Requests",
  "Workers CPU ms",
  "Durable Objects Compute Requests",
];

const isQuantity = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayStart = (value) => {
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms))
    throw new Error(`Invalid UTC day: ${value}`);
  return ms;
};
const daysOf = (start, end) =>
  Array.from({ length: (dayStart(end) - dayStart(start)) / dayMs }, (_, i) =>
    day(dayStart(start) + i * dayMs),
  );

export function indexBilling(receipts, days) {
  const wanted = new Set(days);
  const rows = new Map();
  for (const receipt of receipts) {
    const seen = new Set();
    if (receipt?.success !== true || receipt.errors?.length || !Array.isArray(receipt.result)) {
      throw new Error("Use successful Cloudflare v1 Billable Usage receipts");
    }
    for (const row of receipt.result) {
      const charged = row.ChargePeriodStart?.slice(0, 10);
      if (!wanted.has(charged)) continue;
      if (
        row.ChargePeriodStart !== `${charged}T00:00:00Z` ||
        row.ChargePeriodEnd !== `${day(dayStart(charged) + dayMs)}T00:00:00Z` ||
        row.BillingCurrency !== "USD" ||
        row.ChargeCategory !== "Usage" ||
        row.ResourceId ||
        !isQuantity(row.BilledCost) ||
        !isQuantity(row.ConsumedQuantity) ||
        typeof row.ServiceName !== "string"
      ) {
        throw new Error(`Unsupported billing row on ${charged}: ${row.ServiceName}`);
      }
      const key = `${charged}|${row.ServiceName}`;
      if (seen.has(key)) throw new Error(`Duplicate billing row for ${key}`);
      seen.add(key);
      const prior = rows.get(key);
      if (
        prior &&
        (prior.BilledCost !== row.BilledCost || prior.ConsumedQuantity !== row.ConsumedQuantity)
      ) {
        throw new Error(`Conflicting billing rows for ${key}`);
      }
      rows.set(key, row);
    }
  }
  return days.map((charged) =>
    [...rows.values()].filter((row) => row.ChargePeriodStart.startsWith(charged)),
  );
}

export const landed = (rows) =>
  landedLines.every((prefix) => rows.some((row) => row.ServiceName.startsWith(prefix)));

function share(row, measured, convert) {
  const billed = convert ? row.ConsumedQuantity * gbMonthBytes : row.ConsumedQuantity;
  const { production, account } = measured;
  if (!isQuantity(production) || !isQuantity(account) || account < production)
    return { usd: null, reason: "invalid_measurement" };
  if (row.BilledCost === 0) return { usd: 0, reason: "billed_zero" };
  if (!(account > 0)) return { usd: null, reason: "no_account_usage_measured" };
  if (Math.abs(account - billed) > tolerance * Math.max(billed, account))
    return { usd: null, reason: "account_usage_differs_from_billed" };
  if (production === 0) return { usd: 0, reason: "no_production_usage" };
  return { usd: (row.BilledCost * production) / account, reason: "split_by_production_share" };
}

export function reconcileCost({ start, end, billing, usage }) {
  const days = daysOf(start, end);
  if (!days.length) throw new Error("Use at least one whole UTC day");
  const byDay = indexBilling(billing, days);
  const lines = [];
  const add = (charged, row, line, measured, { usd, reason }, component) =>
    lines.push({
      day: charged,
      line,
      component,
      production: measured?.production ?? null,
      account: measured?.account ?? null,
      billedConsumed: row?.ConsumedQuantity ?? null,
      accountBilledUsd: row?.BilledCost ?? null,
      attributableUsd: usd,
      reason,
    });
  days.forEach((charged, i) => {
    const rows = byDay[i];
    if (!landed(rows)) throw new Error(`Billing for ${charged} has not landed`);
    const measuredDay = usage[charged];
    if (!measuredDay?.ai) throw new Error(`Missing usage for ${charged}`);
    for (const [prefix, metric] of meteredLines) {
      const measured = measuredDay[metric];
      if (!measured) throw new Error(`Missing ${metric} usage for ${charged}`);
      const row = rows.find((item) => item.ServiceName.startsWith(prefix));
      const result = row
        ? share(row, measured, storageLines.has(prefix))
        : measured.production === 0
          ? { usd: 0, reason: "no_billed_row_no_production_usage" }
          : { usd: null, reason: "absent_billed_row" };
      add(charged, row, row?.ServiceName ?? prefix, measured, result, "infrastructure");
    }
    const aiRow = rows.find((item) => item.ServiceName.startsWith(aiLine));
    add(
      charged,
      aiRow,
      aiRow?.ServiceName ?? aiLine,
      measuredDay.ai,
      aiRow
        ? share(aiRow, measuredDay.ai, false)
        : measuredDay.ai.production === 0
          ? { usd: 0, reason: "no_billed_row_no_production_usage" }
          : { usd: null, reason: "absent_billed_row" },
      "ai",
    );
    const known = new Set(lines.filter((line) => line.day === charged).map((line) => line.line));
    for (const row of rows) {
      if (known.has(row.ServiceName)) continue;
      const result =
        row.BilledCost === 0
          ? { usd: 0, reason: "billed_zero" }
          : unusedServices.some((prefix) => row.ServiceName.startsWith(prefix))
            ? { usd: 0, reason: "no_production_resource" }
            : { usd: null, reason: "no_production_identifier" };
      add(charged, row, row.ServiceName, null, result, "infrastructure");
    }
  });
  const component = (name) => {
    const items = lines.filter((line) => line.component === name);
    const usd = items.reduce((sum, line) => sum + (line.attributableUsd ?? 0), 0);
    return {
      usd,
      cents: Math.round(usd * 100),
      gaps: items.filter((line) => line.attributableUsd === null),
    };
  };
  const infrastructure = component("infrastructure");
  const ai = component("ai");
  const amount = (cents) => ({ usdCents: cents, basis: "billing_attribution" });
  const scorecard = {
    mode: "live",
    start: `${start}T00:00:00.000Z`,
    end: `${end}T00:00:00.000Z`,
    infrastructure: infrastructure.gaps.length ? null : amount(infrastructure.cents),
    ...(infrastructure.gaps.length ? { infrastructureSubtotal: amount(infrastructure.cents) } : {}),
    ai: ai.gaps.length ? null : amount(ai.cents),
  };
  return {
    scorecard,
    lines,
    summary: {
      start,
      end,
      days: days.length,
      infrastructureUsd: infrastructure.usd,
      aiUsd: ai.usd,
      gaps: [...infrastructure.gaps, ...ai.gaps].map(({ day: charged, line, reason }) => ({
        day: charged,
        line,
        reason,
      })),
      monthlyRunRateUsdCents:
        scorecard.infrastructure && scorecard.ai
          ? Math.round(((infrastructure.cents + ai.cents) * 30) / days.length)
          : null,
    },
  };
}

async function cf(label, path, token, request, body) {
  const response = await request(`${api}${path}`, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.errors?.length)
    throw new Error(`Cloudflare API ${label} failed (${Number(response.status)})`);
  return payload;
}

async function paged(label, path, token, request) {
  const items = [];
  for (let page = 1; ; page++) {
    const payload = await cf(
      label,
      `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      token,
      request,
    );
    items.push(...payload.result);
    if (payload.result.length < 100) return items;
  }
}

export function billingCycles(anchorDay, start, end) {
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 28)
    throw new Error(`Unsupported billing cycle anchor day ${anchorDay}`);
  const cycles = [];
  const first = new Date(dayStart(start));
  let cursor = Date.UTC(
    first.getUTCFullYear(),
    first.getUTCMonth() - (first.getUTCDate() < anchorDay ? 1 : 0),
    anchorDay,
  );
  while (cursor < dayStart(end)) {
    const next = new Date(cursor);
    const following = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, anchorDay);
    cycles.push({ from: day(cursor), to: day(following) });
    cursor = following;
  }
  return cycles;
}

async function readBilling(account, token, start, end, request) {
  const info = await cf(
    "billable-usage/info",
    `/accounts/${account}/billable-usage/info`,
    token,
    request,
  );
  const anchors = new Set(
    info.result?.subscriptions?.map((item) =>
      new Date(item.billing_cycle_anchor_timestamp).getUTCDate(),
    ),
  );
  if (anchors.size !== 1) throw new Error("Expected one billing cycle anchor");
  const [anchorDay] = anchors;
  // v1 Billable Usage returns whole billing cycles only when a request starts on the cycle anchor.
  return Promise.all(
    billingCycles(anchorDay, start, end).map(({ from, to }) =>
      cf(
        "billable-usage",
        `/accounts/${account}/billable-usage?from=${from}&to=${to}`,
        token,
        request,
      ),
    ),
  );
}

const datasets = {
  workers: [
    "workersInvocationsAdaptive",
    "sum{requests cpuTimeUs} dimensions{date scriptName eventType}",
    true,
  ],
  d1: ["d1AnalyticsAdaptiveGroups", "sum{rowsRead rowsWritten} dimensions{date databaseId}"],
  d1Storage: ["d1StorageAdaptiveGroups", "max{databaseSizeBytes} dimensions{date databaseId}"],
  r2Operations: [
    "r2OperationsAdaptiveGroups",
    "sum{requests} dimensions{date actionType actionStatus storageClass}",
  ],
  queues: [
    "queueMessageOperationsAdaptiveGroups",
    "sum{billableOperations} dimensions{date queueId}",
  ],
  doInvocations: [
    "durableObjectsInvocationsAdaptiveGroups",
    "sum{requests} dimensions{date scriptName}",
    true,
  ],
  doPeriodic: [
    "durableObjectsPeriodicGroups",
    "sum{duration rowsRead rowsWritten} dimensions{date namespaceId}",
  ],
  doSql: ["durableObjectsSqlStorageGroups", "max{storedBytes} dimensions{date namespaceId}"],
  ai: ["aiInferenceAdaptiveGroups", "sum{totalNeurons} dimensions{date tag}"],
};
const graphLimit = 9_000;

async function graph(account, token, request, name, fields, from, to, extra = "") {
  const query = `{viewer{accounts(filter:{accountTag:"${account}"}){${name}(limit:${graphLimit},filter:{datetime_geq:"${from}",datetime_lt:"${to}"${extra}}){${fields}}}}}`;
  const payload = await cf("graphql", "/graphql", token, request, { query });
  const rows = payload.data?.viewer?.accounts?.[0]?.[name];
  if (!Array.isArray(rows) || rows.length >= graphLimit)
    throw new Error(`GraphQL ${name} returned an incomplete result`);
  return rows;
}

// Adding null would count an unmeasured sum as 0. NaN carries through to an invalid_measurement gap.
const quantityOrNaN = (value) => (isQuantity(value) ? value : NaN);

export function normalizeUsage(days, raw, production) {
  const usage = Object.fromEntries(
    days.map((charged) => [
      charged,
      Object.fromEntries(
        [...meteredLines.map(([, metric]) => metric), "ai"].map((metric) => [
          metric,
          { production: 0, account: 0 },
        ]),
      ),
    ]),
  );
  const add = (charged, metric, value, isProduction) => {
    if (!usage[charged]) return;
    const quantity = quantityOrNaN(value);
    usage[charged][metric].account += quantity;
    if (isProduction) usage[charged][metric].production += quantity;
  };
  for (const row of raw.workers) {
    const { date, eventType, scriptName } = row.dimensions;
    add(date, "workerCpuMs", quantityOrNaN(row.sum.cpuTimeUs) / 1000, scriptName === worker);
    if (eventType !== "tail") add(date, "workerRequests", row.sum.requests, scriptName === worker);
  }
  for (const row of raw.d1) {
    const isProduction = row.dimensions.databaseId === productionDatabase;
    add(row.dimensions.date, "d1RowsRead", row.sum.rowsRead, isProduction);
    add(row.dimensions.date, "d1RowsWritten", row.sum.rowsWritten, isProduction);
  }
  for (const row of raw.d1Storage)
    add(
      row.dimensions.date,
      "d1Storage",
      row.max.databaseSizeBytes,
      row.dimensions.databaseId === productionDatabase,
    );
  // Account R2 operations are read without the bucket dimension to stay under the row limit; production rows are a separate read.
  for (const [rows, isProduction] of [
    [raw.r2Operations, false],
    [raw.r2OperationsProduction, true],
  ]) {
    for (const row of rows) {
      const { date, actionType, actionStatus, storageClass } = row.dimensions;
      if (storageClass !== "Standard" || !usage[date]) continue;
      const metric =
        r2ClassA.has(actionType) && actionStatus === "success"
          ? "r2ClassA"
          : r2ClassB.has(actionType) && (actionStatus === "success" || actionStatus === "userError")
            ? "r2ClassB"
            : null;
      if (metric)
        usage[date][metric][isProduction ? "production" : "account"] += quantityOrNaN(
          row.sum.requests,
        );
    }
  }
  // Billed R2 storage matches the sum of each bucket's daily peak of timestamped payload-plus-metadata samples.
  const peaks = new Map();
  for (const row of raw.r2Storage) {
    const key = `${row.dimensions.datetime.slice(0, 10)}|${row.dimensions.bucketName}`;
    const bytes = quantityOrNaN(row.max.payloadSize) + quantityOrNaN(row.max.metadataSize);
    peaks.set(key, Math.max(peaks.get(key) ?? 0, bytes));
  }
  for (const [key, bytes] of peaks) {
    const [charged, bucketName] = key.split("|");
    add(charged, "r2Storage", bytes, bucketName === bucket);
  }
  for (const row of raw.queues)
    add(
      row.dimensions.date,
      "queueOperations",
      row.sum.billableOperations,
      production.queues.includes(row.dimensions.queueId),
    );
  for (const row of raw.doInvocations)
    add(row.dimensions.date, "doRequests", row.sum.requests, row.dimensions.scriptName === worker);
  for (const row of raw.doPeriodic) {
    const isProduction = production.namespaces.includes(row.dimensions.namespaceId);
    add(row.dimensions.date, "doDuration", row.sum.duration, isProduction);
    add(row.dimensions.date, "doRowsRead", row.sum.rowsRead, isProduction);
    add(row.dimensions.date, "doRowsWritten", row.sum.rowsWritten, isProduction);
  }
  for (const row of raw.doSql)
    add(
      row.dimensions.date,
      "doSqlStorage",
      row.max.storedBytes,
      production.namespaces.includes(row.dimensions.namespaceId),
    );
  for (const row of raw.ai)
    add(
      row.dimensions.date,
      "ai",
      row.sum.totalNeurons,
      row.dimensions.tag?.startsWith(aiTag) ?? false,
    );
  for (const charged of days) {
    if (
      usage[charged].workerRequests.production === 0 ||
      usage[charged].d1RowsWritten.production === 0
    ) {
      throw new Error(
        `No production Worker or D1 usage on ${charged}; check the production identifiers`,
      );
    }
  }
  return usage;
}

export async function collect({ account, token, start, end, billing: read, request = fetch }) {
  const from = `${start}T00:00:00Z`;
  const to = `${end}T00:00:00Z`;
  const [billing, queues, namespaces] = await Promise.all([
    read ?? readBilling(account, token, start, end, request),
    paged("queues", `/accounts/${account}/queues`, token, request),
    paged(
      "durable_objects/namespaces",
      `/accounts/${account}/workers/durable_objects/namespaces`,
      token,
      request,
    ),
  ]);
  const production = {
    queues: queues
      .filter((queue) => queue.queue_name.startsWith(`${worker}-`))
      .map((queue) => queue.queue_id)
      .sort(),
    namespaces: namespaces
      .filter((namespace) => namespace.script === worker)
      .map((namespace) => namespace.id)
      .sort(),
  };
  if (!production.queues.length || !production.namespaces.length)
    throw new Error("Production queues or Durable Object namespaces not found");
  const raw = {};
  await Promise.all(
    Object.entries(datasets).map(async ([key, [name, fields, invocations]]) => {
      raw[key] = await graph(
        account,
        token,
        request,
        name,
        fields,
        from,
        to,
        invocations ? ",isPreview:0" : "",
      );
    }),
  );
  raw.r2OperationsProduction = await graph(
    account,
    token,
    request,
    ...datasets.r2Operations,
    from,
    to,
    `,bucketName:"${bucket}"`,
  );
  raw.r2Storage = [];
  for (let at = Date.parse(from); at < Date.parse(to); at += 3 * 3_600_000) {
    raw.r2Storage.push(
      ...(await graph(
        account,
        token,
        request,
        "r2StorageAdaptiveGroups",
        "max{payloadSize metadataSize} dimensions{datetime bucketName}",
        new Date(at).toISOString(),
        new Date(at + 3 * 3_600_000).toISOString(),
        ',storageClass:"Standard"',
      )),
    );
  }
  const days = daysOf(start, end);
  return { start, end, billing, production, usage: normalizeUsage(days, raw, production) };
}

function sign(key, value) {
  return createHmac("sha256", key).update(value).digest();
}

// R2 S3 API with the bucket-scoped API token: access key = token ID, secret = SHA-256 of the token value.
export async function r2({
  account,
  tokenId,
  token,
  method,
  key,
  body,
  request = fetch,
  now = new Date(),
}) {
  const host = `${account}.r2.cloudflarestorage.com`;
  const path = `/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const date = stamp.slice(0, 8);
  const payloadHash = createHash("sha256")
    .update(body ?? "")
    .digest("hex");
  const headers = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": stamp,
    ...(body ? { "content-type": "application/json" } : {}),
  };
  const names = Object.keys(headers).sort();
  const canonical = [
    method,
    path,
    "",
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = [
    "AWS4-HMAC-SHA256",
    stamp,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  const secret = createHash("sha256").update(token).digest("hex");
  const signingKey = ["auto", "s3", "aws4_request"].reduce(sign, sign(`AWS4${secret}`, date));
  const response = await request(`https://${host}${path}`, {
    method,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: {
      ...Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "host")),
      authorization: `AWS4-HMAC-SHA256 Credential=${tokenId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${createHmac("sha256", signingKey).update(toSign).digest("hex")}`,
    },
  });
  if ((method === "GET" || method === "DELETE") && response.status === 404) return null;
  if (!response.ok) throw new Error(`R2 ${method} ${key} failed (${response.status})`);
  return method === "GET" ? response.text() : "";
}

const sameWindow = (a, b) =>
  ["start", "end", "infrastructure", "infrastructureSubtotal", "ai"].every(
    (field) => JSON.stringify(a?.[field] ?? null) === JSON.stringify(b?.[field] ?? null),
  );

export async function publish({ scorecard, out, env, request = fetch }) {
  if (!env.GDA_URL || !env.GDA_ADMIN_TOKEN)
    throw new Error("Set GDA_URL and GDA_ADMIN_TOKEN to verify a publication");
  const access = {
    account: env.CF_ACCOUNT_ID,
    tokenId: env.CF_TOKEN_ID,
    token: env.CF_COST_TOKEN,
    request,
  };
  const body = `${JSON.stringify(scorecard, null, 2)}\n`;
  const prior = await r2({ ...access, method: "GET", key: costKey });
  if (prior === body) return "unchanged";
  if (prior !== null) await atomicWrite(join(out, "prior-cost.json"), prior);
  try {
    await r2({ ...access, method: "PUT", key: costKey, body });
    const response = await request(`${env.GDA_URL}/v1/admin/scorecard`, {
      headers: { authorization: `Bearer ${env.GDA_ADMIN_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    const card = response.ok ? await response.json() : null;
    if (card?.mode !== "live" || !sameWindow(card.cost?.window, scorecard))
      throw new Error("Scorecard readback does not match");
  } catch (error) {
    try {
      if (prior !== null) await r2({ ...access, method: "PUT", key: costKey, body: prior });
      else await r2({ ...access, method: "DELETE", key: costKey });
    } catch (rollback) {
      throw new Error(`${error.message}; rollback failed: ${rollback.message}`);
    }
    throw new Error(
      `${error.message}; ${prior !== null ? "restored the prior cost window" : "removed the unverified first publication"}`,
    );
  }
  return "published";
}

async function atomicWrite(path, text) {
  await writeFile(`${path}.tmp`, text, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

function latestLanded(billing, start, until, now) {
  const days = daysOf(start, until).filter((charged) => dayStart(charged) + dayMs <= now);
  const byDay = indexBilling(billing, days);
  const count = byDay.findIndex((rows) => !landed(rows));
  return count === -1 ? days.length : count;
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      start: { type: "string" },
      until: { type: "string" },
      out: { type: "string" },
      publish: { type: "boolean" },
    },
  });
  if (values.input) {
    const input = JSON.parse(await readFile(values.input, "utf8"));
    const result = reconcileCost(input);
    console.log(JSON.stringify({ ...result.summary, scorecard: result.scorecard }, null, 2));
    return;
  }
  if (!values.start || !values.until || !values.out)
    throw new Error("Use --start DAY --until DAY --out DIR [--publish], or --input FILE");
  const env = process.env;
  if (!env.CF_ACCOUNT_ID || !env.CF_COST_TOKEN || !env.CF_TOKEN_ID)
    throw new Error("Set CF_ACCOUNT_ID, CF_COST_TOKEN and CF_TOKEN_ID");
  await mkdir(values.out, { recursive: true, mode: 0o700 });
  await chmod(values.out, 0o700);
  if (values.publish && (!env.GDA_URL || !env.GDA_ADMIN_TOKEN))
    throw new Error("Set GDA_URL and GDA_ADMIN_TOKEN to verify a publication");
  const access = { account: env.CF_ACCOUNT_ID, token: env.CF_COST_TOKEN };
  const probe = await readBilling(access.account, access.token, values.start, values.until, fetch);
  const days = latestLanded(probe, values.start, values.until, Date.now());
  const stamp = new Date().toISOString();
  if (!days) {
    console.log(
      JSON.stringify({
        at: stamp,
        status: "waiting",
        reason: `no landed billing day from ${values.start}`,
      }),
    );
    return;
  }
  const end = day(dayStart(values.start) + days * dayMs);
  const input = await collect({ ...access, start: values.start, end, billing: probe });
  const result = reconcileCost(input);
  await atomicWrite(
    join(values.out, `input-${values.start}-${end}.json`),
    `${JSON.stringify(input)}\n`,
  );
  await atomicWrite(
    join(values.out, `ledger-${values.start}-${end}.json`),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  await atomicWrite(
    join(values.out, "scorecard-cost.json"),
    `${JSON.stringify(result.scorecard, null, 2)}\n`,
  );
  const published = values.publish
    ? await publish({ scorecard: result.scorecard, out: values.out, env })
    : "not_requested";
  console.log(
    JSON.stringify({
      at: stamp,
      status: "reconciled",
      published,
      ...result.summary,
      scorecard: result.scorecard,
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(
      JSON.stringify({ at: new Date().toISOString(), status: "failed", error: error.message }),
    );
    process.exitCode = 1;
  });
}
