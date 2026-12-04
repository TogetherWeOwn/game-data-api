import { Admission, type AdmissionResult } from "./admission";
import { d1KeyLoader, KeyResolver, type Principal } from "./auth";
import type { WorkerEnv } from "./env";
import { errorResponse, HttpError } from "./http";
import { sha256Hex, timingSafeEqualText } from "./keys";
import { meter, type Outcome } from "./metering";
import { PLANS, type Entitlement, type PlanId } from "./plans";

export type { Principal } from "./auth";
export type { Entitlement, PlanId } from "./plans";

export type Method = "GET" | "POST" | "PATCH" | "DELETE";

export interface BaseContext {
  request: Request;
  env: WorkerEnv;
  ctx: ExecutionContext;
  url: URL;
  params: Record<string, string>;
  requestId: string;
}

export interface RouteContext extends BaseContext {
  principal: Principal;
}

export type Route =
  | { method: Method; pattern: string; auth: "public" | "admin"; handler(c: BaseContext): Promise<Response> }
  | {
      method: Method;
      pattern: string;
      auth: "key";
      /** Required plan entitlement for the whole route. */
      entitlement?: Entitlement;
      /**
       * `false` skips the lease (no rate limit or quota spend). Only for routes that do
       * their own limiting, like /v1/usage. Every key route is still metered.
       */
      quota?: false;
      handler(c: RouteContext): Promise<Response>;
    };

/** Throws a 403 unless the caller's plan has the entitlement. For per-request checks. */
export function requireEntitlement(c: RouteContext, entitlement: Entitlement): void {
  if (!c.principal.entitlements.has(entitlement)) {
    throw new HttpError(403, "entitlement_required", `This request needs the '${entitlement}' entitlement on your plan`);
  }
}

interface CompiledRoute {
  route: Route;
  regex: RegExp;
  names: string[];
}

