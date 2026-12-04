import { routes, type Operations } from "./generated/operations.js";

export type Operation = keyof Operations;
export type ApiResult<Name extends Operation> = Operations[Name]["result"];
export type RequestOptions<Name extends Operation> = Omit<Operations[Name]["data"], "url"> & { signal?: AbortSignal };

export interface ClientOptions {
  apiKey?: string;
  baseUrl?: string | URL;
  fetch?: typeof globalThis.fetch;
}

interface ErrorDetails {
  code: string;
  message: string;
  referenceId?: string;
  help?: string;
}

function errorDetails(body: unknown): ErrorDetails | undefined {
  if (!body || typeof body !== "object" || !("error" in body)) return;
  const { error } = body;
  if (!error || typeof error !== "object") return;
  if (!("code" in error) || typeof error.code !== "string" || !("message" in error) || typeof error.message !== "string") return;
  return {
    code: error.code,
    message: error.message,
    referenceId: "referenceId" in error && typeof error.referenceId === "string" ? error.referenceId : undefined,
    help: "help" in error && typeof error.help === "string" ? error.help : undefined,
  };
}

export class GameDataError extends Error {
  readonly status: number;
  readonly code: string;
  readonly referenceId?: string;
  readonly help?: string;

  constructor(readonly response: Response, detail?: ErrorDetails) {
    super(detail?.message ?? (response.ok ? "Game Data API returned invalid JSON" : `Game Data API returned HTTP ${response.status}`));
    this.name = "GameDataError";
    this.status = response.status;
    this.code = detail?.code ?? (response.ok ? "invalid_response" : "http_error");
    this.referenceId = detail?.referenceId ?? response.headers.get("X-Request-Id") ?? undefined;
    this.help = detail?.help;
  }
}

export function createGameDataClient(options: ClientOptions = {}) {
  const { apiKey, fetch: fetchRequest = globalThis.fetch } = options;
  const baseUrl = new URL(options.baseUrl ?? "https://game-data-api-production.5150.workers.dev");
  if (baseUrl.protocol !== "https:" && !(baseUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(baseUrl.hostname))) {
    throw new TypeError("Game Data API requires HTTPS or a loopback development URL");
  }

  return {
    async request<Name extends Operation>(
      name: Name,
      ...[request]: Record<never, never> extends RequestOptions<NoInfer<Name>> ? [request?: RequestOptions<NoInfer<Name>>] : [request: RequestOptions<NoInfer<Name>>]
    ): Promise<{ data: ApiResult<Name>; response: Response }> {
      const route = routes[name];
      const path = route.path.replace(/\{([^}]+)\}/g, (_, param: string) => {
        const value = (request?.path as Record<string, string> | undefined)?.[param];
        if (!value || value === "." || value === "..") throw new TypeError(`Invalid path parameter ${param}`);
        return encodeURIComponent(value);
      });
      const url = new URL(path, baseUrl);
      for (const [param, value] of Object.entries(request?.query ?? {})) {
        if (value !== undefined) url.searchParams.set(param, String(value));
      }
      const headers = new Headers({ Accept: "application/json" });
      if (route.auth && apiKey) headers.set("Authorization", `Bearer ${apiKey}`);
      if (request?.body !== undefined) headers.set("Content-Type", "application/json");
      const response = await fetchRequest(url, {
        method: route.method,
        headers,
        body: JSON.stringify(request?.body),
        signal: request?.signal,
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new GameDataError(response);
      }
      if (!response.ok) throw new GameDataError(response, errorDetails(body));
      return { data: body as ApiResult<Name>, response };
    },
  };
}
