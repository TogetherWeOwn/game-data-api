import { handleIngest } from "./ingest";
import { version } from "../package.json";
import { igdbDumpHealth } from "./catalog/dump";
import { catalogHealth } from "./catalog/refresh";
import { catalogRoutes } from "./catalog/routes";
import { globalRoutes } from "./global/routes";
import {
  accountView,
  createAccount,
  createKey,
  issuedKeyView,
  keyView,
  limitsOf,
  listKeys,
  MAX_ROTATION_GRACE_SECONDS,
  parseAccountPatch,
  requireAccount,
  revokeKey,
  rotateKey,
  updateAccount,
  keyIsActive,
  type AccountRow,
  type Actor,
} from "./accounts";
import {
  accessFor,
  billingChangeFor,
  billingConfig,
  checkoutEnabled,
  fetchSubscription,
  createCheckoutSession,
  expireCheckoutSession,
  fetchCheckoutSession,
  httpsUrl,
  parseSignatureHeader,
  stripeMode,
  verifyStripeSignature,
  type StripeEvent,
} from "./billing";
import type { WorkerEnv } from "./env";
import { errorResponse, HttpError, json, optionalString, readBoundedText, readJsonObject } from "./http";
import { imageRoute } from "./images/route";
import { isAccountId, isKeyId } from "./keys";
import { analyticsConfigured, readUsage } from "./metering";
import { openApiDocument } from "./openapi";
import { isPlanId, PLANS, type PlanId } from "./plans";
import { cachedPriceHealth } from "./prices/overview";
import { priceHandlers } from "./prices/read";
import { portalRoutes } from "./portal";
import { siteRoutes } from "./site/routes";
import { forgetKey, limiterStub, type BaseContext, type Route, type RouteContext } from "./routes";


/**
 * Pushes an account's limits and status to its limiter. Best effort: if this fails, the
 * next refill carries the same revision from D1 and the limiter adopts it then.
 */
export async function syncLimiter(env: WorkerEnv, account: AccountRow): Promise<void> {
  try {
    await limiterStub(env, account.id).configure({ limits: limitsOf(account), status: account.status, revision: account.revision });
  } catch {
    console.error({ code: "limiter_sync_failed" });
  }
}

/** Tells the limiter a key ends at `at`. Best effort, like syncLimiter: refills carry D1's view. */
async function endKeyInLimiter(env: WorkerEnv, accountId: string, keyId: string, at: number, code: "key_revoked" | "key_expired") {
  try {
    await limiterStub(env, accountId).endKeyAt(keyId, at, code);
  } catch {
    console.error({ code: "limiter_key_end_failed" });
  }
}

function keyIdParam(c: BaseContext): string {
  const keyId = c.params.keyId;
  if (!isKeyId(keyId)) throw new HttpError(404, "key_not_found", "No key with that id on this account");
  return keyId;
}

function accountIdParam(c: BaseContext): string {
  const accountId = c.params.accountId;
  if (!isAccountId(accountId)) throw new HttpError(404, "account_not_found", "No account with that id");
  return accountId;
}

async function revokeAndPropagate(c: BaseContext, accountId: string, keyId: string, actor: Actor) {
  const { key, endedPredecessors } = await revokeKey(c.env.DB, accountId, keyId, actor);
  const now = Date.now();
  await endKeyInLimiter(c.env, accountId, keyId, now, "key_revoked");
  forgetKey(c.env, keyId, (work) => c.ctx.waitUntil(work));
  for (const predecessor of endedPredecessors) {
    await endKeyInLimiter(c.env, accountId, predecessor, now, "key_expired");
    forgetKey(c.env, predecessor, (work) => c.ctx.waitUntil(work));
  }
  return key;
}

function customer(c: RouteContext): Actor {
  return { keyId: c.principal.keyId };
}

function plansView() {
  return Object.values(PLANS).filter((plan) => plan.id !== "internal").map((plan) => ({
    id: plan.id,
    name: plan.name,
    requestsPerMinute: plan.requestsPerMinute,
    monthlyQuota: plan.monthlyQuota,
    purchasable: plan.purchasable,
  }));
}

