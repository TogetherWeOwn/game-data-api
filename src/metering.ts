import { HttpError } from "./http";
import { isAccountId } from "./keys";

/**
 * Per-request metering in Workers Analytics Engine. One data point per request, written
 * once by the middleware after the response is built; writeDataPoint is fire-and-forget
 * and never touches D1.
 *
 * Layout (keep in sync with the readback query and the OpenAPI description):
 *   index1  account id (also the sampling key, so one account's rows are sampled together)
 *   blob1   key id            blob2  method        blob3  route pattern
 *   blob4   outcome           blob5  request id    blob6  colo
 *   double1 1 (request)       double2 HTTP status  double3 gateway overhead (ms)
 *   double4 billable units (1 when the request was admitted, else 0)
 */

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
  billable: boolean;
}

export function meter(dataset: AnalyticsEngineDataset, event: MeterEvent): void {
  try {
    dataset.writeDataPoint({
      indexes: [event.accountId],
      blobs: [event.keyId, event.method, event.route, event.outcome, event.requestId, event.colo],
      doubles: [1, event.status, event.overheadMs, event.billable ? 1 : 0],
    });
  } catch {
    // Metering must never fail a request. The limiter holds the billing-grade counters.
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

export function analyticsConfigured(config: AnalyticsConfig): boolean {
  return Boolean(config.accountId && config.token);
}

/** Reads the account's metered usage back from Analytics Engine (lags writes by up to a minute). */
export async function readUsage(
  config: AnalyticsConfig,
  accountId: string,
  since: Date,
  fetcher: typeof fetch = fetch,
): Promise<UsageRow[]> {
  if (!config.accountId || !config.token) {
    throw new HttpError(503, "analytics_unavailable", "Usage analytics are not configured in this environment");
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
    throw new HttpError(502, "analytics_upstream_error", "Usage analytics are temporarily unavailable");
  }
  const body = (await response.json()) as { data?: Record<string, unknown>[] };
  return (body.data ?? []).map((row) => ({
    route: String(row.route),
    outcome: String(row.outcome),
    requests: Number(row.requests),
    billable: Number(row.billable),
    overheadP95Ms: Number(row.overheadP95Ms),
  }));
}
