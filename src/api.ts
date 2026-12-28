import { apiErrorDoc, HISTORICAL_LOWS_DENIAL, SALE_CALENDAR_DENIAL } from "./api-errors";
import { priceAlertRoutes } from "./alerts/routes";
import { redriveNewsWebhookRoute } from "./news-webhooks/delivery";
import { newsWebhookRoutes } from "./news-webhooks/routes";
import { isD1BusyError } from "./d1-errors";
import { mappingRoutes } from "./catalog/mapstatus";
import { enabledIngestStores, handleIngest } from "./ingest";
import { version } from "../package.json";
import { igdbDumpHealth } from "./catalog/dump";
import { catalogHealth } from "./catalog/refresh";
import { availabilityRoutes } from "./availability/routes";
import { catalogRoutes } from "./catalog/routes";
import { subscriptionRoutes } from "./subscriptions/routes";
import { subscriptionHealth } from "./subscriptions/refresh";
import { ageRatingRoutes } from "./age-ratings/routes";
import { requirementsRoute } from "./requirements/route";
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
  checkoutInvoiceStatus,
  endUnpaidSubscription,
  proofSessionExpired,
  TERMINAL_STATUSES,
  checkoutEnabled,
  fetchSubscription,
  createCheckoutSession,
  expireCheckoutSession,
  fetchCheckoutSession,
  httpsUrl,
  parseSignatureHeader,
  stripeMode,
  verifyStripeSignature,
  webhookProofId,
  priceSettled,
  type SubscriptionState,
  PROOF_SESSION_PURPOSE,
  type BillingChange,
  type BillingConfig,
  type StripeEvent,
} from "./billing";
import { billingUpgradeAvailable } from "./billing-portal";
import {
  battleNetIngestEnabled,
  newsPaidReadEnabled,
  newsWebhooksEnabled,
  statusEnabled,
  type WorkerEnv,
} from "./env";
import { exportRoutes } from "./exports/routes";
import { funnelRoute } from "./funnel";
import { scorecardRoute } from "./scorecard";
import {
  errorResponse,
  HttpError,
  json,
  optionalString,
  readBoundedText,
  readJsonObject,
} from "./http";
import { imageRoute } from "./images/route";
import { isAccountId, isKeyId, sha256Hex } from "./keys";
import type { UsageSnapshot } from "./limiter";
import { analyticsConfigured, readUsage } from "./metering";
import { gameNewsRoute } from "./news/routes";
import { newsTakedownRoutes } from "./news/takedowns";
import { publisherTakedownRoutes } from "./news/publisher-takedowns";
import { openApiDocument } from "./openapi";
import { isPlanId, PLANS, publicPlans, type Limits, type PlanId } from "./plans";
import { cachedPriceHealth } from "./prices/overview";
import { priceHandlers } from "./prices/read";
import { gameHistoricalLows, productHistoricalLows } from "./prices/historical";
import { SALE_CALENDAR_PATH, saleCalendar } from "./prices/sale-calendar";
import {
  quotaCheckout,
  quotaLinkCheckout,
  quotaPaid,
  quotaUpgrade,
  trackQuotaUpgrade,
} from "./quota-upgrade";
import { portalRoutes } from "./portal";
import { siteRoutes } from "./site/routes";
import { offerRoutes } from "./offers/routes";
import { mcpRoutes } from "./mcp/route";
import {
  forgetKey,
  limiterStub,
  type BaseContext,
  type Method,
  type Route,
  type RouteContext,
} from "./routes";

export async function syncLimiter(env: WorkerEnv, account: AccountRow): Promise<void> {
  try {
    await limiterStub(env, account.id).configure({
      limits: limitsOf(account),
      status: account.status,
      revision: account.revision,
    });
  } catch {
    console.error({ code: "limiter_sync_failed" });
  }
}

async function propagateKeyEnd(
  c: BaseContext,
  accountId: string,
  keyId: string,
  at: number,
  code: "key_revoked" | "key_expired",
) {
  try {
    await limiterStub(c.env, accountId).endKeyAt(keyId, at, code);
  } catch {
    console.error({ code: "limiter_key_end_failed" });
  }
  forgetKey(c.env, keyId, (work) => c.ctx.waitUntil(work));
}

function keyIdParam(c: BaseContext): string {
  const keyId = c.params.keyId;
  if (!isKeyId(keyId))
    throw new HttpError(404, "key_not_found", "No key with that id on this account");
  return keyId;
}

function accountIdParam(c: BaseContext): string {
  const accountId = c.params.accountId;
  if (!isAccountId(accountId))
    throw new HttpError(404, "account_not_found", "No account with that id");
  return accountId;
}

async function revokeAndPropagate(c: BaseContext, accountId: string, keyId: string, actor: Actor) {
  const { key, endedPredecessors } = await revokeKey(c.env.DB, accountId, keyId, actor);
  const now = Date.now();
  await propagateKeyEnd(c, accountId, keyId, now, "key_revoked");
  for (const predecessor of endedPredecessors) {
    await propagateKeyEnd(c, accountId, predecessor, now, "key_expired");
  }
  return key;
}

function customer(c: RouteContext): Actor {
  return { keyId: c.principal.keyId };
}