async function health(c: BaseContext): Promise<Response> {
  try {
    const schemaVersion = await c.env.DB
      .prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1")
      .first<number>("version");
    if (schemaVersion === null) {
      return errorResponse(503, "schema_unavailable", "Database schema is unavailable", {}, c.requestId);
    }
    const [catalog, igdbDump, prices] = await Promise.all([
      catalogHealth(c.env),
      igdbDumpHealth(c.env),
      cachedPriceHealth(c.env, Date.now()),
    ]);
    return json({ version, commit: c.env.BUILD_COMMIT, d1Reachable: true, catalog, igdbDump, prices });
  } catch {
    return errorResponse(503, "database_unavailable", "Database health check failed", {}, c.requestId);
  }
}

/**
 * Throttle for routes that skip the quota lease (usage, checkout): the limiter's
 * per-account read budget, then a direct D1 check of the key. A customer who used up the
 * month's quota can still see usage and upgrade.
 */
async function managementGate(c: RouteContext) {
  const { principal, env } = c;
  const snapshot = await limiterStub(env, principal.accountId).usage(
    principal.keyId,
    { limits: principal.limits, status: principal.accountStatus, revision: principal.revision },
    { revoked: false, expiresAt: principal.keyExpiresAt },
  );
  if (snapshot.denied === "account_suspended") throw new HttpError(403, "account_suspended", "This account is suspended. Contact support.");
  if (snapshot.denied) {
    const code = snapshot.denied === "key_expired" ? "api_key_expired" : "api_key_revoked";
    throw new HttpError(401, code, "This API key is no longer active", { "WWW-Authenticate": 'Bearer realm="game-data-api"' });
  }
  if (snapshot.limited) {
    const retryAfter = String(Math.max(1, Math.ceil(snapshot.limited.retryAfterMs / 1000)));
    throw new HttpError(429, "rate_limited", "Too many usage or checkout requests; try again shortly", { "Retry-After": retryAfter });
  }
  // After the read throttle, check D1 directly: a cached principal may predate a revoke or
  // suspension whose limiter update failed.
  if (!(await keyIsActive(env.DB, principal.keyId))) {
    throw new HttpError(401, "api_key_revoked", "This API key is no longer active", { "WWW-Authenticate": 'Bearer realm="game-data-api"' });
  }
  return snapshot;
}

async function getUsage(c: RouteContext): Promise<Response> {
  const { principal, env } = c;
  const snapshot = await managementGate(c);
  const analyticsConfig = { accountId: env.CF_ACCOUNT_ID, token: env.CF_ANALYTICS_TOKEN, dataset: env.METERING_DATASET };
  let breakdown: unknown = { available: analyticsConfigured(analyticsConfig) };
  if (c.url.searchParams.get("breakdown") === "true") {
    const since = new Date(`${snapshot.period}-01T00:00:00Z`);
    breakdown = { available: true, since: since.toISOString(), rows: await readUsage(analyticsConfig, principal.accountId, since) };
  }
  return json({
    accountId: principal.accountId,
    plan: principal.plan,
    period: snapshot.period,
    quota: {
      limit: snapshot.monthlyQuota,
      used: snapshot.used,
      reserved: snapshot.reserved,
      remaining: snapshot.quotaRemaining,
      resetsAt: new Date(snapshot.quotaResetsAt).toISOString(),
    },
    rateLimit: { requestsPerMinute: snapshot.requestsPerMinute },
    breakdown,
  });
}

const MAX_WEBHOOK_BYTES = 256 * 1024;
/** Stripe's minimum Checkout lifetime; an open session blocks a second one until then. */
const CHECKOUT_TTL_SECONDS = 35 * 60;