function compile(route: Route): CompiledRoute {
  const names: string[] = [];
  const source = route.pattern
    .split("/")
    .map((segment) => {
      if (segment.startsWith(":")) {
        names.push(segment.slice(1));
        return "([^/]+)";
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { route, regex: new RegExp(`^${source}$`), names };
}

// Per-isolate state, keyed by binding so tests that swap bindings get fresh state.
const resolvers = new WeakMap<D1Database, KeyResolver>();
const admissions = new WeakMap<DurableObjectNamespace, Admission>();

export function resolverFor(env: WorkerEnv): KeyResolver {
  let resolver = resolvers.get(env.DB);
  if (!resolver) {
    resolver = new KeyResolver(d1KeyLoader(env.DB));
    resolvers.set(env.DB, resolver);
  }
  return resolver;
}

export function limiterStub(env: WorkerEnv, accountId: string) {
  return env.LIMITER.get(env.LIMITER.idFromName(accountId));
}

export function admissionFor(env: WorkerEnv): Admission {
  let admission = admissions.get(env.LIMITER);
  if (!admission) {
    admission = new Admission((accountId) => limiterStub(env, accountId));
    admissions.set(env.LIMITER, admission);
  }
  return admission;
}

/** Drops this isolate's cached state for a key after it changes. */
export function forgetKey(env: WorkerEnv, keyId: string, defer?: (work: Promise<unknown>) => void): void {
  resolverFor(env).forget(keyId);
  admissionFor(env).forget(keyId, defer);
}

/** Lost keys are recovered by signing in again, which issues a new key. */
const KEY_HELP = (origin: string) => `${origin}/signup`;

/** The plan a customer moves to next. Business and internal have none. */
const NEXT_PLAN: Partial<Record<PlanId, PlanId>> = { free: "starter", starter: "pro", pro: "business" };
const count = new Intl.NumberFormat("en-US");

interface PublicError {
  status: number;
  code: string;
  message: string;
  help?: string;
}

/**
 * Limiter denies as public errors (codes match the authentication errors for the same cause).
 * Each message says what happened and the next step, and `help` links to where to take it.
 * Limits come from the limiter's answer, so the message matches the RateLimit and quota headers.
 * Only a free account can start Checkout from the dashboard; a subscriber changes plan through us.
 */
export function denyError(
  deny: { code: string; retryAfterMs: number },
  plan: PlanId,
  limits: Pick<AdmissionResult, "requestsPerMinute" | "monthlyQuota" | "quotaResetsAt">,
  origin: string,
): PublicError {
  const current = PLANS[plan];
  const next = NEXT_PLAN[plan];
  const upgrade = next ? PLANS[next] : undefined;
  const selfServe = plan === "free";
  switch (deny.code) {
    case "rate_limited": {
      const retry = `Retry after ${Math.max(1, Math.ceil(deny.retryAfterMs / 1000))} seconds`;
      return {
        status: 429,
        code: "rate_limited",
        message:
          `Rate limit reached: the ${current.name} plan allows ${count.format(limits.requestsPerMinute)} requests a minute per key. ` +
          (upgrade
            ? `${retry}, or ${selfServe ? "upgrade" : "contact us to move"} to ${upgrade.name} for ${count.format(upgrade.requestsPerMinute)} a minute.`
            : `${retry}.`),
        help: upgrade ? (selfServe ? `${origin}/pricing` : `${origin}/contact`) : undefined,
      };
    }
    case "quota_exceeded":
      return {
        status: 429,
        code: "quota_exceeded",
        message:
          `This account has used all ${count.format(limits.monthlyQuota)} requests of its ${current.name} plan for this month; the quota resets at ${new Date(limits.quotaResetsAt).toISOString()}. ` +
          (upgrade && selfServe
            ? `To keep calling now, upgrade to ${upgrade.name} (${count.format(upgrade.monthlyQuota)} requests a month) from the dashboard.`
            : upgrade
              ? `To keep calling now, contact us to move to ${upgrade.name} (${count.format(upgrade.monthlyQuota)} requests a month).`
              : "Contact us for a higher quota."),
        help: upgrade && selfServe ? `${origin}/dashboard?plan=${upgrade.id}` : `${origin}/contact`,
      };
    case "key_revoked":
      return { status: 401, code: "api_key_revoked", message: "This API key was revoked. Sign in again to get a new key, or create one in the dashboard with another active key.", help: KEY_HELP(origin) };
    case "key_expired":
      return {
        status: 401,
        code: "api_key_expired",
        message: "This API key was rotated and its grace period has ended. Use the replacement key, or sign in again to get a new one.",
        help: KEY_HELP(origin),
      };
    default:
      return { status: 403, code: "account_suspended", message: "This account is suspended. Contact support.", help: `${origin}/contact` };
  }
}

/** Where to fix errors raised before or outside the limiter. */
function helpFor(code: string, origin: string): string | undefined {
  switch (code) {
    case "missing_api_key":
    case "invalid_api_key":
    case "wrong_environment_key":
      return `${origin}/docs#authentication`;
    case "api_key_revoked":
    case "api_key_expired":
      return KEY_HELP(origin);
    case "account_suspended":
      return `${origin}/contact`;
    case "entitlement_required":
      return `${origin}/docs#data`;
    default:
      return undefined;
  }
}

/** Lookups of uncached key ids per client IP; unauthenticated traffic can force these. */
async function gateKeyLookup(request: Request, env: WorkerEnv): Promise<void> {
  if (!env.AUTH_LIMITER) return;
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const { success } = await env.AUTH_LIMITER.limit({ key: ip });
  if (!success) {
    throw new HttpError(429, "too_many_auth_attempts", "Too many requests with unrecognised API keys", { "Retry-After": "10" });
  }
}

function limitHeaders(result: AdmissionResult, now: number): Record<string, string> {
  return {
    "RateLimit-Limit": String(result.requestsPerMinute),
    "RateLimit-Remaining": String(Math.max(0, result.rateRemaining)),
    "RateLimit-Reset": String(Math.max(0, Math.ceil((result.rateResetsAt - now) / 1000))),
    "X-Quota-Limit": String(result.monthlyQuota),
    "X-Quota-Remaining": String(Math.max(0, result.quotaRemaining)),
    "X-Quota-Reset": new Date(result.quotaResetsAt).toISOString(),
  };
}

function outcomeFor(status: number): Outcome {
  if (status >= 500) return "server_error";
  if (status === 403) return "forbidden";
  if (status >= 400) return "client_error";
  return "ok";
}

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const mutable = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) mutable.headers.set(name, value);
  return mutable;
}

function toErrorResponse(error: unknown, requestId: string, origin?: string): Response {
  if (error instanceof HttpError) {
    return errorResponse(error.status, error.code, error.message, error.headers, requestId, origin ? helpFor(error.code, origin) : undefined);
  }
  console.error({ code: "unhandled_error", referenceId: requestId, name: (error as Error)?.name });
  return errorResponse(500, "internal_error", "Something went wrong on our side", {}, requestId);
}

async function requireAdmin(request: Request, env: WorkerEnv): Promise<void> {
  const expected = env.ADMIN_TOKEN_SHA256;
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new HttpError(404, "not_found", "Route not found");
  }
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("Authorization") ?? "");
  const presented = await sha256Hex(match?.[1] ?? "");
  if (!match || !timingSafeEqualText(presented, expected)) {
    throw new HttpError(401, "invalid_admin_token", "Admin authentication failed", {
      "WWW-Authenticate": 'Bearer realm="game-data-api-admin"',
    });
  }
}