async function health(c: BaseContext): Promise<Response> {
  try {
    const schemaVersion = await c.env.DB.prepare(
      "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1",
    ).first<number>("version");
    if (schemaVersion === null) {
      return errorResponse(
        503,
        "schema_unavailable",
        "Database schema is unavailable",
        {},
        c.requestId,
        c.url.origin + apiErrorDoc("schema_unavailable"),
      );
    }
    const [catalog, igdbDump, prices, billing, subscriptions] = await Promise.all([
      catalogHealth(c.env),
      igdbDumpHealth(c.env),
      cachedPriceHealth(c.env, Date.now()),
      billingHealth(c.env),
      subscriptionHealth(c.env.DB),
    ]);
    return json({
      version,
      commit: c.env.BUILD_COMMIT,
      d1Reachable: true,
      catalog,
      igdbDump,
      prices,
      billing,
      subscriptions,
      battlenetIngestEnabled: battleNetIngestEnabled(c.env),
      ingestStores: enabledIngestStores(c.env),
    });
  } catch (error) {
    if (isD1BusyError(error)) throw error;
    return errorResponse(
      503,
      "database_unavailable",
      "Database health check failed",
      {},
      c.requestId,
      c.url.origin + apiErrorDoc("database_unavailable"),
    );
  }
}

async function billingHealth(
  env: WorkerEnv,
): Promise<{ mode: string; deploy: string; webhook: "verified" | "unverified" } | { mode: "off" }> {
  const config = billingConfig(env);
  const mode = checkoutEnabled(config) ? stripeMode(config) : null;
  if (!mode) return { mode: "off" };
  return {
    mode,
    deploy: deployIdOf(env),
    webhook: (await webhookProven(env, config)) ? "verified" : "unverified",
  };
}

async function managementGate(c: RouteContext) {
  const { principal, env } = c;
  let snapshot: UsageSnapshot;
  try {
    snapshot = await limiterStub(env, principal.accountId).usage(
      principal.keyId,
      { limits: principal.limits, status: principal.accountStatus, revision: principal.revision },
      { revoked: false, expiresAt: principal.keyExpiresAt },
    );
  } catch {
    throw new HttpError(
      503,
      "limiter_unavailable",
      "Request admission is temporarily unavailable",
      { "Retry-After": "1" },
    );
  }
  if (snapshot.denied === "account_suspended")
    throw new HttpError(403, "account_suspended", "This account is suspended. Contact support.");
  if (snapshot.denied) {
    const code = snapshot.denied === "key_expired" ? "api_key_expired" : "api_key_revoked";
    throw new HttpError(401, code, "This API key is no longer active", {
      "WWW-Authenticate": 'Bearer realm="game-data-api"',
    });
  }
  if (snapshot.limited) {
    const retryAfter = String(Math.max(1, Math.ceil(snapshot.limited.retryAfterMs / 1000)));
    throw new HttpError(
      429,
      "rate_limited",
      `Too many account management requests. Retry after ${retryAfter} seconds.`,
      { "Retry-After": retryAfter },
    );
  }
  if (!(await keyIsActive(env.DB, principal.keyId))) {
    throw new HttpError(401, "api_key_revoked", "This API key is no longer active", {
      "WWW-Authenticate": 'Bearer realm="game-data-api"',
    });
  }
  return snapshot;
}

function managementRoute(
  method: Method,
  pattern: string,
  handler: (c: RouteContext, snapshot: UsageSnapshot) => Promise<Response>,
): Route {
  return {
    method,
    pattern,
    auth: "key",
    quota: false,
    handler: async (c) => handler(c, await managementGate(c)),
  };
}

async function getUsage(c: RouteContext, snapshot: UsageSnapshot): Promise<Response> {
  const { principal, env } = c;
  const analyticsConfig = {
    accountId: env.CF_ACCOUNT_ID,
    token: env.CF_ANALYTICS_TOKEN,
    dataset: env.METERING_DATASET,
  };
  let breakdown: unknown = { available: analyticsConfigured(analyticsConfig) };
  if (c.url.searchParams.get("breakdown") === "true") {
    const since = new Date(`${snapshot.period}-01T00:00:00Z`);
    breakdown = {
      available: true,
      since: since.toISOString(),
      rows: await readUsage(analyticsConfig, principal.accountId, since),
    };
  }
  const nudge = quotaUpgrade(
    principal,
    snapshot.accountRevision,
    snapshot.monthlyQuota,
    snapshot.quotaRemaining,
    c.url.origin,
  );
  let upgrade;
  if (nudge) {
    const account = await requireAccount(env.DB, principal.accountId);
    if (account.plan === principal.plan && account.revision === principal.revision) {
      const action = account.stripe_subscription_id
        ? account.plan === "starter" && billingUpgradeAvailable(env)
          ? "subscription"
          : "contact"
        : checkoutEnabled(billingConfig(env))
          ? "checkout"
          : "contact";
      upgrade = { ...nudge, action };
      trackQuotaUpgrade(c, principal, snapshot.period, nudge);
    }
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
    ...(upgrade ? { upgrade } : {}),
    breakdown,
  });
}

const MAX_WEBHOOK_BYTES = 256 * 1024;
// SQLite reads the previous plan on the RHS.
const PAID_FUNNEL_FLAG =
  "CASE WHEN funnel_day IS NOT NULL AND plan = 'free' AND ?1 IN ('starter', 'pro', 'business') THEN 1 ELSE funnel_paid END";
const planLimitSql = (limit: keyof Limits, plan: string) =>
  `CASE ${plan} ${Object.values(PLANS)
    .map(({ id, [limit]: value }) => `WHEN '${id}' THEN ${value}`)
    .join(" ")} END`;
/**
 * Sets a hand-set limit from the row's values at write time. ?1 is the new plan. An ended subscription
 * removes it; an upgrade (as in isUpgrade) removes it when it is lower than the new plan's limit.
 */
const billedLimitSql = (column: string, limit: keyof Limits, ended: "?2" | "0") =>
  `${column} = CASE WHEN ${ended} OR (${planLimitSql("monthlyQuota", "?1")} > ${planLimitSql("monthlyQuota", "plan")}
     AND ${column} < ${planLimitSql(limit, "?1")}) THEN NULL ELSE ${column} END`;
