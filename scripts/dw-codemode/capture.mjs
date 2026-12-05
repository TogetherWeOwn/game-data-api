import { readFile, writeFile } from "node:fs/promises";

const API = "https://api.cloudflare.com/client/v4";
const STAGING = "https://game-data-api-staging.5150.workers.dev";
const STAGING_QUEUE_ID = "91a0d927004a4d5ba13ebc5f2bc2d384";
const script = "game-data-api-staging";
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const analyticsToken = process.env.CF_ANALYTICS_TOKEN;

async function json(url, options = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "error", ...options });
  if (!response.ok) throw new Error(`${new URL(url).pathname}: HTTP ${response.status}`);
  return response.json();
}

async function cloudflare(path, token, body) {
  if (!token || !/^[a-f0-9]{32}$/.test(account ?? "")) throw new Error("Cloudflare credentials are missing");
  const value = await json(`${API}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (value.success === false || value.errors?.length) {
    const reasons = value.errors?.map(({ code, message }) => code ?? message).join(", ");
    throw new Error(`Cloudflare rejected ${path}: ${reasons}`);
  }
  return value;
}

async function readStaging(sql, params = []) {
  const config = JSON.parse(await readFile(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));
  const db = config.env.staging.d1_databases.find(({ database_name }) => database_name === "game-data-api-staging");
  if (!db || !/^[a-f0-9-]{36}$/.test(db.database_id)) throw new Error("Staging D1 is missing from config");
  const value = await cloudflare(`/accounts/${account}/d1/database/${db.database_id}/query`, process.env.CLOUDFLARE_API_TOKEN,
    { sql, params });
  if (value.result?.length !== 1 || !value.result[0].success) throw new Error("Staging D1 query failed");
  return value.result[0].results;
}

async function analytics(query, variables) {
  const value = await cloudflare("/graphql", analyticsToken, { query, variables: { account, ...variables } });
  const result = value.data?.viewer?.accounts;
  if (result?.length !== 1) throw new Error("Cloudflare returned no matching account");
  return result[0];
}

const operators = `query TrialSnapshot($account: String!, $script: String!, $queue: String!, $end: Time!,
  $queueStart: Time!, $errorStart: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    backlog: queueBacklogAdaptiveGroups(limit: 3, filter: { queueId: $queue,
      datetime_geq: $queueStart, datetime_lt: $end }) { dimensions { datetimeFiveMinutes } avg { messages } }
    errors: workersInvocationsAdaptive(limit: 100, filter: { scriptName: $script, isPreview: 0,
      datetime_geq: $errorStart, datetime_lt: $end,
      OR: [{httpResponseStatus_geq: 500, httpResponseStatus_lt: 600},
           {status_notin: ["success", "clientDisconnected"]}] }) {
      dimensions { eventType status httpResponseStatus } sum { requests }
    }
  } }
}`;

const mapping = `SELECT c.store, count(*) AS priced, count(ids.game_id) AS mapped
  FROM (SELECT DISTINCT store, product_id FROM price_current
    WHERE store IN ('ubisoft', 'ea', 'battlenet') AND status = 'priced') AS c
  LEFT JOIN game_external_ids AS ids ON ids.provider = c.store AND ids.external_id = c.product_id
  GROUP BY c.store ORDER BY c.store`;

async function snapshot() {
  const step = 5 * 60_000;
  const now = new Date();
  const end = Math.floor(+now / step) * step - step;
  const iso = (ms) => new Date(ms).toISOString();
  const day = now.toISOString().slice(0, 10);
  const windows = { end: iso(end), queueStart: iso(end - 3 * step), errorStart: iso(end - 24 * 60 * 60_000) };
  const [health, refresh, coverage, pending, metrics] = await Promise.all([
    json(`${STAGING}/v1/health`),
    readStaging(`SELECT store, SUM(bookkeeping_batches) AS attempts, SUM(failures) AS failures
      FROM price_refresh_day WHERE day = ?1 AND region != 'seed' GROUP BY store ORDER BY store`, [day]),
    readStaging(mapping),
    readStaging(`SELECT provider, count(*) AS pending FROM catalog_map_review
      WHERE provider IN ('ubisoft', 'ea', 'battlenet') GROUP BY provider ORDER BY provider`),
    analytics(operators, { script, queue: STAGING_QUEUE_ID, ...windows }),
  ]);
  if (health.d1Reachable !== true || !Array.isArray(metrics.backlog) || !Array.isArray(metrics.errors)
      || metrics.errors.length >= 100) throw new Error("Incomplete staging snapshot");
  const data = {
    health,
    refresh: { day, rows: refresh },
    mapping: { coverage, pending },
    queue: { start: windows.queueStart, end: windows.end, samples: metrics.backlog },
    errors: { start: windows.errorStart, end: windows.end, groups: metrics.errors },
  };
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized) > 256 * 1024) throw new Error("Staging snapshot exceeds 256 KiB");
  const output = new URL("./snapshot.json", import.meta.url);
  await writeFile(output, serialized, { mode: 0o600 });
  console.log(`Captured staging at ${now.toISOString()}, commit ${health.commit}, ${Buffer.byteLength(serialized)} bytes`);
}

const billing = `query TrialBilling($account: String!, $start: Time!, $end: Time!, $script: String!) {
  viewer { accounts(filter: { accountTag: $account }) {
    trial: workersInvocationsAdaptive(limit: 30, filter: { scriptName: $script,
      datetime_geq: $start, datetime_lt: $end }) {
      dimensions { eventType httpResponseStatus status }
      sum { requests cpuTimeUs startupCpuTimeUs }
    }
    account: workersInvocationsByOwnerAndScriptGroups(limit: 1, filter: {
      datetime_geq: $start, datetime_lt: $end }) {
      uniq { distinctDynamicWorkerCount }
    }
  } }
}`;

async function metrics(day, from, until) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error("Specify a UTC metrics date");
  const midnight = new Date(`${day}T00:00:00Z`);
  const next = new Date(+midnight + 86_400_000);
  const start = new Date(from ?? midnight);
  const end = new Date(until ?? next);
  if (!(midnight <= start && start < end && end <= next)) {
    throw new Error("Metrics window must be inside the specified UTC day");
  }
  const variables = { script: "ts-gda-codemode", start: start.toISOString(), end: end.toISOString() };
  // The account billing dataset has time dimensions only. Its unique count can
  // include Dynamic Workers owned by other scripts and cannot be scoped to the trial.
  const result = await analytics(billing, variables);
  console.log(JSON.stringify({ ...variables, ...result }, null, 2));
}

if (process.argv[2] === "metrics") await metrics(process.argv[3], process.argv[4], process.argv[5]);
else await snapshot();
