import { Admission, type AdmissionResult } from "./admission";
import { apiErrorDoc } from "./api-errors";
import { d1KeyLoader, KeyResolver, type Principal } from "./auth";
import { recordAuthGateDenial } from "./auth-gate-log";
import { billingConfig, checkoutEnabled } from "./billing";
import { isD1BusyError } from "./d1-errors";
import { logD1Serve, observeD1Serves, sampleD1Serve, type D1ServeObserver } from "./d1-serve";
import { statusEnabled, type D1Reader, type WorkerEnv } from "./env";
import { trackFirstCall } from "./funnel";
import { errorResponse, HttpError, requestIdFor } from "./http";
import { sha256Hex, timingSafeEqualText } from "./keys";
import { meter, type Outcome } from "./metering";
import { PLANS, type Entitlement, type PlanId } from "./plans";
import { quotaUpgrade, trackQuotaUpgrade, type QuotaUpgrade } from "./quota-upgrade";
import { signupDelivery } from "./signup";
import { SHARE_IMAGE_PATH } from "./site/assets";
import { isAcquisitionPath, isProductionSite, PRODUCTION_SITE_ORIGIN } from "./site/discovery";
import { decoratePage } from "./site/html";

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
  db?: D1Reader;
}

export interface RouteContext extends BaseContext {
  principal: Principal;
  db: D1Reader;
}

