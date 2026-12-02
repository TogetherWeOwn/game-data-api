import { version } from "../package.json";

export interface WorkerEnv {
  DB: D1Database;
  DATA: R2Bucket;
  REFRESH_QUEUE: Queue;
  METERING: AnalyticsEngineDataset;
  BUILD_COMMIT: string;
}

function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return Response.json(body, { status, headers: responseHeaders });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  const referenceId = crypto.randomUUID();
  if (status >= 500) {
    console.error({ code, referenceId });
  }
  return json({ error: { code, message, referenceId } }, status, {
    ...headers,
    "X-Request-Id": referenceId,
  });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    if (new URL(request.url).pathname !== "/v1/health") {
      return errorResponse(404, "not_found", "Route not found");
    }

    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "Use GET", { Allow: "GET" });
    }

    let schemaVersion: number | null;
    try {
      schemaVersion = await env.DB
        .prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1")
        .first<number>("version");
    } catch {
      return errorResponse(503, "database_unavailable", "Database health check failed");
    }

    if (schemaVersion === null) {
      return errorResponse(503, "schema_unavailable", "Database schema is unavailable");
    }

    return json({
      version,
      commit: env.BUILD_COMMIT,
      d1Reachable: true,
    });
  },
} satisfies ExportedHandler<WorkerEnv>;
