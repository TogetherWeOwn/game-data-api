import { newsPaidReadEnabled, statusEnabled, type WorkerEnv } from "../env";
import { openApiDocument } from "../openapi";
import type { Route } from "../routes";
import { customerOperations } from "../site/docs";

const KEY = "status/endpoints-v1.json";
const HOUR = 60 * 60 * 1000;
const PATH = "$workers.event.path";
const STATUS = "$workers.event.response.status";
const OUTCOME = "$workers.outcome";

interface EndpointMetrics {
  method: string;
  path: string;
  uptime_pct: number | null;
  p95_latency_ms: number | null;
}

interface Snapshot {
  start: number;
  end: number;
  endpoints: EndpointMetrics[];
}
const snapshots = new WeakMap<R2Bucket, { at: number; value: Snapshot | null }>();

const filter = (key: string, operation: string, value: string | number) => ({
  key, operation, value, type: typeof value,
});

const operations = new Map<boolean, { method: string; path: string }[]>();
export function statusOperations(env: WorkerEnv) {
  const paidNews = newsPaidReadEnabled(env);
  let list = operations.get(paidNews);
  if (!list) {
    list = customerOperations(openApiDocument(true, paidNews)).map(({ method, path }) => ({ method, path }));
    operations.set(paidNews, list);
  }
  return list;
}

function routeFilters(operation: { method: string; path: string }, routes: Route[]) {
  const segments = operation.path.split("/");
  const exclusions: string[] = [];
  for (const route of routes) {
    if (route.method !== operation.method) continue;
    if (route.pattern.replace(/:(\w+)/g, "{$1}") === operation.path) break;
    const earlier = route.pattern.split("/");
    if (earlier.length !== segments.length) continue;
    const overlap = segments.map((segment, i) => segment.startsWith("{") ? earlier[i] : segment);
    if (segments.some((segment, i) => segment !== earlier[i] && !segment.startsWith("{") && !earlier[i].startsWith(":"))) continue;
    if (overlap.some((segment) => segment.startsWith(":"))) throw new Error("Overlapping dynamic status routes");
    exclusions.push(overlap.join("/"));
  }
  const regex = segments.map((segment) =>
    segment.startsWith("{") ? "[^/]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  ).join("/");
  return [
    filter("$workers.event.request.method", "eq", operation.method),
    filter(PATH, "regex", `^${regex}$`),
    ...exclusions.map((path) => filter(PATH, "neq", path)),
  ];
}

interface Calculation {
  alias: string;
  aggregates: { value: number; count: number }[];
}

async function query(config: { account: string; token: string }, timeframe: { from: number; to: number },
  filters: object[], latency: boolean, deadline: number, fetcher: typeof fetch) {
  const calculations = [
    { operator: "count", alias: "requests" },
    ...(latency ? [{ operator: "p95", alias: "latency", key: "$workers.wallTimeMs", keyType: "number" }] : []),
  ];
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.account)}/workers/observability/telemetry/query`;
  const request = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Status refresh exceeded its time budget");
    return fetcher(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ queryId: "gda-public-status", dry: true, view: "calculations", chartType: "aggregate",
        limit: 1, timeframe, parameters: { filters, calculations } }),
      signal: AbortSignal.timeout(Math.min(10_000, remaining)),
    });
  };
  let response = await request();
  for (let retry = 0; response.status === 429 && retry < 2; retry += 1) {
    const seconds = Number(response.headers.get("Retry-After"));
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60 || Date.now() + seconds * 1000 >= deadline) break;
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    response = await request();
  }
  if (!response.ok) throw new Error(`Status log query returned HTTP ${response.status}`);
  const body = await response.json<{ success: boolean; result?: { calculations?: Calculation[] } }>();
  const rows = body.result?.calculations;
  if (!body.success || !rows) throw new Error("Status log query failed");
  return calculations.map(({ alias }) => {
    const result = rows.find((row) => row.alias === alias)?.aggregates[0];
    if (!result || !Number.isFinite(result.value) || result.value < 0) throw new Error("Invalid status log aggregate");
    return result;
  });
}

/** Reuse the hourly cron and one R2 object. Public requests only read the resulting aggregates. */
export async function refreshEndpointStatus(env: WorkerEnv, scheduledTime: number, routes: Route[], fetcher = fetch) {
  const match = /^game_data_api_(staging|production)_metering$/.exec(env.METERING_DATASET);
  if (!match || !statusEnabled(env) || !env.CF_ACCOUNT_ID || !env.CF_STATUS_LOGS_TOKEN) return;
  const config = { account: env.CF_ACCOUNT_ID, token: env.CF_STATUS_LOGS_TOKEN };
  const end = scheduledTime - 5 * 60_000; // Let the most recent logs arrive.
  const previous = await env.DATA.head(KEY);
  if (Number(previous?.customMetadata?.end ?? 0) >= end) return;
  const start = end - 24 * HOUR;
  const timeframe = { from: start, to: end };
  const deadline = Date.now() + 5 * 60_000;
  const base = [
    filter("$metadata.service", "eq", `game-data-api-${match[1]}`),
    filter("$metadata.type", "eq", "cf-worker-event"),
    filter("$workers.eventType", "eq", "fetch"),
  ];
  const successful = [filter(STATUS, "gte", 200), filter(STATUS, "lt", 400), filter(OUTCOME, "eq", "ok")];
  const failed = [
    { kind: "group", filterCombination: "or", filters: [filter(STATUS, "gte", 500), filter(OUTCOME, "neq", "ok")] },
    filter(OUTCOME, "neq", "canceled"),
    filter(OUTCOME, "neq", "responseStreamDisconnected"),
  ];
  const operations = statusOperations(env);
  const endpoints: EndpointMetrics[] = [];
  for (let i = 0; i < operations.length; i += 2) {
    const batch = await Promise.all(operations.slice(i, i + 2).map(async (operation) => {
      const filters = [...base, ...routeFilters(operation, routes)];
      const [[ok, latency], [errors]] = await Promise.all([
        query(config, timeframe, [...filters, ...successful], true, deadline, fetcher),
        query(config, timeframe, [...filters, ...failed], false, deadline, fetcher),
      ]);
      const requests = ok.value + errors.value;
      return {
        ...operation,
        uptime_pct: requests > 0 ? 100 * ok.value / requests : null,
        p95_latency_ms: latency.count > 0 ? latency.value : null,
      };
    }));
    endpoints.push(...batch);
  }
  const payload = JSON.stringify({ start, end, endpoints } satisfies Snapshot);
  const put = (object: R2Object | null) => env.DATA.put(KEY, payload, {
    customMetadata: { end: String(end) },
    onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: "*" },
  });
  if (await put(previous)) return;
  const current = await env.DATA.head(KEY);
  if (Number(current?.customMetadata?.end ?? 0) < end && !(await put(current))) {
    throw new Error("Status snapshot changed during refresh");
  }
}

export async function readEndpointStatus(bucket: R2Bucket, now: number): Promise<Snapshot | null> {
  let cached = snapshots.get(bucket);
  if (!cached || now < cached.at || now - cached.at >= 60_000) {
    const object = await bucket.get(KEY);
    cached = { at: now, value: object ? await object.json<Snapshot>() : null };
    snapshots.set(bucket, cached);
  }
  const snapshot = cached.value;
  return snapshot && snapshot.end <= now && now - snapshot.end < 3 * HOUR ? snapshot : null;
}
