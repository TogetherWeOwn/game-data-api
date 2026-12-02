import { version } from "../package.json";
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
  type AccountRow,
} from "./accounts";
import {
  billingChangeFor,
  checkoutEnabled,
  createCheckoutSession,
  verifyStripeSignature,
  type BillingConfig,
  type StripeEvent,
} from "./billing";
import type { WorkerEnv } from "./env";
import { errorResponse, HttpError, json, optionalString, readJsonObject } from "./http";
import { isAccountId, isKeyId } from "./keys";
import { analyticsConfigured, readUsage } from "./metering";
import { openApiDocument } from "./openapi";
import { isPlanId, PLANS } from "./plans";
import { forgetKey, limiterStub, type BaseContext, type Route, type RouteContext } from "./routes";

function billingConfig(env: WorkerEnv): BillingConfig {
  return {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    prices: { starter: env.STRIPE_PRICE_STARTER, pro: env.STRIPE_PRICE_PRO, business: env.STRIPE_PRICE_BUSINESS },
  };
}

/** Pushes an account's current limits and status to its limiter. */
async function syncLimiter(env: WorkerEnv, account: AccountRow): Promise<void> {
  await limiterStub(env, account.id).configure(limitsOf(account), account.status);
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

async function revokeAndPropagate(c: BaseContext, accountId: string, keyId: string) {
  const row = await revokeKey(c.env.DB, accountId, keyId);
  await limiterStub(c.env, accountId).revokeKey(keyId);
  forgetKey(c.env, keyId);
  return row;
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
  let schemaVersion: number | null;
  try {
    schemaVersion = await c.env.DB
      .prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1")
      .first<number>("version");
  } catch {
    return errorResponse(503, "database_unavailable", "Database health check failed", {}, c.requestId);
  }
  if (schemaVersion === null) {
    return errorResponse(503, "schema_unavailable", "Database schema is unavailable", {}, c.requestId);
  }
  return json({ version, commit: c.env.BUILD_COMMIT, d1Reachable: true });
}

async function getUsage(c: RouteContext): Promise<Response> {
  const { principal, env } = c;
  const snapshot = await limiterStub(env, principal.accountId).usage(principal.limits, principal.accountStatus);
  if (snapshot.limited) {
    const retryAfter = String(Math.max(1, Math.ceil(snapshot.limited.retryAfterMs / 1000)));
    throw new HttpError(429, "rate_limited", "Too many usage reads; try again shortly", { "Retry-After": retryAfter });
  }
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
      remaining: snapshot.quotaRemaining,
      resetsAt: new Date(snapshot.quotaResetsAt).toISOString(),
    },
    rateLimit: { requestsPerMinute: snapshot.requestsPerMinute },
    breakdown,
  });
}

async function handleWebhook(c: BaseContext): Promise<Response> {
  const config = billingConfig(c.env);
  if (!config.webhookSecret) throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  const payload = await c.request.text();
  if (payload.length > 256 * 1024) throw new HttpError(413, "body_too_large", "Webhook payload too large");
  if (!(await verifyStripeSignature(payload, c.request.headers.get("Stripe-Signature"), config.webhookSecret))) {
    throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
  }
  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    throw new HttpError(400, "invalid_json", "Webhook payload is not JSON");
  }
  if (typeof event.id !== "string" || typeof event.type !== "string" || typeof event.data?.object !== "object") {
    throw new HttpError(400, "invalid_event", "Webhook payload is not a Stripe event");
  }
  if (event.livemode !== false) {
    // Live money is off: a live event is acknowledged and ignored, never applied.
    return json({ received: true, applied: false, reason: "live_mode_disabled" });
  }

  const db = c.env.DB;
  const claim = await db
    .prepare("INSERT INTO billing_events (id, type, received_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING")
    .bind(event.id, event.type, new Date().toISOString())
    .run();
  if (claim.meta.changes === 0) return json({ received: true, applied: false, reason: "duplicate" });

  try {
    const change = billingChangeFor(config, event);
    let account: AccountRow | null = null;
    const now = new Date().toISOString();
    if (change.kind === "link" && isAccountId(change.accountId)) {
      await db
        .prepare(
          `UPDATE accounts SET plan = ?, stripe_customer_id = ?, stripe_subscription_id = ?, updated_at = ?
           WHERE id = ? AND (stripe_customer_id IS NULL OR stripe_customer_id = ?)`,
        )
        .bind(change.plan, change.customerId, change.subscriptionId, now, change.accountId, change.customerId)
        .run();
      account = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(change.accountId).first<AccountRow>();
    } else if (change.kind === "plan") {
      account = await db
        .prepare("SELECT * FROM accounts WHERE stripe_customer_id = ?")
        .bind(change.customerId)
        .first<AccountRow>();
      if (account && account.plan !== "internal") {
        const ended = change.plan === "free";
        await db
          .prepare("UPDATE accounts SET plan = ?, stripe_subscription_id = ?, updated_at = ? WHERE id = ?")
          .bind(change.plan, ended ? null : change.subscriptionId, now, account.id)
          .run();
        account = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(account.id).first<AccountRow>();
      }
    }
    if (account) await syncLimiter(c.env, account);
    return json({ received: true, applied: change.kind !== "ignore" && account !== null });
  } catch (error) {
    // Release the claim so Stripe's retry can apply the event.
    await db.prepare("DELETE FROM billing_events WHERE id = ?").bind(event.id).run();
    throw error;
  }
}

