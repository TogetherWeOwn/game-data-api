import type { Principal } from "./auth";
import { monthPeriod } from "./limiter";
import { PLANS, type PlanId } from "./plans";
import type { BaseContext } from "./routes";
import { sendAccountEmail, signupDelivery } from "./signup";

const NEXT = { free: "starter", starter: "pro" } as const;

export interface QuotaUpgrade {
  threshold: 80 | 100;
  nextPlan: "starter" | "pro";
  url: string;
}

export function quotaUpgrade(
  principal: Principal, revision: number | undefined, limit: number, remaining: number, origin: string,
): QuotaUpgrade | undefined {
  if (principal.revision !== revision || (principal.plan !== "free" && principal.plan !== "starter")) return;
  if (remaining > Math.floor(limit / 5)) return;
  const nextPlan = NEXT[principal.plan];
  return { threshold: remaining === 0 ? 100 : 80, nextPlan, url: `${origin}/pricing?upgrade=${nextPlan}#plan-${nextPlan}` };
}

const MAX_TRACKED = 10_000;
const tracked = new WeakMap<D1Database, Map<string, true>>();

export function trackQuotaUpgrade(c: BaseContext, principal: Principal, period: string, upgrade: QuotaUpgrade): void {
  const { DB } = c.env;
  let cache = tracked.get(DB);
  if (!cache) tracked.set(DB, cache = new Map());
  const id = `${principal.accountId}:${period}:${principal.plan}:${principal.revision}:${upgrade.threshold}`;
  if (cache.has(id)) return;
  if (cache.size >= MAX_TRACKED) cache.delete(cache.keys().next().value!);
  cache.set(id, true);
  const local = cache;
  c.ctx.waitUntil(recordNudge(c, principal, period, upgrade).catch(() => {
    local.delete(id);
    console.error({ code: "quota_nudge_record_failed" });
  }));
}

async function recordNudge(c: BaseContext, principal: Principal, period: string, upgrade: QuotaUpgrade): Promise<void> {
  const { DB } = c.env;
  const { accountId, plan, revision } = principal;
  const show = DB.prepare(
    `INSERT OR IGNORE INTO quota_upgrade_funnel (account_id, period, plan, threshold)
     SELECT id, ?, plan, ? FROM accounts WHERE id = ? AND plan = ? AND revision = ? AND status = 'active'`,
  ).bind(period, upgrade.threshold, accountId, plan, revision);
  if (signupDelivery(c.env) !== "email") { await show.run(); return; }

  // Claim before sending. An ambiguous provider failure must not produce a second email.
  // Live historical signup cohorts were created only after an emailed link was redeemed.
  const claim = DB.prepare(
    `UPDATE OR IGNORE quota_upgrade_funnel SET email_attempted = 1
     WHERE account_id = ? AND period = ? AND plan = ? AND threshold = ? AND email_attempted = 0
       AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND plan = ? AND revision = ? AND status = 'active'
         AND email IS NOT NULL AND (quota_verified_email = email OR
           (? AND quota_verified_email IS NULL AND funnel_day IS NOT NULL)))
     RETURNING (SELECT email FROM accounts WHERE id = ?) AS email`,
  ).bind(accountId, period, plan, upgrade.threshold, accountId, plan, revision, c.env.KEY_ENV === "live", accountId);
  const [, result] = await DB.batch<{ email: string }>([show, claim]);
  const email = result.results[0]?.email;
  if (!email) return;
  const name = PLANS[upgrade.nextPlan].name;
  const usage = upgrade.threshold === 100 ? "used all" : "used at least 80%";
  try {
    await sendAccountEmail(c.env, email, `Game Data API monthly quota at ${upgrade.threshold}%`,
      `Your account has ${usage} of its monthly request quota. See ${name} for a higher quota:\n\n${upgrade.url}`);
  } catch {
    console.error({ code: "quota_nudge_email_failed" });
  }
}

/** Attribute each flow to the highest threshold shown when the upgrade was started. */
export function quotaCheckout(
  db: D1Database, accountId: string, from: PlanId, to: PlanId, reference: string, now: number,
): D1PreparedStatement {
  return db.prepare(
    `UPDATE quota_upgrade_funnel SET checkout_ref = ?1, checkout_plan = ?2, checkout_at = ?6, checkout_subscription_id = NULL
     WHERE account_id = ?3 AND period = ?4 AND plan = ?5 AND paid = 0
       AND threshold = (SELECT max(threshold) FROM quota_upgrade_funnel
         WHERE account_id = ?3 AND period = ?4 AND plan = ?5)
       AND (?5 = 'free' OR (?5 = 'starter' AND ?2 IN ('pro', 'business')))`,
  ).bind(reference, to, accountId, monthPeriod(now), from, now);
}

/** Run after a guarded Checkout link so a later settlement can still find the nudge. */
export function quotaLinkCheckout(
  db: D1Database, accountId: string, sessionId: string, subscriptionId: string, grant: PlanId | null,
): D1PreparedStatement {
  return db.prepare(
    `UPDATE quota_upgrade_funnel SET checkout_subscription_id = ?1, paid = CASE WHEN checkout_plan = ?2 THEN 1 ELSE paid END
     WHERE account_id = ?3 AND checkout_ref = ?4 AND paid = 0 AND changes() = 1`,
  ).bind(subscriptionId, grant, accountId, sessionId);
}

// A portal session references an existing subscription. Attribute a later payment only to a
// recent start, and credit the most recent start when the customer opened the flow twice.
const PORTAL_ATTRIBUTION_MS = 24 * 60 * 60_000;

/** Run immediately after the guarded subscription write in the same D1 batch. */
export function quotaPaid(
  db: D1Database, accountId: string, subscriptionId: string, to: PlanId, now: number,
): D1PreparedStatement {
  return db.prepare(
    `UPDATE quota_upgrade_funnel SET paid = 1 WHERE changes() = 1 AND rowid = (
       SELECT rowid FROM quota_upgrade_funnel WHERE account_id = ? AND checkout_plan = ?
         AND (checkout_subscription_id = ? OR (checkout_ref = ? AND checkout_at >= ?))
       ORDER BY checkout_at DESC, period DESC, threshold DESC LIMIT 1
     ) AND paid = 0`,
  ).bind(accountId, to, subscriptionId, subscriptionId, now - PORTAL_ATTRIBUTION_MS);
}