const billedLimitsSql = (ended: "?2" | "0") =>
  `${billedLimitSql("rpm_override", "requestsPerMinute", ended)},
   ${billedLimitSql("quota_override", "monthlyQuota", ended)}`;
/** A few minutes above Stripe's 30-minute minimum to allow for network time. */
const CHECKOUT_TTL_SECONDS = 35 * 60;
const UNRESOLVED_CHECKOUT = "account_id = ? AND completed_at IS NULL AND expires_at IS NOT 0";
/**
 * Advances on every account write except limit and status edits. Billing never touches the status, and it
 * settles hand-set limits from the row it writes (billedLimitSql), so neither edit makes its Stripe read stale.
 */
const BILLING_REVISION = "(revision - limit_edits)";
const CAN_START_CHECKOUT =
  "id = ? AND status = 'active' AND plan != 'internal' AND stripe_subscription_id IS NULL";
const checkoutChanged = () =>
  new HttpError(409, "checkout_pending", "An earlier checkout just changed. Try again.", {
    "Retry-After": "1",
  });
const checkoutProcessing = () =>
  new HttpError(
    409,
    "checkout_processing",
    "A payment for this account is being processed. Your plan updates in a moment.",
  );

async function reserveCheckout(db: D1Database, accountId: string, request: string) {
  const hash = await sha256Hex(request);
  const id = crypto.randomUUID();
  const expiresAt = Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SECONDS;
  const attempt = await db
    .prepare(
      `INSERT INTO checkout_attempts (account_id, id, request_hash, expires_at)
     SELECT ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM checkout_sessions WHERE ${UNRESOLVED_CHECKOUT})
       AND EXISTS (SELECT 1 FROM accounts WHERE ${CAN_START_CHECKOUT})
     ON CONFLICT(account_id) DO UPDATE SET id = excluded.id, request_hash = excluded.request_hash, expires_at = excluded.expires_at
       WHERE checkout_attempts.expires_at <= unixepoch()
     RETURNING id, expires_at`,
    )
    .bind(accountId, id, hash, expiresAt, accountId, accountId)
    .first<{ id: string; expires_at: number }>();
  if (attempt) return attempt;
  const retry = await db
    .prepare(
      `SELECT id, expires_at FROM checkout_attempts WHERE account_id = ? AND request_hash = ? AND expires_at > unixepoch()
       AND NOT EXISTS (SELECT 1 FROM checkout_sessions WHERE ${UNRESOLVED_CHECKOUT})
       AND EXISTS (SELECT 1 FROM accounts WHERE ${CAN_START_CHECKOUT})`,
    )
    .bind(accountId, hash, accountId, accountId)
    .first<{ id: string; expires_at: number }>();
  if (retry) return retry;
  throw checkoutChanged();
}