export class Router {
  private readonly compiled: CompiledRoute[];

  constructor(readonly routes: Route[]) {
    this.compiled = routes.map(compile);
  }

  async handle(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const allowed: string[] = [];
    let matched: { route: Route; params: Record<string, string> } | undefined;
    for (const { route, regex, names } of this.compiled) {
      const match = regex.exec(url.pathname);
      if (!match) continue;
      if (route.method !== request.method) {
        allowed.push(route.method);
        continue;
      }
      const params: Record<string, string> = {};
      try {
        names.forEach((name, i) => (params[name] = decodeURIComponent(match[i + 1])));
      } catch {
        return errorResponse(400, "invalid_path", "The URL path is not valid percent-encoding", {}, requestId);
      }
      matched = { route, params };
      break;
    }
    if (!matched) {
      if (allowed.length) {
        return errorResponse(405, "method_not_allowed", `Use ${allowed.join(", ")}`, { Allow: allowed.join(", ") }, requestId);
      }
      return errorResponse(404, "not_found", "Route not found", {}, requestId);
    }

    const { route, params } = matched;
    const base: BaseContext = { request, env, ctx, url, params, requestId };
    if (route.auth !== "key") {
      try {
        if (route.auth === "admin") await requireAdmin(request, env);
        return await route.handler(base);
      } catch (error) {
        return toErrorResponse(error, requestId);
      }
    }
    return this.handleKeyRoute(route, base);
  }

  private async handleKeyRoute(route: Extract<Route, { auth: "key" }>, base: BaseContext): Promise<Response> {
    const { request, env, requestId } = base;
    const started = performance.now();
    let principal: Principal;
    try {
      principal = await resolverFor(env).authenticate(request, env.KEY_ENV, () => gateKeyLookup(request, env));
    } catch (error) {
      // Unauthenticated: nothing to meter against.
      return toErrorResponse(error, requestId, base.url.origin);
    }

    const colo = String((request as Request & { cf?: { colo?: string } }).cf?.colo ?? "");
    const event = {
      accountId: principal.accountId,
      keyId: principal.keyId,
      method: request.method,
      route: route.pattern,
      requestId,
      colo,
    };

    let admission: AdmissionResult | undefined;
    let headers: Record<string, string> = {};
    try {
      if (route.entitlement && !principal.entitlements.has(route.entitlement)) {
        throw new HttpError(403, "entitlement_required", `This route needs the '${route.entitlement}' entitlement on your plan`);
      }
      if (route.quota !== false) {
        admission = await admissionFor(env).admit(
          {
            accountId: principal.accountId,
            keyId: principal.keyId,
            account: { limits: principal.limits, status: principal.accountStatus, revision: principal.revision },
            key: { revoked: false, expiresAt: principal.keyExpiresAt },
          },
          (work) => base.ctx.waitUntil(work),
        );
        headers = limitHeaders(admission, Date.now());
      }
    } catch (error) {
      const overheadMs = performance.now() - started;
      const response = error instanceof HttpError ? toErrorResponse(error, requestId, base.url.origin) : toErrorResponse(new HttpError(503, "limiter_unavailable", "Request admission is temporarily unavailable", { "Retry-After": "1" }), requestId);
      meter(env.METERING, { ...event, outcome: outcomeFor(response.status), status: response.status, overheadMs, billable: false });
      return response;
    }

    const overheadMs = performance.now() - started;
    headers["Server-Timing"] = `gateway;dur=${overheadMs.toFixed(2)}`;

    const deny = admission?.deny;
    if (admission && deny) {
      const { status, code, message, help } = denyError(deny, principal.plan, admission, base.url.origin);
      if (status === 429) headers["Retry-After"] = String(Math.max(1, Math.ceil(deny.retryAfterMs / 1000)));
      if (status === 401) headers["WWW-Authenticate"] = 'Bearer realm="game-data-api"';
      meter(env.METERING, { ...event, outcome: deny.code, status, overheadMs, billable: false });
      return errorResponse(status, code, message, headers, requestId, help);
    }

    let response: Response;
    try {
      response = await route.handler({ ...base, principal });
    } catch (error) {
      response = toErrorResponse(error, requestId, base.url.origin);
    }
    meter(env.METERING, {
      ...event,
      outcome: outcomeFor(response.status),
      status: response.status,
      overheadMs,
      billable: admission?.allowed === true,
    });
    return withHeaders(response, { ...headers, "X-Request-Id": requestId });
  }
}
