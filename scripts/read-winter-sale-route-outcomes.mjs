const DATASET = "game_data_api_production_metering";
const ROUTES = [
  "/v1/prices/:store/:productId",
  "/v1/prices/:store/:productId/lows",
  "/v1/deals",
  "/v1/prices/:store",
];
const OUTCOMES = [
  "ok",
  "client_error",
  "server_error",
  "rate_limited",
  "quota_exceeded",
  "key_revoked",
  "key_expired",
  "account_suspended",
  "forbidden",
];
const WINDOWS = {
  baseline: { from: "2026-12-03T18:00:00Z", to: "2026-12-03T20:00:00Z" },
  opening: { from: "2026-12-17T18:00:00Z", to: "2026-12-17T20:00:00Z" },
};
const INGESTION_GRACE_MS = 120_000;

const sqlTimestamp = (iso) => iso.slice(0, 19).replace("T", " ");

function routeQuery({ from, to }) {
  return `SELECT blob3 AS route,
  SUM(_sample_interval) AS requests,
  SUM(_sample_interval * double4) AS billableUnits,
  quantileExactWeighted(0.95)(double3, _sample_interval) AS gatewayOverheadP95Ms,
  ${OUTCOMES.map((outcome) => `sumIf(_sample_interval, blob4 = '${outcome}') AS ${outcome}`).join(",\n  ")}
FROM ${DATASET}
WHERE blob2 = 'GET' AND blob3 IN (${ROUTES.map((route) => `'${route}'`).join(", ")})
  AND timestamp >= toDateTime('${sqlTimestamp(from)}')
  AND timestamp < toDateTime('${sqlTimestamp(to)}')
GROUP BY route
LIMIT ${ROUTES.length}
FORMAT JSON`;
}

function numberField(value) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))
    value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : NaN;
}

function aggregates(body) {
  const rows = body?.data;
  if (
    body?.success === false ||
    body?.errors?.length ||
    body?.exception ||
    !Array.isArray(rows) ||
    (body.rows !== undefined && body.rows !== rows.length)
  )
    return null;

  const byRoute = new Map();
  for (const row of rows) {
    const route = row?.route;
    if (!ROUTES.includes(route) || byRoute.has(route)) return null;
    const requests = numberField(row.requests);
    const billableUnits = numberField(row.billableUnits);
    const gatewayOverheadP95Ms = numberField(row.gatewayOverheadP95Ms);
    const counts = OUTCOMES.map((outcome) => numberField(row[outcome]));
    const accounted = counts.reduce((total, count) => total + count, 0);
    if (
      ![requests, billableUnits, accounted, ...counts].every(Number.isSafeInteger) ||
      requests === 0 ||
      billableUnits > requests ||
      accounted > requests ||
      !Number.isFinite(gatewayOverheadP95Ms)
    )
      return null;
    const outcomes = Object.fromEntries(OUTCOMES.map((outcome, i) => [outcome, counts[i]]));
    byRoute.set(route, {
      route,
      requests,
      billableUnits,
      gatewayOverheadP95Ms,
      outcomes: { ...outcomes, other: requests - accounted },
    });
  }

  const zeroOutcomes = Object.fromEntries([...OUTCOMES, "other"].map((outcome) => [outcome, 0]));
  return ROUTES.map(
    (route) =>
      byRoute.get(route) ?? {
        route,
        requests: 0,
        billableUnits: 0,
        gatewayOverheadP95Ms: null,
        outcomes: zeroOutcomes,
      },
  );
}

export async function readWinterSaleRouteOutcomes(
  mode,
  env,
  { now = Date.now(), request = fetch } = {},
) {
  if (!Object.hasOwn(WINDOWS, mode)) throw new Error("Expected baseline or opening");
  const window = WINDOWS[mode];
  const report = {
    window,
    population:
      "Metered GET requests after key authentication, across all accounts, stores and query variants",
    latency:
      "Sample-weighted p95 of gateway authentication, entitlement and admission timing in milliseconds",
  };
  const unavailable = (reason) => ({ ...report, status: "unavailable", reason, routes: null });
  if (now < Date.parse(window.to) + INGESTION_GRACE_MS) {
    return { ...report, status: "pending", routes: null };
  }
  const expiry = new Date(window.from);
  expiry.setUTCMonth(expiry.getUTCMonth() + 3);
  if (now >= expiry.getTime()) return unavailable("outside_retention");

  const { CF_ACCOUNT_ID: account, CF_ANALYTICS_TOKEN: token } = env;
  if (!/^[a-f0-9]{32}$/.test(account ?? "") || !token) return unavailable("credentials_missing");

  let response;
  try {
    response = await request(
      `https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: routeQuery(window),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      },
    );
  } catch {
    return unavailable("request_failed");
  }
  if (!response.ok) return unavailable(`analytics_http_${response.status}`);

  let body;
  try {
    body = await response.json();
  } catch {
    return unavailable("invalid_json");
  }
  const routes = aggregates(body);
  return routes
    ? { ...report, status: "reported", routes }
    : unavailable("invalid_analytics_result");
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || !Object.hasOwn(WINDOWS, mode)) {
    console.error("Usage: node scripts/read-winter-sale-route-outcomes.mjs baseline|opening");
    process.exitCode = 1;
  } else {
    const report = await readWinterSaleRouteOutcomes(mode, process.env);
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== "reported") process.exitCode = 1;
  }
}