async function handleWebhook(c: BaseContext): Promise<Response> {
  const config = billingConfig(c.env);
  if (!config.webhookSecret)
    throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  const signature = c.request.headers.get("Stripe-Signature");
  if (!parseSignatureHeader(signature))
    throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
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
    return json({
      received: true,
      applied: false,
      reason: event.livemode === true ? "live_mode_disabled" : "mode_mismatch",
    });
  }
  const db = c.env.DB;
  await recordWebhookProof(c, config, event);
  let change: BillingChange = billingChangeFor(config, event);
  let checkoutInvoicePaid = false;
  if (change.kind === "ignore") return json({ received: true, applied: false });

  const isDuplicate = async () =>
    (await db
      .prepare("SELECT 1 AS seen FROM billing_events WHERE id = ?")
      .bind(event.id)
      .first("seen")) !== null;
  if (await isDuplicate()) return json({ received: true, applied: false, reason: "duplicate" });
  const now = () => new Date().toISOString();
  const claim = () =>
    db
      .prepare("INSERT OR IGNORE INTO billing_events (id, type, received_at) VALUES (?, ?, ?)")
      .bind(event.id, event.type, now());

  if (change.kind === "unpaid") {
    const pending = await db
      .prepare("SELECT 1 AS n FROM checkout_sessions WHERE id = ?")
      .bind(change.sessionId)
      .first("n");
    if (pending === null)
      return json({ received: true, applied: false, reason: "unknown_session" });
    if (change.subscriptionId) {
      const checkout = await fetchCheckoutSession(config, change.sessionId);
      if (checkout.subscriptionId !== change.subscriptionId || !checkout.customerId) {
        return json({ received: true, applied: false, reason: "subscription_mismatch" });
      }
      const owned = await db
        .prepare("SELECT 1 AS n FROM accounts WHERE stripe_subscription_id = ?")
        .bind(change.subscriptionId)
        .first("n");
      if (owned === null) {
        const sessionId = change.sessionId;
        const hold = () =>
          db
            .prepare(
              `UPDATE checkout_sessions SET expires_at = ${HELD_SESSION} WHERE id = ? AND completed_at IS NULL`,
            )
            .bind(sessionId)
            .run();
        const beginCleanup = async () => {
          const reserved = await db
            .prepare(`UPDATE checkout_sessions SET expires_at = ${CLEANUP_SESSION}
                      WHERE id = ? AND completed_at IS NULL AND (expires_at IS NULL OR expires_at > 0 OR expires_at = ${CLEANUP_SESSION})`)
            .bind(sessionId)
            .run();
          return reserved.meta.changes === 1;
        };
        const outcome = await endUnpaidSubscription(
          config,
          change.subscriptionId,
          checkout.invoiceId,
          undefined,
          beginCleanup,
        );
        if (outcome === "paid") {
          checkoutInvoicePaid = true;
          await db
            .prepare(`UPDATE checkout_sessions SET expires_at = ${HELD_SESSION}
            WHERE id = ? AND completed_at IS NULL AND expires_at = ${CLEANUP_SESSION}`)
            .bind(sessionId)
            .run();
          change = {
            kind: "link",
            sessionId,
            customerId: checkout.customerId,
            subscriptionId: change.subscriptionId,
          };
        } else if (outcome === "reconcile") {
          await hold();
          console.error({
            code: "billing_failed_checkout_needs_reconciliation",
            subscriptionId: change.subscriptionId,
            sessionId,
          });
          await claim().run();
          return json({ received: true, applied: false, reason: "needs_reconciliation" });
        } else {
          const [, released] = await db.batch([
            claim(),
            db
              .prepare(
                `UPDATE checkout_sessions SET expires_at = 0 WHERE id = ? AND completed_at IS NULL AND expires_at IS NOT ${HELD_SESSION}`,
              )
              .bind(sessionId),
          ]);
          return json({ received: true, applied: released.meta.changes === 1 });
        }
      }
    }
    if (change.kind === "unpaid") {
      const [, released] = await db.batch([
        claim(),
        db
          .prepare(
            "UPDATE checkout_sessions SET expires_at = 0 WHERE id = ? AND completed_at IS NULL AND (expires_at IS NULL OR expires_at > 0)",
          )
          .bind(change.sessionId),
      ]);
      return json({ received: true, applied: released.meta.changes === 1 });
    }
  }
  const { subscriptionId } = change;

  const session =
    change.kind === "link"
      ? await db
          .prepare(
            "SELECT account_id, plan, price_id, completed_at, expires_at FROM checkout_sessions WHERE id = ?",
          )
          .bind(change.sessionId)
          .first<{
            account_id: string;
            plan: PlanId;
            price_id: string;
            completed_at: string | null;
            expires_at: number | null;
          }>()
      : null;
  const found =
    change.kind === "link"
      ? (session?.account_id ?? null)
      : await db
          .prepare("SELECT id FROM accounts WHERE stripe_subscription_id = ?")
          .bind(subscriptionId)
          .first<string>("id");
  if (!found) {
    return json({
      received: true,
      applied: false,
      reason: change.kind === "link" ? "unknown_session" : "not_current_subscription",
    });
  }
  const accountId: string = found;

  // Access follows the subscription's current state in Stripe, not the event payload, so a
  // cancellation delivered before the Checkout event (or any other reordering) cannot
  // leave paid access behind.
  const accessNow = async () => {
    const subscription = await fetchSubscription(config, subscriptionId);
    const sold =
      session && subscription.priceId === session.price_id
        ? session.plan
        : await retiredPlan(db, subscription.priceId);
    const access = accessFor(config, subscription, sold);
    if (!access && ["active", "trialing", "past_due"].includes(subscription.status)) {
      console.error({ code: "billing_unmapped_price", priceId: subscription.priceId });
    }
    return { subscription, access };
  };
  const revisionOf = () =>
    db
      .prepare(`SELECT ${BILLING_REVISION} AS revision FROM accounts WHERE id = ?`)
      .bind(accountId)
      .first<number>("revision");
  const ATTEMPTS = 4;
  const busy = () =>
    new HttpError(503, "billing_busy", "Billing is changing for this account; retry");

  const entitled = async (
    settled: string,
    subscription: SubscriptionState,
    access: { plan: PlanId; ended: boolean },
  ): Promise<PlanId> => {
    if (access.ended || !isUpgrade(settled, access.plan)) return access.plan;
    if (subscription.status === "active" && (await priceSettled(config, subscription)))
      return access.plan;
    console.warn({
      code: "billing_upgrade_unsettled",
      subscriptionId,
      status: subscription.status,
    });
    return settled as PlanId;
  };

  // Runs in the transaction of the account write, so it sees the row that write replaces.
  type LimitsBefore = Pick<AccountRow, "plan" | "rpm_override" | "quota_override">;
  const limitsBefore = () =>
    db
      .prepare("SELECT plan, rpm_override, quota_override FROM accounts WHERE id = ?")
      .bind(accountId);
  const reportKeptLimits = (before: LimitsBefore, plan: PlanId | null) => {
    if (!plan || plan === "free" || !isUpgrade(plan, before.plan)) return;
    if (before.rpm_override === null && before.quota_override === null) return;
    console.warn({
      code: "billing_hand_set_limits_kept",
      subscriptionId,
      from: before.plan,
      to: plan,
    });
  };

  const applyCurrent = async (): Promise<
    { wrote: boolean; changed: boolean } | "no_access_change"
  > => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const row = await db
        .prepare(
          `SELECT plan, ${BILLING_REVISION} AS revision FROM accounts WHERE id = ? AND stripe_subscription_id = ?`,
        )
        .bind(accountId, subscriptionId)
        .first<{ plan: string; revision: number }>();
      if (!row) return { wrote: false, changed: false };
      const { subscription, access } = await accessNow();
      if (!access) {
        const bumped = await db
          .prepare(
            `UPDATE accounts SET revision = revision + 1 WHERE id = ? AND stripe_subscription_id = ? AND ${BILLING_REVISION} = ?`,
          )
          .bind(accountId, subscriptionId, row.revision)
          .run();
        if (bumped.meta.changes === 1 || (await revisionOf()) === row.revision)
          return "no_access_change";
        continue;
      }
      const plan = await entitled(row.plan, subscription, access);
      const [before, result] = await db.batch<LimitsBefore>([
        limitsBefore(),
        db
          .prepare(
            `UPDATE accounts SET plan = ?1, stripe_subscription_id = CASE WHEN ?2 THEN NULL ELSE stripe_subscription_id END,
             ${billedLimitsSql("?2")},
             funnel_paid = ${PAID_FUNNEL_FLAG},
             revision = revision + 1, billing_event_at = ?, updated_at = ?
           WHERE id = ? AND stripe_subscription_id = ? AND plan != 'internal' AND ${BILLING_REVISION} = ?`,
          )
          .bind(
            plan,
            access.ended ? 1 : 0,
            event.created,
            now(),
            accountId,
            subscriptionId,
            row.revision,
          ),
        quotaPaid(db, accountId, subscriptionId, plan, Date.now()),
      ]);
      if (result.meta.changes === 1) {
        reportKeptLimits(before.results[0], plan);
        return { wrote: true, changed: access.ended || plan !== row.plan };
      }
      if ((await revisionOf()) === row.revision) return { wrote: false, changed: false };
    }
    throw busy();
  };
  let applied = false;

  if (change.kind === "link" && session) {
    if (!session.completed_at) {
      const { customerId, sessionId } = change;
      if (session.expires_at === CLEANUP_SESSION) throw busy();
      if (session.expires_at === HELD_SESSION && !checkoutInvoicePaid) {
        const checkout = await fetchCheckoutSession(config, sessionId);
        checkoutInvoicePaid =
          checkout.customerId === customerId &&
          checkout.subscriptionId === subscriptionId &&
          checkout.invoiceId !== null &&
          (await checkoutInvoiceStatus(config, checkout.invoiceId)) === "paid";
        if (!checkoutInvoicePaid) {
          console.error({ code: "billing_unlinked_paid_subscription", subscriptionId, sessionId });
          await claim().run();
          return json({ received: true, applied: false, reason: "needs_reconciliation" });
        }
      }
      const completeUnheldSession = () =>
        db
          .prepare(
            "UPDATE checkout_sessions SET completed_at = ? WHERE id = ? AND completed_at IS NULL AND (expires_at IS NULL OR expires_at >= 0)",
          )
          .bind(now(), sessionId);
      let settled = false;
      for (let attempt = 0; attempt < ATTEMPTS && !settled; attempt++) {
        const revision = await revisionOf();
        if (revision === null) {
          await completeUnheldSession().run();
          settled = true;
          break;
        }
        const { subscription, access } = await accessNow();
        if (access?.ended || subscription.customer !== customerId) {
          if (access?.ended) await applyCurrent();
          return json({ received: true, applied: false, reason: "subscription_not_active" });
        }
        const grant = access ? await entitled(session.plan, subscription, access) : null;
        const [before, linked] = await db.batch<LimitsBefore>([
          limitsBefore(),
          db
            .prepare(
              `UPDATE accounts SET plan = COALESCE(?1, plan), stripe_customer_id = ?, stripe_subscription_id = ?,
                 ${billedLimitsSql("0")},
                 funnel_paid = ${PAID_FUNNEL_FLAG},
                 revision = revision + 1, billing_event_at = ?, updated_at = ?
               WHERE id = ? AND plan != 'internal' AND ${BILLING_REVISION} = ? AND (stripe_customer_id IS NULL OR stripe_customer_id = ?)
                 AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?)
                 AND EXISTS (SELECT 1 FROM checkout_sessions WHERE id = ? AND account_id = ? AND completed_at IS NULL
                   AND (expires_at IS NULL OR expires_at > 0 OR (expires_at = ${HELD_SESSION} AND ?)))`,
            )
            .bind(
              grant,
              customerId,
              subscriptionId,
              event.created,
              now(),
              accountId,
              revision,
              customerId,
              subscriptionId,
              sessionId,
              accountId,
              checkoutInvoicePaid ? 1 : 0,
            ),
          db
            .prepare(
              "UPDATE checkout_sessions SET completed_at = ? WHERE id = ? AND completed_at IS NULL AND changes() = 1",
            )
            .bind(now(), sessionId),
          quotaLinkCheckout(db, accountId, sessionId, subscriptionId, grant),
        ]);
        applied = linked.meta.changes === 1;
        if (applied) reportKeptLimits(before.results[0], grant);
        settled = applied;
        if (!applied && (await revisionOf()) === revision) {
          const pending = await db
            .prepare(
              "SELECT expires_at FROM checkout_sessions WHERE id = ? AND completed_at IS NULL",
            )
            .bind(sessionId)
            .first<{ expires_at: number | null }>();
          if (
            pending?.expires_at === CLEANUP_SESSION ||
            (pending?.expires_at === HELD_SESSION && !checkoutInvoicePaid)
          )
            throw busy();
          if (pending)
            console.error({
              code: "billing_unlinked_paid_subscription",
              subscriptionId,
              sessionId,
            });
          await completeUnheldSession().run();
          settled = true;
        }
      }
      if (!settled) throw busy();
    }
    const latest = await applyCurrent();
    applied = (latest !== "no_access_change" && latest.changed) || applied;
    await claim().run();
    if (session.completed_at && !applied)
      return json({ received: true, applied: false, reason: "already_linked" });
  } else {
    const result = await applyCurrent();
    if (result === "no_access_change")
      return json({ received: true, applied: false, reason: "no_access_change" });
    await claim().run();
    applied = result.wrote;
  }
  if (applied) {
    const account = await db
      .prepare("SELECT * FROM accounts WHERE id = ?")
      .bind(accountId)
      .first<AccountRow>();
    if (account) await syncLimiter(c.env, account);
  }
  return json({ received: true, applied });
}

