import { newsPaidReadEnabled, newsWebhooksEnabled, statusEnabled, type WorkerEnv } from "../env";
import { routeLatencyQuery } from "../metering";
import { openApiDocument } from "../openapi";
import type { Route } from "../routes";
import { customerOperations } from "../site/docs";

const KEY = "status/endpoints-v1.json";
const HOUR = 60 * 60 * 1000;
const PATH = "$workers.event.path";
const METHOD = "$workers.event.request.method";
const STATUS = "$workers.event.response.status";
const OUTCOME = "$workers.outcome";
const MAX_ACTIVE_QUERIES = 4;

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

const operations = new Map<string, { method: string; path: string }[]>();
export function statusOperations(env: WorkerEnv) {
  const paidNews = newsPaidReadEnabled(env);
  const newsWebhooks = newsWebhooksEnabled(env);
  const key = `${paidNews}/${newsWebhooks}`;
  let list = operations.get(key);
  if (!list) {
    list = customerOperations(openApiDocument(true, paidNews, newsWebhooks)).map(({ method, path }) => ({ method, path }));
    operations.set(key, list);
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
    filter(METHOD, "eq", operation.method),
    filter(PATH, "regex", `^${regex}$`),
    ...exclusions.map((path) => filter(PATH, "neq", path)),
  ];
}

interface Aggregate {
  value: number;
  count: number;
  groups?: { key: string; value: unknown }[];
}

interface Calculation {
  alias: string;
  aggregates: Aggregate[];
}

/** Retries a throttled request twice within the deadline, honouring a short Retry-After. */
async function withRetry(request: () => Promise<Response>, deadline: number) {
  let response = await request();
  for (let retry = 0; response.status === 429 && retry < 2; retry += 1) {
    const seconds = Number(response.headers.get("Retry-After"));
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60 || Date.now() + seconds * 1000 >= deadline) break;
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    response = await request();
  }
  return response;
}

const routeKey = (method: string, path: string) => `${method} ${path}`;
const braces = (pattern: string) => pattern.replace(/:(\w+)/g, "{$1}");

/**
 * Response-time p95 per keyed route from the metering dataset. Workers wall time includes work
 * deferred with waitUntil, and every keyed request defers the 10 s lease return, so it cannot
 * report response time for those routes. Keys are `METHOD /path/{param}`.
 */
async function readRouteLatencies(config: { account: string; token: string; dataset: string }, timeframe: { from: number; to: number },
  deadline: number, fetcher: typeof fetch) {
  const sql = (time: number) => new Date(time).toISOString().slice(0, 19).replace("T", " ");
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.account)}/analytics_engine/sql`;
  const response = await withRetry(() => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Status refresh exceeded its time budget");
    return fetcher(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}` },
      body: routeLatencyQuery(config.dataset, sql(timeframe.from), sql(timeframe.to)),
      signal: AbortSignal.timeout(Math.min(10_000, remaining)),
    });
  }, deadline);
  if (!response.ok) throw new Error(`Status latency query returned HTTP ${response.status}`);
  const body = await response.json<{ data?: { method?: unknown; route?: unknown; requests?: unknown; durationP95Ms?: unknown }[] }>();
  if (!Array.isArray(body.data)) throw new Error("Status latency query failed");
  const latencies = new Map<string, number>();
  for (const row of body.data) {
    const requests = Number(row.requests);
    const p95 = Number(row.durationP95Ms);
    const key = typeof row.method === "string" && typeof row.route === "string" ? routeKey(row.method, braces(row.route)) : "";
    if (!key || !Number.isFinite(requests) || requests <= 0 || !Number.isFinite(p95) || p95 < 0 || latencies.has(key)) {
      throw new Error("Invalid status latency aggregate");
    }
    latencies.set(key, p95);
  }
  return latencies;
}

async function query(config: { account: string; token: string }, timeframe: { from: number; to: number },
  filters: object[], latency: boolean, deadline: number, fetcher: typeof fetch, groupLimit?: number) {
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
      body: JSON.stringify({ queryId: "gda-public-status", dry: true, view: "calculations", chartType: "aggregate", ignoreSeries: true,
        limit: groupLimit ?? 1, timeframe,
        parameters: { filters, calculations, groupBys: groupLimit ? [{ value: PATH, type: "string" }] : undefined } }),
      signal: AbortSignal.timeout(Math.min(10_000, remaining)),
    });
  };
  const response = await withRetry(request, deadline);
  if (!response.ok) throw new Error(`Status log query returned HTTP ${response.status}`);
  const body = await response.json<{ success: boolean; result?: { calculations?: Calculation[] } }>();
  const rows = body.result?.calculations;
  if (!body.success || !rows) throw new Error("Status log query failed");
  return calculations.map(({ alias }) => {
    const aggregates = rows.find((row) => row.alias === alias)?.aggregates;
    const results = groupLimit ? aggregates : aggregates?.slice(0, 1);
    if (!results || (!groupLimit && results.length === 0) ||
      results.some((result) => !result || !Number.isFinite(result.value) || result.value < 0)) {
      throw new Error("Invalid status log aggregate");
    }
    return results;
  });
}