function parseGrace(body: Record<string, unknown>): number {
  const value = body.graceSeconds ?? 86_400;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_ROTATION_GRACE_SECONDS) {
    throw new HttpError(400, "invalid_request", `graceSeconds must be an integer from 0 to ${MAX_ROTATION_GRACE_SECONDS}`);
  }
  return value as number;
}

export const routes: Route[] = [
  { method: "GET", pattern: "/v1/health", auth: "public", handler: health },
  { method: "GET", pattern: "/v1/openapi.json", auth: "public", handler: async () => json(openApiDocument(), 200, { "Cache-Control": "public, max-age=300" }) },
  { method: "GET", pattern: "/v1/plans", auth: "public", handler: async () => json({ data: plansView() }) },
  { method: "POST", pattern: "/v1/billing/webhook", auth: "public", handler: handleWebhook },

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
      const { key, createdAt } = await createKey(c.env.DB, c.env.KEY_ENV, c.principal.accountId, name);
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
      const { key, createdAt, oldExpiresAt, name } = await rotateKey(c.env.DB, c.env.KEY_ENV, c.principal.accountId, keyId, graceSeconds);
      if (graceSeconds === 0) await revokeAndPropagate(c, c.principal.accountId, keyId);
      forgetKey(c.env, keyId);
      return json({ key: issuedKeyView(key, name, createdAt), previousKey: { id: keyId, expiresAt: oldExpiresAt } }, 201);
    },
  },
  {
    method: "DELETE",
    pattern: "/v1/keys/:keyId",
    auth: "key",
    handler: async (c) => json({ key: keyView(await revokeAndPropagate(c, c.principal.accountId, keyIdParam(c)), c.env.KEY_ENV) }),
  },
  {
    method: "POST",
    pattern: "/v1/billing/checkout",
    auth: "key",
    handler: async (c) => {
      const body = await readJsonObject(c.request);
      const config = billingConfig(c.env);
      if (!checkoutEnabled(config)) throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
      const account = await requireAccount(c.env.DB, c.principal.accountId);
      if (account.plan === "internal") throw new HttpError(409, "internal_account", "Internal accounts are not billed");
      const session = await createCheckoutSession(config, {
        accountId: account.id,
        stripeCustomerId: account.stripe_customer_id,
        email: account.email,
        plan: body.plan,
        successUrl: body.successUrl,
        cancelUrl: body.cancelUrl,
      });
      if (!account.stripe_customer_id) {
        await c.env.DB
          .prepare("UPDATE accounts SET stripe_customer_id = ?, updated_at = ? WHERE id = ? AND stripe_customer_id IS NULL")
          .bind(session.customerId, new Date().toISOString(), account.id)
          .run();
      }
      return json({ checkoutUrl: session.url, sessionId: session.sessionId }, 201);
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
      const { key, createdAt } = await createKey(c.env.DB, c.env.KEY_ENV, accountId, name);
      return json({ key: issuedKeyView(key, name, createdAt) }, 201);
    },
  },
  {
    method: "DELETE",
    pattern: "/v1/admin/accounts/:accountId/keys/:keyId",
    auth: "admin",
    handler: async (c) => json({ key: keyView(await revokeAndPropagate(c, accountIdParam(c), keyIdParam(c)), c.env.KEY_ENV) }),
  },
];