const HELD_SESSION = -1;
const CLEANUP_SESSION = -2;

const checkoutOnHold = () =>
  new HttpError(
    409,
    "checkout_on_hold",
    "An earlier payment for this account needs to be checked before a new checkout can open.",
  );

const provenWebhooks = new Set<string>();
const pendingProofs = new Map<string, Promise<void>>();
/** Longer than one Stripe read may take. */
const PENDING_PROOF_WAIT_MS = 6_000;

const deployIdOf = (env: WorkerEnv) => env.DEPLOY_ID ?? env.BUILD_COMMIT;

async function recordWebhookProof(
  { env, ctx }: BaseContext,
  config: BillingConfig,
  event: StripeEvent,
): Promise<void> {
  const object = event.data.object;
  const metadata = object.metadata as { purpose?: unknown } | null | undefined;
  if (
    event.type !== "checkout.session.expired" ||
    metadata?.purpose !== PROOF_SESSION_PURPOSE ||
    typeof object.id !== "string"
  )
    return;
  if (await webhookProven(env, config)) return;
  const id = await webhookProofId(config, deployIdOf(env));
  const key = `${id}:${object.id}`;
  const pending = pendingProofs.get(key);
  // The runtime can end the request that owns a pending proof without settling it, so the wait
  // is bounded and this delivery then reads for itself.
  if (
    pending &&
    (await Promise.race([
      pending.then(() => true),
      scheduler.wait(PENDING_PROOF_WAIT_MS).then(() => false),
    ]))
  )
    return;
  if (provenWebhooks.has(id)) return;
  const proof = proveWebhook(env, config, object.id, id).finally(() => {
    if (pendingProofs.get(key) === proof) pendingProofs.delete(key);
  });
  pendingProofs.set(key, proof);
  // Deliveries waiting on this proof outlive a disconnect of this one.
  ctx.waitUntil(proof.catch(() => undefined));
  await proof;
}