/** Reuse the hourly cron and one R2 object. Public requests only read the resulting aggregates. */
export async function refreshEndpointStatus(env: WorkerEnv, scheduledTime: number, routes: Route[], fetcher = fetch) {
  const match = /^game_data_api_(staging|production)_metering$/.exec(env.METERING_DATASET);
  if (!match || !statusEnabled(env) || !env.CF_ACCOUNT_ID || !env.CF_STATUS_LOGS_TOKEN) return;
  // Without the analytics token, keyed routes report no latency rather than the wall time of their deferred work.
  const config = {
    account: env.CF_ACCOUNT_ID, token: env.CF_STATUS_LOGS_TOKEN,
    analytics: env.CF_ANALYTICS_TOKEN ? { account: env.CF_ACCOUNT_ID, token: env.CF_ANALYTICS_TOKEN, dataset: env.METERING_DATASET } : undefined,
  };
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
  const unsuccessful = [
    { kind: "group", filterCombination: "or", filters: [filter(STATUS, "gte", 500), filter(OUTCOME, "neq", "ok")] },
    filter(OUTCOME, "neq", "canceled"),
    filter(OUTCOME, "neq", "responseStreamDisconnected"),
  ];
  const operations = statusOperations(env);
  const successes: { count: number; latency?: Aggregate }[] = [];
  // Keyed routes defer the lease return, so their latency comes from the metering dataset.
  const keyedRoutes = new Set(routes.flatMap((route) => route.auth === "key" ? [routeKey(route.method, braces(route.pattern))] : []));
  const metered = (operation: { method: string; path: string }) => keyedRoutes.has(routeKey(operation.method, operation.path));
  let routeLatencies = new Map<string, number>();
  const failures: number[] = [];
  const queries: (() => Promise<void>)[] = [];
  const fixedRoutes = new Map<string, { path: string; index: number }[]>();
  const read = (filters: object[], latency: boolean, groupLimit?: number) =>
    query(config, timeframe, [...base, ...filters], latency, deadline, fetcher, groupLimit);
  for (const [index, operation] of operations.entries()) {
    const filters = routeFilters(operation, routes);
    const latencyFromLogs = !metered(operation);
    queries.push(async () => {
      const [[ok], latency] = await read([...filters, ...successful], latencyFromLogs);
      successes[index] = { count: ok.value, latency: latency?.[0] };
    });
    // Keep variable paths, exclusions and paths with set delimiters on individual queries.
    if (operation.path.includes("{") || operation.path.includes(",") || filters.length > 2) {
      queries.push(async () => {
        const [[errors]] = await read([...filters, ...unsuccessful], false);
        failures[index] = errors.value;
      });
    } else {
      const group = fixedRoutes.get(operation.method) ?? [];
      group.push({ path: operation.path, index });
      fixedRoutes.set(operation.method, group);
    }
  }
  for (const [method, group] of fixedRoutes) {
    // Each possible group has one literal path. Missing groups counted zero requests.
    const indexes = new Map(group.map(({ path, index }) => [path, index]));
    const paths = group.map(({ path }) => path).join(",");
    queries.push(async () => {
      const [counts] = await read([filter(METHOD, "eq", method), filter(PATH, "in", paths), ...unsuccessful], false, group.length);
      const seen = new Set<number>();
      for (const { groups, value } of counts) {
        const path = groups?.find(({ key }) => key === PATH)?.value;
        const index = typeof path === "string" ? indexes.get(path) : undefined;
        if (index === undefined || seen.has(index)) throw new Error("Invalid grouped status log aggregate");
        seen.add(index);
        failures[index] = value;
      }
      for (const { index } of group) failures[index] ??= 0;
    });
  }
  if (config.analytics && operations.some(metered)) {
    queries.push(async () => {
      routeLatencies = await readRouteLatencies(config.analytics!, timeframe, deadline, fetcher);
    });
  }
  let next = 0;
  let failed = false;
  // Refill each slot independently. A query keeps its slot through Retry-After.
  await Promise.all(Array.from({ length: MAX_ACTIVE_QUERIES }, async () => {
    try {
      while (!failed && next < queries.length) {
        await queries[next++]();
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }));
  const endpoints: EndpointMetrics[] = operations.map((operation, i) => {
    const { count, latency } = successes[i];
    const requests = count + failures[i];
    return {
      ...operation,
      uptime_pct: requests > 0 ? 100 * count / requests : null,
      p95_latency_ms: metered(operation) ? routeLatencies.get(routeKey(operation.method, operation.path)) ?? null
        : latency && latency.count > 0 ? latency.value : null,
    };
  });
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