async function handleWebhook(c: BaseContext): Promise<Response> {
  const config = billingConfig(c.env);
  if (!config.webhookSecret) throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  const signature = c.request.headers.get("Stripe-Signature");
  // Reject unsigned traffic before reading any of the body.
  if (!parseSignatureHeader(signature)) throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
  const payload = await readBoundedText(c.request, MAX_WEBHOOK_BYTES);
  if (!(await verifyStripeSignature(payload, signature, config.webhookSecret))) {
    throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
  }
  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    throw new HttpError(400, "invalid_json", "Webhook payload is not JSON");
  }
  if (
    typeof event.id !== "string" ||
    typeof event.type !== "string" ||
    !Number.isSafeInteger(event.created) ||
    typeof event.data?.object !== "object" ||
    event.data.object === null
  ) {
    throw new HttpError(400, "invalid_event", "Webhook payload is not a Stripe event");
  }
  const mode = stripeMode(config);
  if (!mode || event.livemode !== (mode === "live")) {
    // Events of the other mode (or with billing off) are acknowledged, never applied.
    return json({ received: true, applied: false, reason: event.livemode === true ? "live_mode_disabled" : "mode_mismatch" });
  }
  const change = billingChangeFor(config, event);
  if (change.kind === "ignore") return json({ received: true, applied: false });

  const db = c.env.DB;
  const isDuplicate = async () => (await db.prepare("SELECT 1 AS seen FROM billing_events WHERE id = ?").bind(event.id).first("seen")) !== null;
  if (await isDuplicate()) return json({ received: true, applied: false, reason: "duplicate" });

  // Which account: a session this deployment created, or the account whose current
  // subscription this is. Old subscriptions and foreign sessions never touch an account.
  const accountId =
    change.kind === "link"
      ? await db.prepare("SELECT account_id FROM checkout_sessions WHERE id = ? AND completed_at IS NULL").bind(change.sessionId).first<string>("account_id")
      : await db.prepare("SELECT id FROM accounts WHERE stripe_subscription_id = ?").bind(change.subscriptionId).first<string>("id");
  if (!accountId) {
    return json({ received: true, applied: false, reason: change.kind === "link" ? "unknown_session" : "not_current_subscription" });
  }

  // Access follows the subscription's current state in Stripe, not the event payload, so a
  // cancellation delivered before the Checkout event (or any other reordering) cannot
  // leave paid access behind.
  const subscription = await fetchSubscription(config, change.subscriptionId);
  const access = accessFor(config, subscription);
  if (change.kind === "link" && (!access || access.ended || subscription.customer !== change.customerId)) {
    return json({ received: true, applied: false, reason: "subscription_not_active" });
  }
  if (!access) return json({ received: true, applied: false, reason: "no_access_change" });

  const now = new Date().toISOString();
  const claim = db.prepare("INSERT INTO billing_events (id, type, received_at) VALUES (?, ?, ?)").bind(event.id, event.type, now);
  const statements =
    change.kind === "link"
      ? [
          claim,
          db
            .prepare(
              `UPDATE accounts SET plan = ?, stripe_customer_id = ?, stripe_subscription_id = ?,
                 revision = revision + 1, billing_event_at = ?, updated_at = ?
               WHERE id = ? AND plan != 'internal' AND (stripe_customer_id IS NULL OR stripe_customer_id = ?)
                 AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?)
                 AND EXISTS (SELECT 1 FROM checkout_sessions WHERE id = ? AND account_id = ? AND completed_at IS NULL)`,
            )
            .bind(access.plan, change.customerId, change.subscriptionId, event.created, now, accountId, change.customerId, change.subscriptionId, change.sessionId, accountId),
          // Each session links once.
          db.prepare("UPDATE checkout_sessions SET completed_at = ? WHERE id = ? AND completed_at IS NULL").bind(now, change.sessionId),
        ]
      : [
          claim,
          db
            .prepare(
              `UPDATE accounts SET plan = ?, stripe_subscription_id = CASE WHEN ? THEN NULL ELSE stripe_subscription_id END,
                 revision = revision + 1, billing_event_at = ?, updated_at = ?
               WHERE id = ? AND stripe_subscription_id = ? AND plan != 'internal'`,
            )
            .bind(access.plan, access.ended ? 1 : 0, event.created, now, accountId, change.subscriptionId),
        ];

  let results: D1Result[];
  try {
    // The event record and the account change commit together or not at all.
    results = await db.batch(statements);
  } catch (error) {
    if (await isDuplicate()) return json({ received: true, applied: false, reason: "duplicate" });
    throw error;
  }
  const applied = results[1].meta.changes === 1;
  if (applied && change.kind === "link") {
    // A cancellation webhook that raced this one returned before the link existed. Stripe's
    // state already reflects it, so read it once more now that the link is committed.
    const latest = accessFor(config, await fetchSubscription(config, change.subscriptionId));
    if (latest && (latest.ended || latest.plan !== access.plan)) {
      await db
        .prepare(
          `UPDATE accounts SET plan = ?, stripe_subscription_id = CASE WHEN ? THEN NULL ELSE stripe_subscription_id END,
             revision = revision + 1, updated_at = ?
           WHERE id = ? AND stripe_subscription_id = ? AND plan != 'internal'`,
        )
        .bind(latest.plan, latest.ended ? 1 : 0, new Date().toISOString(), accountId, change.subscriptionId)
        .run();
    }
  }
  if (applied) {
    const account = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(accountId).first<AccountRow>();
    if (account) await syncLimiter(c.env, account);
  }
  return json({ received: true, applied });
}