async function proveWebhook(
  env: WorkerEnv,
  config: BillingConfig,
  sessionId: string,
  id: string,
): Promise<void> {
  if (!(await proofSessionExpired(config, sessionId, deployIdOf(env)))) {
    console.error({ code: "webhook_proof_rejected" });
    return;
  }
  await env.DB.prepare(
    "INSERT OR IGNORE INTO billing_events (id, type, received_at) VALUES (?, 'webhook_proof', ?)",
  )
    .bind(id, new Date().toISOString())
    .run();
  provenWebhooks.add(id);
}

async function webhookProven(env: WorkerEnv, config: BillingConfig): Promise<boolean> {
  if (!config.webhookSecret || !config.secretKey) return false;
  const id = await webhookProofId(config, deployIdOf(env));
  if (provenWebhooks.has(id)) return true;
  const seen =
    (await env.DB.prepare("SELECT 1 AS n FROM billing_events WHERE id = ?").bind(id).first("n")) !==
    null;
  if (seen) provenWebhooks.add(id);
  return seen;
}

function isUpgrade(from: string, to: PlanId): boolean {
  return isPlanId(from) && PLANS[to].monthlyQuota > PLANS[from].monthlyQuota;
}

async function retiredPlan(db: D1Database, priceId: string | null): Promise<PlanId | null> {
  if (!priceId) return null;
  const plan = await db
    .prepare(
      "SELECT plan FROM checkout_sessions WHERE price_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(priceId)
    .first<string>("plan");
  return isPlanId(plan) && PLANS[plan].purchasable ? plan : null;
}

function parseGrace(body: Record<string, unknown>): number {
  const value = body.graceSeconds ?? 86_400;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > MAX_ROTATION_GRACE_SECONDS
  ) {
    throw new HttpError(
      400,
      "invalid_request",
      `graceSeconds must be an integer from 0 to ${MAX_ROTATION_GRACE_SECONDS}`,
    );
  }
  return value as number;
}

