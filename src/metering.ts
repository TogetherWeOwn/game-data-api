import { HttpError } from "./http";
import { isAccountId } from "./keys";
import { readProvider, type ProviderRead } from "./provider";
import { isRecord } from "./stores/shared";

export type Outcome =
  | "ok"
  | "client_error"
  | "server_error"
  | "rate_limited"
  | "quota_exceeded"
  | "key_revoked"
  | "key_expired"
  | "account_suspended"
  | "forbidden";

export interface MeterEvent {
  accountId: string;
  keyId: string;
  method: string;
  route: string;
  outcome: Outcome;
  requestId: string;
  colo: string;
  status: number;
  overheadMs: number;
  durationMs: number;
  billable: boolean;
}

/** The Workers clock only moves on I/O, so a fast response can read 0. */
const MIN_DURATION_MS = 0.01;

export function meter(dataset: AnalyticsEngineDataset, event: MeterEvent): void {
  try {
    dataset.writeDataPoint({
      indexes: [event.accountId],
      blobs: [event.keyId, event.method, event.route, event.outcome, event.requestId, event.colo],
      doubles: [
        1,
        event.status,
        event.overheadMs,
        event.billable ? 1 : 0,
        Math.max(event.durationMs, MIN_DURATION_MS),
      ],
    });
  } catch {
    console.error({ code: "metering_write_failed", requestId: event.requestId });
  }
}

export interface UsageRow {
  route: string;
  outcome: string;
  requests: number;
  billable: number;
  overheadP95Ms: number;
}

export interface AnalyticsConfig {
  accountId?: string;
  token?: string;
  dataset: string;
}

const DATASET_PATTERN = /^[a-z0-9_]{1,64}$/;

export function usageQuery(dataset: string, accountId: string, sinceIso: string): string {
  // Analytics Engine SQL has no bind parameters, so every interpolated value is validated.
  if (!DATASET_PATTERN.test(dataset)) throw new Error("invalid dataset name");
  if (!isAccountId(accountId)) throw new Error("invalid account id");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(sinceIso)) throw new Error("invalid timestamp");
  return `SELECT blob3 AS route, blob4 AS outcome,
  SUM(_sample_interval) AS requests,
  SUM(_sample_interval * double4) AS billable,
  quantileExactWeighted(0.95)(double3, _sample_interval) AS overheadP95Ms
FROM ${dataset}
WHERE index1 = '${accountId}' AND timestamp >= toDateTime('${sinceIso}')
GROUP BY route, outcome
ORDER BY requests DESC
LIMIT 100
FORMAT JSON`;
}

export function routeLatencyQuery(dataset: string, fromIso: string, toIso: string): string {
  if (!DATASET_PATTERN.test(dataset)) throw new Error("invalid dataset name");
  for (const timestamp of [fromIso, toIso]) {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(timestamp))
      throw new Error("invalid timestamp");
  }
  return `SELECT blob2 AS method, blob3 AS route,
  SUM(_sample_interval) AS requests,
  quantileExactWeighted(0.95)(double5, _sample_interval) AS durationP95Ms
FROM ${dataset}
WHERE blob4 = 'ok' AND double5 > 0
  AND timestamp >= toDateTime('${fromIso}') AND timestamp < toDateTime('${toIso}')
GROUP BY method, route
LIMIT 1000
FORMAT JSON`;
}

export function analyticsConfigured(config: AnalyticsConfig): boolean {
  return Boolean(config.accountId && config.token);
}

/** Analytics Engine sends some numbers as strings. `Number` alone would read null and "" as a measured 0. */
export function analyticsNumber(raw: unknown): ProviderRead<number> {
  return readProvider(raw, (value) => {
    const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) return number;
  });
}

export async function analyticsRows(
  response: Response,
): Promise<ProviderRead<Record<string, unknown>[]>> {
  const body = await response.json<unknown>().catch(() => undefined);
  if (!isRecord(body) || (body.success !== undefined && body.success !== true))
    return { kind: "unreadable" };
  return readProvider(body.data, (rows) => {
    if (Array.isArray(rows) && rows.every(isRecord)) return rows;
  });
}

const upstreamError = () =>
  new HttpError(502, "analytics_upstream_error", "Usage analytics are temporarily unavailable");

export async function readUsage(
  config: AnalyticsConfig,
  accountId: string,
  since: Date,
  fetcher: typeof fetch = fetch,
): Promise<UsageRow[]> {
  if (!config.accountId || !config.token) {
    throw new HttpError(
      503,
      "analytics_unavailable",
      "Usage analytics are not configured in this environment",
    );
  }
  const sinceIso = since.toISOString().slice(0, 19).replace("T", " ");
  const response = await fetcher(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/analytics_engine/sql`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}` },
      body: usageQuery(config.dataset, accountId, sinceIso),
    },
  );
  if (!response.ok) {
    throw upstreamError();
  }
  const rows = await analyticsRows(response);
  if (rows.kind === "missing" || rows.kind === "unreadable") throw upstreamError();
  return rows.value.map((row) => {
    const requests = analyticsNumber(row.requests);
    const billable = analyticsNumber(row.billable);
    const overheadP95Ms = analyticsNumber(row.overheadP95Ms);
    if (
      requests.kind !== "reported" ||
      billable.kind !== "reported" ||
      overheadP95Ms.kind !== "reported"
    )
      throw upstreamError();
    return {
      route: String(row.route),
      outcome: String(row.outcome),
      requests: requests.value,
      billable: billable.value,
      overheadP95Ms: overheadP95Ms.value,
    };
  });
}
