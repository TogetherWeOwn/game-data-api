// Read-only readout of the sampled `d1_serve` Workers Logs events (src/d1-serve.ts): per route
// family and Cloudflare location, the share of sampled requests whose first D1 round trip was
// served by a read replica, and the handler p50/p95. Only aggregates leave this process.
const API = "https://api.cloudflare.com/client/v4";
const DAY_MS = 24 * 60 * 60_000;
const MIN_WINDOW_MS = 60_000;
const EVENT_LIMIT = 1_000;

// The five measured families and the replica-read key routes behind each.
export const FAMILIES = {
  deals: ["/v1/deals"],
  offers: ["/v1/games/:id/prices", "/v1/games/prices"],
  games: ["/v1/games", "/v1/games/:id", "/v1/games/slug/:slug"],
  ids: ["/v1/games/external/:provider/:externalId", "/v1/games/mappings"],
  rank: ["/v1/games/:id/rank", "/v1/ranks"],
};
const FAMILY_OF = new Map(Object.entries(FAMILIES).flatMap(([family, routes]) => routes.map((route) => [route, family])));

export class D1ServeError extends Error {}

async function query(token, body, account) {
  let response;
  try {
    response = await fetch(`${API}/accounts/${account}/workers/observability/telemetry/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new D1ServeError("Workers Logs: request failed");
  }
  if (!response.ok) throw new D1ServeError(`Workers Logs: HTTP ${response.status}`);
  let value;
  try {
    value = await response.json();
  } catch {
    throw new D1ServeError("Workers Logs: invalid JSON response");
  }
  if (value?.success === false || value?.errors?.length || !value?.result) throw new D1ServeError("Workers Logs: query failed");
  return value.result;
}

/** Every d1_serve event in [from, to). A truncated window is split until it fits. */
async function readEvents(context, from, to) {
  const filter = (key, value) => ({ key, value, type: "string", operation: "eq" });
  const result = await query(context.token, {
    queryId: "gda-d1-serve", dry: true, view: "events", limit: EVENT_LIMIT, timeframe: { from, to },
    parameters: { filters: [filter("$metadata.service", context.worker), filter("event", "d1_serve")] },
  }, context.account);
  const events = result.events;
  if (!Array.isArray(events?.events) || !Number.isSafeInteger(events.count) || events.count < events.events.length) {
    throw new D1ServeError("Incomplete Workers Logs result");
  }
  if (events.count === events.events.length && events.events.length < EVENT_LIMIT) return events.events;
  if (to - from <= MIN_WINDOW_MS) throw new D1ServeError("Too many d1_serve events in one minute");
  const middle = from + Math.floor((to - from) / 2 / MIN_WINDOW_MS) * MIN_WINDOW_MS;
  return [...await readEvents(context, from, middle), ...await readEvents(context, middle, to)];
}

function percentile(sorted, fraction) {
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
}

function summarize(samples) {
  const walls = samples.map((sample) => sample.handler_ms).sort((a, b) => a - b);
  const replica = samples.filter((sample) => !sample.served_by_primary).length;
  const regions = {};
  for (const { served_by_region } of samples) regions[served_by_region ?? "unknown"] = (regions[served_by_region ?? "unknown"] ?? 0) + 1;
  return {
    samples: samples.length,
    replica_samples: replica,
    replica_share: samples.length ? Math.round((replica / samples.length) * 1_000) / 1_000 : null,
    handler_ms: { p50: percentile(walls, 0.5), p95: percentile(walls, 0.95) },
    served_by_region: Object.fromEntries(Object.entries(regions).sort(([a], [b]) => a.localeCompare(b))),
  };
}

const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Validates the logged events and builds the report. Exported for tests. */
export function report(worker, from, to, events) {
  const samples = [];
  for (const { source, timestamp } of events) {
    if (!Number.isFinite(timestamp)) throw new D1ServeError("Invalid d1_serve timestamp");
    if (timestamp < from || timestamp >= to) continue;
    if (source?.event !== "d1_serve" || typeof source.build !== "string" || typeof source.route !== "string" ||
        typeof source.colo !== "string" || typeof source.served_by_primary !== "boolean" ||
        !finite(source.handler_ms) || !Number.isInteger(source.status) ||
        !Number.isInteger(source.reads) || source.reads < 1 || !Number.isInteger(source.replica_reads) ||
        source.replica_reads > source.reads ||
        !(source.served_by_region === null || typeof source.served_by_region === "string")) {
      throw new D1ServeError("Invalid d1_serve event");
    }
    samples.push(source);
  }
  // Only successful reads time the data path: an error answers without finishing its queries.
  const ok = samples.filter((sample) => sample.status >= 200 && sample.status < 300);
  const builds = [...new Set(samples.map((sample) => sample.build))].sort();
  const families = {};
  for (const [family, routes] of Object.entries(FAMILIES)) {
    const own = ok.filter((sample) => FAMILY_OF.get(sample.route) === family);
    const byColo = [...new Set(own.map((sample) => sample.colo))].sort()
      .map((colo) => ({ colo: colo || "unknown", ...summarize(own.filter((sample) => sample.colo === colo)) }));
    families[family] = { routes, ...summarize(own), by_colo: byColo };
  }
  return {
    worker,
    utc_window: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    builds,
    single_build: builds.length === 1,
    sampled_events: samples.length,
    successful_events: ok.length,
    other_routes: ok.filter((sample) => !FAMILY_OF.has(sample.route)).length,
    population: "Sampled (at most 1 in 100) successful keyed replica reads that reached D1; response-cache hits log nothing",
    latency: "Handler wall time in milliseconds, including D1 round trips; replica_share counts the request's first D1 round trip",
    families,
  };
}

async function main() {
  const [worker, day, extra] = process.argv.slice(2);
  const from = Date.parse(`${day}T00:00:00Z`);
  const to = from + DAY_MS;
  if (!/^game-data-api-(staging|production)$/.test(worker ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(day ?? "") ||
      !Number.isFinite(from) || new Date(from).toISOString().slice(0, 10) !== day || to > Date.now() || extra) {
    throw new D1ServeError("Usage: node scripts/read-d1-serve.mjs game-data-api-{staging|production} YYYY-MM-DD (completed UTC day)");
  }
  const { CF_ACCOUNT_ID: account, CF_OBSERVABILITY_TOKEN: token } = process.env;
  if (!/^[a-f0-9]{32}$/.test(account ?? "") || !token) throw new D1ServeError("Set CF_ACCOUNT_ID and CF_OBSERVABILITY_TOKEN");
  const events = await readEvents({ account, token, worker }, from, to);
  console.log(JSON.stringify(report(worker, from, to, events), null, 2));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof D1ServeError ? error.message : "Could not read D1 serve events");
    process.exitCode = 1;
  });
}