export const routes: Route[] = [
  ...siteRoutes,
  ...mcpRoutes,
  ...portalRoutes({ syncLimiter, webhookProven, propagateKeyEnd }),
  ...catalogRoutes,
  ...subscriptionRoutes,
  ...availabilityRoutes,
  ...ageRatingRoutes,
  requirementsRoute,
  ...offerRoutes,
  ...priceAlertRoutes,
  ...newsWebhookRoutes,
  redriveNewsWebhookRoute,
  ...mappingRoutes,
  ...globalRoutes,
  gameNewsRoute,
  ...exportRoutes,
  imageRoute,
  { method: "GET", pattern: "/v1/health", auth: "public", handler: health },
  {
    method: "GET",
    pattern: "/v1/openapi.json",
    auth: "public",
    handler: async (c) =>
      json(
        openApiDocument(
          statusEnabled(c.env),
          newsPaidReadEnabled(c.env),
          newsWebhooksEnabled(c.env),
        ),
        200,
        { "Cache-Control": "public, max-age=300" },
      ),
  },
  {
    method: "GET",
    pattern: "/v1/plans",
    auth: "public",
    handler: async () => json({ data: publicPlans() }),
  },
  funnelRoute,
  ...publisherTakedownRoutes,
  scorecardRoute,
  ...newsTakedownRoutes,
  { method: "POST", pattern: "/v1/billing/webhook", auth: "public", handler: handleWebhook },
  {
    method: "POST",
    pattern: "/v1/ingest/:store",
    auth: "public",
    handler: (c) =>
      handleIngest(c.request, c.env, c.params.store, Date.now, undefined, c.requestId),
  },
  { method: "GET", pattern: "/v1/prices/status", auth: "admin", handler: priceHandlers.status },
  {
    method: "GET",
    pattern: SALE_CALENDAR_PATH,
    auth: "key",
    replicaRead: true,
    entitlement: "historical_lows",
    entitlementDenial: SALE_CALENDAR_DENIAL,
    handler: saleCalendar,
  },
  {
    method: "GET",
    pattern: "/v1/prices/:store",
    auth: "key",
    replicaRead: true,
    handler: priceHandlers.list,
  },
  {
    method: "GET",
    pattern: "/v1/prices/:store/:productId",
    auth: "key",
    replicaRead: true,
    handler: priceHandlers.product,
  },
  {
    method: "GET",
    pattern: "/v1/prices/:store/:productId/history",
    auth: "key",
    replicaRead: true,
    handler: priceHandlers.history,
  },
  {
    method: "GET",
    pattern: "/v1/prices/:store/:productId/lows",
    auth: "key",
    replicaRead: true,
    entitlement: "historical_lows",
    entitlementDenial: HISTORICAL_LOWS_DENIAL,
    handler: productHistoricalLows,
  },
  {
    method: "GET",
    pattern: "/v1/games/:id/prices/lows",
    auth: "key",
    replicaRead: true,
    entitlement: "historical_lows",
    entitlementDenial: HISTORICAL_LOWS_DENIAL,
    handler: gameHistoricalLows,
  },

  managementRoute("GET", "/v1/account", async (c) =>
    json({
      account: accountView(await requireAccount(c.env.DB, c.principal.accountId)),
      keyId: c.principal.keyId,
    }),
  ),
  managementRoute("GET", "/v1/usage", getUsage),
  managementRoute("GET", "/v1/keys", async (c) =>
    json({
      data: (await listKeys(c.env.DB, c.principal.accountId)).map((row) =>
        keyView(row, c.env.KEY_ENV),
      ),
    }),
  ),
  managementRoute("POST", "/v1/keys", async (c) => {
    const name = optionalString(await readJsonObject(c.request), "name", 100) ?? null;
    const { key, createdAt } = await createKey(
      c.env.DB,
      c.env.KEY_ENV,
      c.principal.accountId,
      name,
      customer(c),
    );
    return json({ key: issuedKeyView(key, name, createdAt) }, 201);
  }),
  managementRoute("POST", "/v1/keys/:keyId/rotate", async (c) => {
    const keyId = keyIdParam(c);
    const graceSeconds = parseGrace(await readJsonObject(c.request));
    const { key, createdAt, oldExpiresAt, name } = await rotateKey(
      c.env.DB,
      c.env.KEY_ENV,
      c.principal.accountId,
      keyId,
      graceSeconds,
      customer(c),
    );
    await propagateKeyEnd(c, c.principal.accountId, keyId, Date.parse(oldExpiresAt), "key_expired");
    return json(
      {
        key: issuedKeyView(key, name, createdAt),
        previousKey: { id: keyId, expiresAt: oldExpiresAt },
      },
      201,
    );
  }),
  managementRoute("DELETE", "/v1/keys/:keyId", async (c) =>
    json({
      key: keyView(
        await revokeAndPropagate(c, c.principal.accountId, keyIdParam(c), customer(c)),
        c.env.KEY_ENV,
      ),
    }),
  ),
  {
    method: "POST",
    pattern: "/v1/billing/checkout",
    auth: "key",
    quota: false,
    handler: async (c) => {
      await managementGate(c);
      const body = await readJsonObject(c.request);
      const config = billingConfig(c.env);
      if (!checkoutEnabled(config))
        throw new HttpError(
          503,
          "billing_unavailable",
          "Billing is not available in this environment",
        );
      const account = await requireAccount(c.env.DB, c.principal.accountId);
      if (account.plan === "internal")
        throw new HttpError(409, "internal_account", "Internal accounts are not billed");
      if (account.stripe_subscription_id)
        throw new HttpError(409, "subscription_exists", "This account already has a subscription");
      const plan = body.plan;
      if (!isPlanId(plan) || !PLANS[plan].purchasable)
        throw new HttpError(400, "invalid_plan", "plan must be one of: starter, pro, business");
      const successUrl = httpsUrl(body.successUrl, "successUrl");
      const cancelUrl = httpsUrl(body.cancelUrl, "cancelUrl");
      const replaceSessionId = optionalString(body, "replaceSessionId", 255);
      const price = config.prices[plan];
      if (!price)
        throw new HttpError(503, "billing_unavailable", `The ${plan} plan has no price yet`);
      if (!(await webhookProven(c.env, config))) {
        throw new HttpError(
          503,
          "billing_unavailable",
          "Billing is starting up. Try again in a few minutes.",
          { "Retry-After": "60" },
        );
      }
      const db = c.env.DB;
      const unresolved = await db
        .prepare(
          `SELECT id, plan, price_id, url, success_url, cancel_url, expires_at FROM checkout_sessions WHERE ${UNRESOLVED_CHECKOUT} ORDER BY created_at DESC LIMIT 5`,
        )
        .bind(account.id)
        .all<{
          id: string;
          plan: PlanId;
          price_id: string;
          url: string | null;
          success_url: string | null;
          cancel_url: string | null;
          expires_at: number | null;
        }>();
      for (const pending of unresolved.results) {
        if (pending.expires_at !== null && pending.expires_at < 0) throw checkoutOnHold();
        const state = await fetchCheckoutSession(config, pending.id);
        const ended =
          state.status === "complete" &&
          state.subscriptionId !== null &&
          TERMINAL_STATUSES.has((await fetchSubscription(config, state.subscriptionId)).status);
        const differentPlan = pending.plan !== plan;
        const replacing =
          state.status === "open" && differentPlan && replaceSessionId === pending.id;
        if (replacing && (await expireCheckoutSession(config, pending.id)) === "complete")
          throw checkoutProcessing();
        if (replacing || state.status === "expired" || ended) {
          const expired = await db
            .prepare(
              "UPDATE checkout_sessions SET expires_at = 0 WHERE id = ? AND completed_at IS NULL AND expires_at IS ?",
            )
            .bind(pending.id, pending.expires_at)
            .run();
          if (expired.meta.changes !== 1) {
            const current = await db
              .prepare(
                "SELECT expires_at FROM checkout_sessions WHERE id = ? AND completed_at IS NULL",
              )
              .bind(pending.id)
              .first<number>("expires_at");
            if (current === 0 && (replacing || state.status === "expired")) continue;
            if (current !== null && current < 0) throw checkoutOnHold();
            throw checkoutChanged();
          }
          continue;
        }
        if (state.status === "complete") throw checkoutProcessing();
        const url = state.url ?? pending.url;
        const same =
          pending.plan === plan &&
          pending.price_id === price &&
          pending.success_url === successUrl &&
          pending.cancel_url === cancelUrl;
        if (differentPlan) {
          return json(
            {
              error: {
                code: "checkout_pending",
                message: `A ${PLANS[pending.plan].name} checkout is already open for this account.`,
                referenceId: c.requestId,
                help: c.url.origin + apiErrorDoc("checkout_pending"),
              },
              openCheckout: { sessionId: pending.id, plan: pending.plan },
            },
            409,
          );
        }
        if (!same || !url) {
          throw new HttpError(
            409,
            "checkout_pending",
            `A ${PLANS[pending.plan].name} checkout is already open for this account. Finish it, or wait for it to expire (within 35 minutes).`,
          );
        }
        return json({ checkoutUrl: url, sessionId: pending.id, plan: pending.plan, reused: true });
      }
      const attempt = await reserveCheckout(
        db,
        account.id,
        JSON.stringify([
          plan,
          price,
          successUrl,
          cancelUrl,
          account.stripe_customer_id,
          account.email,
        ]),
      );
      const session = await createCheckoutSession(config, {
        accountId: account.id,
        stripeCustomerId: account.stripe_customer_id,
        email: account.email,
        plan,
        successUrl,
        cancelUrl,
        expiresAt: attempt.expires_at,
        attemptId: attempt.id,
      });
      const now = new Date().toISOString();
      const [insert] = await db.batch([
        db
          .prepare(
            `INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at, url, expires_at, success_url, cancel_url)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM checkout_sessions WHERE ${UNRESOLVED_CHECKOUT})
               AND EXISTS (SELECT 1 FROM accounts WHERE ${CAN_START_CHECKOUT})
               AND EXISTS (SELECT 1 FROM checkout_attempts WHERE account_id = ? AND id = ?)`,
          )
          .bind(
            session.sessionId,
            account.id,
            session.plan,
            session.priceId,
            now,
            session.url,
            session.expiresAt,
            successUrl,
            cancelUrl,
            account.id,
            account.id,
            account.id,
            attempt.id,
          ),
        db
          .prepare(
            "UPDATE accounts SET stripe_customer_id = ?, updated_at = ? WHERE id = ? AND stripe_customer_id IS NULL AND changes() = 1",
          )
          .bind(session.customerId, now, account.id),
        db
          .prepare(`DELETE FROM checkout_attempts WHERE account_id = ? AND id = ?
          AND EXISTS (SELECT 1 FROM checkout_sessions WHERE account_id = ? AND id = ?)`)
          .bind(account.id, attempt.id, account.id, session.sessionId),
      ]);
      if (insert.meta.changes !== 1) {
        const recorded = await db
          .prepare("SELECT 1 AS n FROM checkout_sessions WHERE id = ? AND account_id = ?")
          .bind(session.sessionId, account.id)
          .first("n");
        if (recorded === null) await expireCheckoutSession(config, session.sessionId);
        throw checkoutChanged();
      }
      if (account.plan === "free" || account.plan === "starter") {
        await quotaCheckout(
          db,
          account.id,
          account.plan,
          session.plan,
          session.sessionId,
          Date.parse(now),
        )
          .run()
          .catch(() => {
            console.error({ code: "quota_checkout_count_failed" });
          });
      }
      return json(
        { checkoutUrl: session.url, sessionId: session.sessionId, plan: session.plan },
        201,
      );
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
      const patch = parseAccountPatch({
        requestsPerMinute: body.requestsPerMinute,
        monthlyQuota: body.monthlyQuota,
      });
      const { account, key } = await createAccount(c.env.DB, c.env.KEY_ENV, {
        name,
        email,
        plan,
        rpmOverride: patch.rpmOverride ?? null,
        quotaOverride: patch.quotaOverride ?? null,
      });
      await syncLimiter(c.env, account);
      return json(
        { account: accountView(account), key: issuedKeyView(key, "default", account.created_at) },
        201,
      );
    },
  },
  {
    method: "GET",
    pattern: "/v1/admin/accounts/:accountId",
    auth: "admin",
    handler: async (c) => {
      const account = await requireAccount(c.env.DB, accountIdParam(c));
      return json({
        account: accountView(account),
        keys: (await listKeys(c.env.DB, account.id)).map((row) => keyView(row, c.env.KEY_ENV)),
      });
    },
  },
  {
    method: "PATCH",
    pattern: "/v1/admin/accounts/:accountId",
    auth: "admin",
    handler: async (c) => {
      const accountId = accountIdParam(c);
      await requireAccount(c.env.DB, accountId);
      const account = await updateAccount(
        c.env.DB,
        accountId,
        parseAccountPatch(await readJsonObject(c.request)),
      );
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
    handler: async (c) =>
      json({
        key: keyView(
          await revokeAndPropagate(c, accountIdParam(c), keyIdParam(c), "admin"),
          c.env.KEY_ENV,
        ),
      }),
  },
];