export type Route =
  | { method: Method; pattern: string; auth: "public" | "admin"; handler(c: BaseContext): Promise<Response> }
  | {
      method: Method;
      pattern: string;
      auth: "key";
      /** Required plan entitlement for the whole route. */
      entitlement?: Entitlement;
      /** Customer guidance when the route's entitlement is missing. */
      entitlementDenial?: { message: string; help: string };
      /** An unset or disabled feature switch leaves the route unavailable. */
      enabled?: (env: WorkerEnv) => boolean;
      /** Only for handlers whose D1 queries read catalog, price or rank data. */
      replicaRead?: true;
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

/** What this deployment lets a customer do on their own, so error help never points at a dead end. */
export interface SelfService {
  origin: string;
  /** Emailed sign-in links reach existing accounts (staging links only create new ones). */
  emailSignIn: boolean;
  /** Stripe Checkout is open, so a free account can upgrade from the dashboard. */
  checkout: boolean;
}

export function selfServiceFor(env: WorkerEnv, origin: string): SelfService {
  return { origin, emailSignIn: signupDelivery(env) === "email", checkout: checkoutEnabled(billingConfig(env)) };
}

/** The plan a customer moves to next. Business and internal have none. */
const NEXT_PLAN: Partial<Record<PlanId, PlanId>> = { free: "starter", starter: "pro", pro: "business" };
const count = new Intl.NumberFormat("en-US");

interface PublicError {
  status: number;
  code: string;
  message: string;
  help: string;
}

/** Revoked and expired keys, from either the key cache or the limiter. */
function keyRecovery(code: "api_key_revoked" | "api_key_expired", self: SelfService): PublicError {
  const getNew = self.emailSignIn
    ? { text: "sign in again to get a new key", help: `${self.origin}/signup` }
    : { text: "create one in the dashboard with another active key, or contact us", help: `${self.origin}/contact` };
  const message =
    code === "api_key_revoked"
      ? `This API key was revoked. To keep calling, ${getNew.text}.`
      : `This API key was rotated and its grace period has ended. Use the replacement key, or ${getNew.text}.`;
  return { status: 401, code, message, help: getNew.help };
}

/**
 * Limiter denies as public errors (codes match the authentication errors for the same cause).
 * Each message says what happened and the next step, and `help` links to where to take it.
 * Limits come from the limiter's answer, so the message matches the RateLimit and quota headers.
 * Only a free account can start Checkout from the dashboard; a subscriber changes plan through us.
 * Plan advice is given only when the limiter's limits are the cached plan's, since a plan change
 * reaches the limiter before every isolate's key cache.
 */
export function denyError(
  deny: { code: string; retryAfterMs: number },
  plan: PlanId,
  limits: Pick<AdmissionResult, "requestsPerMinute" | "monthlyQuota" | "quotaResetsAt">,
  self: SelfService,
  nudge?: QuotaUpgrade,
): PublicError {
  const { origin } = self;
  const current = PLANS[plan];
  const planKnown = current.requestsPerMinute === limits.requestsPerMinute && current.monthlyQuota === limits.monthlyQuota;
  const next = planKnown ? NEXT_PLAN[plan] : undefined;
  const upgrade = next ? PLANS[next] : undefined;
  const dashboardUpgrade = plan === "free" && self.checkout;
  const upgradeHelp = dashboardUpgrade && upgrade ? `${origin}/dashboard?plan=${upgrade.id}` : `${origin}/contact`;
  const ownLimits = planKnown ? `the ${current.name} plan allows` : "this key allows";
  switch (deny.code) {
    case "rate_limited": {
      const retry = `Retry after ${Math.max(1, Math.ceil(deny.retryAfterMs / 1000))} seconds`;
      return {
        status: 429,
        code: "rate_limited",
        message:
          `Rate limit reached: ${ownLimits} ${count.format(limits.requestsPerMinute)} requests a minute per key. ` +
          (upgrade
            ? `${retry}, or ${dashboardUpgrade ? "upgrade" : "contact us to move"} to ${upgrade.name} for ${count.format(upgrade.requestsPerMinute)} a minute.`
            : `${retry}.`),
        help: upgrade ? upgradeHelp : planKnown ? origin + apiErrorDoc("rate_limited") : `${origin}/pricing`,
      };
    }
    case "quota_exceeded": {
      const used = planKnown
        ? `This account has used all ${count.format(limits.monthlyQuota)} requests of its ${current.name} plan for this month`
        : `This account has used all ${count.format(limits.monthlyQuota)} requests of its quota for this month`;
      const nextStep = nudge
        ? `See ${PLANS[nudge.nextPlan].name} for a higher monthly quota.`
        : upgrade
        ? dashboardUpgrade
          ? `To keep calling now, upgrade to ${upgrade.name} (${count.format(upgrade.monthlyQuota)} requests a month) from the dashboard.`
          : `To keep calling now, contact us to move to ${upgrade.name} (${count.format(upgrade.monthlyQuota)} requests a month).`
        : "Contact us for a higher quota.";
      return {
        status: 429,
        code: "quota_exceeded",
        message: `${used}; the quota resets at ${new Date(limits.quotaResetsAt).toISOString()}. ${nextStep}`,
        help: nudge?.url ?? upgradeHelp,
      };
    }
    case "key_revoked":
      return keyRecovery("api_key_revoked", self);
    case "key_expired":
      return keyRecovery("api_key_expired", self);
    default:
      return { status: 403, code: "account_suspended", message: "This account is suspended. Contact support.", help: `${origin}/contact` };
  }
}

/** Public form of errors raised before or outside the limiter, with `help` where there is a next step. */
function publicError(error: HttpError, self: SelfService): PublicError {
  const { status, code, message } = error;
  switch (code) {
    case "missing_api_key":
    case "invalid_api_key":
    case "wrong_environment_key":
      return { status, code, message, help: `${self.origin}/docs#authentication` };
    case "api_key_revoked":
    case "api_key_expired":
      return keyRecovery(code, self);
    case "account_suspended":
      return { status, code, message, help: `${self.origin}/contact` };
    case "entitlement_required":
      return { status, code, message, help: `${self.origin}/docs#data` };
    default:
      return { status, code, message, help: self.origin + apiErrorDoc(code) };
  }
}

/** Lookups of uncached key ids per client IP; unauthenticated traffic can force these. */
async function gateKeyLookup(request: Request, env: WorkerEnv, route: string): Promise<void> {
  if (!env.AUTH_LIMITER) return;
  const ip = request.headers.get("CF-Connecting-IP");
  const { success } = await env.AUTH_LIMITER.limit({ key: ip ?? "unknown" });
  if (!success) {
    recordAuthGateDenial({ route, colo: String((request as Request & { cf?: { colo?: string } }).cf?.colo ?? ""), ip, build: env.BUILD_COMMIT });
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

function toErrorResponse(error: unknown, requestId: string, origin: string, self?: SelfService): Response {
  if (error instanceof HttpError) {
    if (!self) return errorResponse(error.status, error.code, error.message, error.headers, requestId, origin + apiErrorDoc(error.code));
    const { message, help } = publicError(error, self);
    return errorResponse(error.status, error.code, message, error.headers, requestId, help);
  }
  if (isD1BusyError(error)) {
    const code = "temporarily_unavailable";
    return errorResponse(503, code, "The database is temporarily busy", { "Retry-After": "5" }, requestId, origin + apiErrorDoc(code));
  }
  return errorResponse(500, "internal_error", "Something went wrong on our side", {}, requestId, origin + apiErrorDoc("internal_error"));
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
    const requestId = requestIdFor(request);
    const url = new URL(request.url);
    const response = await this.dispatch(request, env, ctx, url, requestId);
    const productionSite = isProductionSite(url, env.KEY_ENV);
    const headers: Record<string, string> = {};
    if (response.headers.get("X-Request-Id") !== requestId) headers["X-Request-Id"] = requestId;
    if (!productionSite) headers["X-Robots-Tag"] = "noindex";
    const decorated = Object.keys(headers).length ? withHeaders(response, headers) : response;
    // A listed page names itself and its preview image on its own origin: production pages
    // carry the canonical, and no other site ever advertises a production URL.
    const listed = request.method === "GET" && response.status === 200 && isAcquisitionPath(url.pathname);
    const origin = productionSite ? PRODUCTION_SITE_ORIGIN : url.origin;
    const card = listed ? { url: origin + url.pathname, image: origin + SHARE_IMAGE_PATH } : undefined;
    return decoratePage(decorated, requestId, env.CF_WEB_ANALYTICS_TOKEN, statusEnabled(env), productionSite ? card?.url : undefined, card);
  }

  private async dispatch(request: Request, env: WorkerEnv, ctx: ExecutionContext, url: URL, requestId: string): Promise<Response> {
    const allowed: string[] = [];
    let matched: { route: Route; params: Record<string, string> } | undefined;
    for (const { route, regex, names } of this.compiled) {
      const match = regex.exec(url.pathname);
      if (!match) continue;
      if (route.auth === "key" && route.enabled && !route.enabled(env)) continue;
      if (route.method !== request.method) {
        allowed.push(route.method);
        continue;
      }
      const params: Record<string, string> = {};
      try {
        names.forEach((name, i) => (params[name] = decodeURIComponent(match[i + 1])));
      } catch {
        return errorResponse(400, "invalid_path", "The URL path is not valid percent-encoding", {}, requestId, url.origin + apiErrorDoc("invalid_path"));
      }
      matched = { route, params };
      break;
    }
    if (!matched) {
      if (allowed.length) {
        return errorResponse(405, "method_not_allowed", `Use ${allowed.join(", ")}`, { Allow: allowed.join(", ") }, requestId, url.origin + apiErrorDoc("method_not_allowed"));
      }
      return errorResponse(404, "not_found", "Route not found", {}, requestId, url.origin + apiErrorDoc("not_found"));
    }

    const { route, params } = matched;
    const base: BaseContext = { request, env, ctx, url, params, requestId };
    if (route.auth !== "key") {
      try {
        if (route.auth === "admin") await requireAdmin(request, env);
        return await route.handler(base);
      } catch (error) {
        return toErrorResponse(error, requestId, url.origin);
      }
    }
    return this.handleKeyRoute(route, base);
  }

  private async handleKeyRoute(route: Extract<Route, { auth: "key" }>, base: BaseContext): Promise<Response> {
    const { request, env, requestId } = base;
    const started = performance.now();
    const gate = () => gateKeyLookup(request, env, route.pattern);
    let principal: Principal;
    try {
      principal = await resolverFor(env).authenticate(request, env.KEY_ENV, gate);
    } catch (error) {
      // Unauthenticated: nothing to meter against.
      return toErrorResponse(error, requestId, base.url.origin, selfServiceFor(env, base.url.origin));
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

    if (route.entitlement && !principal.entitlements.has(route.entitlement)) {
      // A plan change settled in another isolate is not visible here until the cache expires.
      // Reload before denying, then authenticate again (also when another request's reload just
      // landed) so revocation and suspension still apply.
      await resolverFor(env).refresh(principal.keyId, gate);
      try {
        principal = await resolverFor(env).authenticate(request, env.KEY_ENV, gate);
      } catch (error) {
        return toErrorResponse(error, requestId, base.url.origin, selfServiceFor(env, base.url.origin));
      }
    }
    if (route.entitlement && !principal.entitlements.has(route.entitlement)) {
      const { message, help } = route.entitlementDenial ?? {
        message: `This route needs the '${route.entitlement}' entitlement on your plan`,
        help: "/docs#data",
      };
      const overheadMs = performance.now() - started;
      meter(env.METERING, { ...event, outcome: "forbidden", status: 403, overheadMs, durationMs: overheadMs, billable: false });
      return errorResponse(403, "entitlement_required", message, {}, requestId, base.url.origin + help);
    }

    let admission: AdmissionResult | undefined;
    let headers: Record<string, string> = {};
    try {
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
      const response = error instanceof HttpError ? toErrorResponse(error, requestId, base.url.origin, selfServiceFor(env, base.url.origin)) : toErrorResponse(new HttpError(503, "limiter_unavailable", "Request admission is temporarily unavailable", { "Retry-After": "1" }), requestId, base.url.origin);
      meter(env.METERING, { ...event, outcome: outcomeFor(response.status), status: response.status, overheadMs, durationMs: overheadMs, billable: false });
      return response;
    }

    const overheadMs = performance.now() - started;
    headers["Server-Timing"] = `gateway;dur=${overheadMs.toFixed(2)}`;

    const deny = admission?.deny;
    const nudge = admission && (!deny || deny.code === "quota_exceeded")
      ? quotaUpgrade(principal, admission.accountRevision, admission.monthlyQuota, admission.quotaRemaining, base.url.origin)
      : undefined;
    if (admission && nudge) {
      headers["X-Quota-Upgrade"] = `<${nudge.url}>; plan="${PLANS[nudge.nextPlan].name}"; threshold=${nudge.threshold}`;
      const period = new Date(admission.quotaResetsAt - 1).toISOString().slice(0, 7);
      trackQuotaUpgrade(base, principal, period, nudge);
    }
    if (admission && deny) {
      const { status, code, message, help } = denyError(deny, principal.plan, admission, selfServiceFor(env, base.url.origin), nudge);
      if (status === 429) headers["Retry-After"] = String(Math.max(1, Math.ceil(deny.retryAfterMs / 1000)));
      if (status === 401) headers["WWW-Authenticate"] = 'Bearer realm="game-data-api"';
      meter(env.METERING, { ...event, outcome: deny.code, status, overheadMs, durationMs: overheadMs, billable: false });
      return errorResponse(status, code, message, headers, requestId, help);
    }

    let response: Response;
    let observer: D1ServeObserver | undefined;
    const handlerStarted = performance.now();
    try {
      // D1 carries the bookmark between queries in this session. Start a new one
      // on every request, independently of authentication and any response cache.
      const session = route.replicaRead ? env.DB.withSession("first-unconstrained") : env.DB;
      // A sampled request's own query results say where D1 served them: no extra query.
      observer = route.replicaRead && sampleD1Serve() ? observeD1Serves(session) : undefined;
      response = await route.handler({ ...base, principal, db: observer?.db ?? session });
    } catch (error) {
      response = toErrorResponse(error, requestId, base.url.origin, selfServiceFor(env, base.url.origin));
    }
    // The response is ready here. Work deferred with waitUntil (the lease return) keeps the invocation open for up to 10 s but is not response time.
    const durationMs = performance.now() - started;
    if (observer) logD1Serve(observer, { build: env.BUILD_COMMIT, route: route.pattern, colo, status: response.status, handlerMs: performance.now() - handlerStarted });
    trackFirstCall(base, principal, route.pattern, response);
    meter(env.METERING, {
      ...event,
      outcome: outcomeFor(response.status),
      status: response.status,
      overheadMs,
      durationMs,
      billable: admission?.allowed === true,
    });
    return withHeaders(response, { ...headers, "X-Request-Id": requestId });
  }
}