function parseGrace(body: Record<string, unknown>): number {
  const value = body.graceSeconds ?? 86_400;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_ROTATION_GRACE_SECONDS) {
    throw new HttpError(400, "invalid_request", `graceSeconds must be an integer from 0 to ${MAX_ROTATION_GRACE_SECONDS}`);
  }
  return value as number;
}

export const routes: Route[] = [
  ...siteRoutes,
  ...portalRoutes({ syncLimiter }),
  ...catalogRoutes,
  ...globalRoutes,
  imageRoute,
  { method: "GET", pattern: "/v1/health", auth: "public", handler: health },
  { method: "GET", pattern: "/v1/openapi.json", auth: "public", handler: async () => json(openApiDocument(), 200, { "Cache-Control": "public, max-age=300" }) },
  { method: "GET", pattern: "/v1/plans", auth: "public", handler: async () => json({ data: plansView() }) },
  { method: "POST", pattern: "/v1/billing/webhook", auth: "public", handler: handleWebhook },
  // Home-line collectors: HMAC-signed per store, Worker-issued single-use tickets (src/ingest.ts).
  {
    method: "POST",
    pattern: "/v1/ingest/:store",
    auth: "public",
    handler: (c) => handleIngest(c.request, c.env, c.params.store, Date.now),
  },
  // Prices. The operator status route comes before /v1/prices/:store so "status" is never a store.
  { method: "GET", pattern: "/v1/prices/status", auth: "admin", handler: priceHandlers.status },
  { method: "GET", pattern: "/v1/prices/:store", auth: "key", handler: priceHandlers.list },
  { method: "GET", pattern: "/v1/prices/:store/:productId", auth: "key", handler: priceHandlers.product },
  { method: "GET", pattern: "/v1/prices/:store/:productId/history", auth: "key", handler: priceHandlers.history },

  {
    method: "GET",
    pattern: "/v1/account",
    auth: "key",
    handler: async (c) => json({ account: accountView(await requireAccount(c.env.DB, c.principal.accountId)), keyId: c.principal.keyId }),
  },
  { method: "GET", pattern: "/v1/usage", auth: "key", quota: false, handler: getUsage },
  {
    method: "GET",
    pattern: "/v1/keys",
    auth: "key",
    handler: async (c) => json({ data: (await listKeys(c.env.DB, c.principal.accountId)).map((row) => keyView(row, c.env.KEY_ENV)) }),
  },
  {
    method: "POST",
    pattern: "/v1/keys",
    auth: "key",
    handler: async (c) => {
      const name = optionalString(await readJsonObject(c.request), "name", 100) ?? null;
      const { key, createdAt } = await createKey(c.env.DB, c.env.KEY_ENV, c.principal.accountId, name, customer(c));
      return json({ key: issuedKeyView(key, name, createdAt) }, 201);
    },
  },
  {
    method: "POST",
    pattern: "/v1/keys/:keyId/rotate",
    auth: "key",
    handler: async (c) => {
      const keyId = keyIdParam(c);
      const graceSeconds = parseGrace(await readJsonObject(c.request));
      const { key, createdAt, oldExpiresAt, name } = await rotateKey(c.env.DB, c.env.KEY_ENV, c.principal.accountId, keyId, graceSeconds, customer(c));
      await endKeyInLimiter(c.env, c.principal.accountId, keyId, Date.parse(oldExpiresAt), "key_expired");
      forgetKey(c.env, keyId, (work) => c.ctx.waitUntil(work));
      return json({ key: issuedKeyView(key, name, createdAt), previousKey: { id: keyId, expiresAt: oldExpiresAt } }, 201);
    },
  },
  {
    method: "DELETE",
    pattern: "/v1/keys/:keyId",
    auth: "key",
    handler: async (c) => json({ key: keyView(await revokeAndPropagate(c, c.principal.accountId, keyIdParam(c), customer(c)), c.env.KEY_ENV) }),
  },
  {
    method: "POST",
    pattern: "/v1/billing/checkout",
    auth: "key",
    quota: false,
    handler: async (c) => {
      await managementGate(c);
      const body = await readJsonObject(c.request);
      const config = billingConfig(c.env);
      if (!checkoutEnabled(config)) throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
      const account = await requireAccount(c.env.DB, c.principal.accountId);
      if (account.plan === "internal") throw new HttpError(409, "internal_account", "Internal accounts are not billed");
      // One subscription per account: plan changes go through that subscription, so a
      // delayed Checkout can never replace a newer one.
      if (account.stripe_subscription_id) throw new HttpError(409, "subscription_exists", "This account already has a subscription");
      const plan = body.plan;
      if (!isPlanId(plan) || !PLANS[plan].purchasable) throw new HttpError(400, "invalid_plan", "plan must be one of: starter, pro, business");
      const successUrl = httpsUrl(body.successUrl, "successUrl");
      const cancelUrl = httpsUrl(body.cancelUrl, "cancelUrl");
      // One Checkout per account at a time. Every session of the last 24 h (Stripe's longest
      // lifetime) without a webhook result is checked with Stripe first: an open one is
      // handed back (same plan) or refused (other plan), a paid one blocks until its webhook
      // lands, and only expired ones are set aside. Two sessions can never both take payment.
      const db = c.env.DB;
      const since = new Date(Date.now() - 86_400_000).toISOString();
      const UNRESOLVED = `account_id = ? AND completed_at IS NULL AND (expires_at IS NULL OR expires_at > 0) AND created_at > ?`;
      const unresolved = await db
        .prepare(`SELECT id, plan, price_id, url, success_url, cancel_url FROM checkout_sessions WHERE ${UNRESOLVED} ORDER BY created_at DESC LIMIT 5`)
        .bind(account.id, since)
        .all<{ id: string; plan: PlanId; price_id: string; url: string | null; success_url: string | null; cancel_url: string | null }>();
      for (const pending of unresolved.results) {
        const state = await fetchCheckoutSession(config, pending.id);
        if (state.status === "expired") {
          await db.prepare("UPDATE checkout_sessions SET expires_at = 0 WHERE id = ? AND completed_at IS NULL").bind(pending.id).run();
          continue;
        }
        if (state.status === "complete") {
          throw new HttpError(409, "checkout_processing", "A payment for this account is being processed. Your plan updates in a moment.");
        }
        const url = state.url ?? pending.url;
        // Handed back only to an identical request: same plan, price and return URLs.
        const same =
          pending.plan === plan && pending.price_id === config.prices[plan] && pending.success_url === successUrl && pending.cancel_url === cancelUrl;
        if (!same || !url) {
          throw new HttpError(409, "checkout_pending", `A ${PLANS[pending.plan].name} checkout is already open for this account. Finish it, or wait for it to expire (within 35 minutes).`);
        }
        return json({ checkoutUrl: url, sessionId: pending.id, plan: pending.plan, reused: true });
      }
      // A few minutes over Stripe's 30-minute minimum, so network time can't push it under.
      const session = await createCheckoutSession(config, {
        accountId: account.id,
        stripeCustomerId: account.stripe_customer_id,
        email: account.email,
        plan,
        successUrl,
        cancelUrl,
        expiresAt: Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SECONDS,
      });
      const now = new Date().toISOString();
      const [insert] = await db.batch([
        db
          .prepare(
            `INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at, url, expires_at, success_url, cancel_url)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM checkout_sessions WHERE ${UNRESOLVED})`,
          )
          .bind(session.sessionId, account.id, session.plan, session.priceId, now, session.url, session.expiresAt, successUrl, cancelUrl, account.id, since),
        db
          .prepare("UPDATE accounts SET stripe_customer_id = ?, updated_at = ? WHERE id = ? AND stripe_customer_id IS NULL")
          .bind(session.customerId, now, account.id),
      ]);
      if (insert.meta.changes !== 1) {
        // A parallel request recorded its session first. Ours was never shown to anyone;
        // expire it so it can't be paid, and let the caller retry (which reuses that one).
        await expireCheckoutSession(config, session.sessionId);
        throw new HttpError(409, "checkout_pending", "A checkout for this account was just opened. Try again.");
      }
      return json({ checkoutUrl: session.url, sessionId: session.sessionId, plan: session.plan }, 201);
    },
  },

  {
    method: "POST",
    pattern: "/v1/admin/accounts",
    auth: "admin",
    handler: async (c) => {
      const body = await readJsonObject(c.request);
      const name = optionalString(body, "name", 200);
      if (!name) throw new HttpError(400, "invalid_request", "name is required");
      const email = optionalString(body, "email", 320) ?? null;
      const plan = body.plan ?? "free";
      if (!isPlanId(plan)) throw new HttpError(400, "invalid_plan", "Unknown plan");
      const patch = parseAccountPatch({ requestsPerMinute: body.requestsPerMinute, monthlyQuota: body.monthlyQuota });
      const { account, key } = await createAccount(c.env.DB, c.env.KEY_ENV, {
        name,
        email,
        plan,
        rpmOverride: patch.rpmOverride ?? null,
        quotaOverride: patch.quotaOverride ?? null,
      });
      await syncLimiter(c.env, account);
      return json({ account: accountView(account), key: issuedKeyView(key, "default", account.created_at) }, 201);
    },
  },
  {
    method: "GET",
    pattern: "/v1/admin/accounts/:accountId",
    auth: "admin",
    handler: async (c) => {
      const account = await requireAccount(c.env.DB, accountIdParam(c));
      return json({ account: accountView(account), keys: (await listKeys(c.env.DB, account.id)).map((row) => keyView(row, c.env.KEY_ENV)) });
    },
  },
  {
    method: "PATCH",
    pattern: "/v1/admin/accounts/:accountId",
    auth: "admin",
    handler: async (c) => {
      const accountId = accountIdParam(c);
      await requireAccount(c.env.DB, accountId);
      const account = await updateAccount(c.env.DB, accountId, parseAccountPatch(await readJsonObject(c.request)));
      await syncLimiter(c.env, account);
      return json({ account: accountView(account) });
    },
  },
  {
    method: "POST",
    pattern: "/v1/admin/accounts/:accountId/keys",
    auth: "admin",
    handler: async (c) => {
      const accountId = accountIdParam(c);
      await requireAccount(c.env.DB, accountId);
      const name = optionalString(await readJsonObject(c.request), "name", 100) ?? null;
      const { key, createdAt } = await createKey(c.env.DB, c.env.KEY_ENV, accountId, name, "admin");
      return json({ key: issuedKeyView(key, name, createdAt) }, 201);
    },
  },
  {
    method: "DELETE",
    pattern: "/v1/admin/accounts/:accountId/keys/:keyId",
    auth: "admin",
    handler: async (c) => json({ key: keyView(await revokeAndPropagate(c, accountIdParam(c), keyIdParam(c), "admin"), c.env.KEY_ENV) }),
  },
];
