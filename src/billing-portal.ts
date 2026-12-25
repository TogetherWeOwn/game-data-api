import {
  billingConfig,
  billingPortalEnabled,
  billingUpgradeEnabled,
  createBillingPortalSession,
  createBillingUpgradeSession,
} from "./billing";
import type { WorkerEnv } from "./env";
import { HttpError } from "./http";
import { isAccountId, sha256Hex } from "./keys";
import { quotaCheckout } from "./quota-upgrade";
import {
  isSignupToken,
  LINKS_PER_EMAIL_PER_HOUR,
  randomToken,
  sendVerificationEmail,
  TOKEN_TTL_MS,
} from "./signup";

type Subscriber = {
  plan: string;
  id: string;
  email: string;
  stripe_customer_id: string;
  stripe_subscription_id: string;
};

const SUBSCRIBER = `status = 'active' AND plan != 'internal'
  AND stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL
  AND (SELECT count(*) FROM accounts AS same WHERE lower(same.email) = lower(a.email)) = 1`;

export function billingManagementAvailable(env: WorkerEnv): boolean {
  return Boolean(env.SIGNUP_EMAIL && env.EMAIL_FROM && billingPortalEnabled(billingConfig(env)));
}

export function billingUpgradeAvailable(env: WorkerEnv): boolean {
  return Boolean(env.SIGNUP_EMAIL && env.EMAIL_FROM && billingUpgradeEnabled(billingConfig(env)));
}

function billingTokenHash(account: Subscriber, token: string, upgrade: boolean): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      upgrade ? "billing-upgrade-pro" : "billing-portal",
      account.id,
      account.email,
      account.stripe_customer_id,
      account.stripe_subscription_id,
      token,
    ]),
  );
}

export async function issueBillingLink(
  env: WorkerEnv,
  email: string,
  browser: string,
  origin: string,
  now: number,
  upgrade = false,
): Promise<void> {
  try {
    const account =
      await env.DB.prepare(`SELECT id, email, plan, stripe_customer_id, stripe_subscription_id FROM accounts AS a
      WHERE email = ? AND ${SUBSCRIBER}`)
        .bind(email)
        .first<Subscriber>();
    if (!account || (upgrade && account.plan !== "starter")) return;
    const token = randomToken();
    const tokenHash = await billingTokenHash(account, token, upgrade);
    const created = await env.DB.prepare(
      `INSERT INTO signup_tokens (token_hash, email, delivery, created_at, expires_at, browser_hash, new_account)
       SELECT ?, ?, 'email', ?, ?, ?, 0
       WHERE EXISTS (SELECT 1 FROM accounts AS a WHERE id = ? AND email = ?
         AND stripe_customer_id = ? AND stripe_subscription_id = ? AND ${SUBSCRIBER})
         AND (SELECT count(*) FROM signup_tokens WHERE lower(email) = lower(?) AND created_at > ?) < ?`,
    )
      .bind(
        tokenHash,
        email,
        now,
        now + TOKEN_TTL_MS,
        await sha256Hex(browser),
        account.id,
        email,
        account.stripe_customer_id,
        account.stripe_subscription_id,
        email,
        now - 3_600_000,
        LINKS_PER_EMAIL_PER_HOUR,
      )
      .run();
    if (created.meta.changes !== 1) return;
    const credential = `${account.id}.${token}${upgrade ? ".pro" : ""}`;
    await sendVerificationEmail(env, {
      email,
      tokenHash,
      subject: upgrade ? "Upgrade Game Data API to Pro" : "Your Game Data API billing link",
      instruction: `Open this link in the browser that requested it within 30 minutes to ${upgrade ? "review the Pro upgrade" : "manage billing"}:\n\n${origin}/dashboard/billing/verify#token=${credential}`,
    });
  } catch (error) {
    if (!(error instanceof HttpError && error.code === "email_unavailable")) {
      console.error({ code: "billing_link_failed", name: (error as Error)?.name });
    }
  }
}

const invalidLink = () =>
  new HttpError(
    400,
    "billing_link_invalid",
    "This billing link is invalid, expired or already used. Request a new link in this browser.",
  );

export async function redeemBillingLink(
  env: WorkerEnv,
  credential: string,
  browser: string | null,
  origin: string,
  now: number,
): Promise<{ url: string; upgrade: boolean }> {
  const [accountId, token, purpose, extra] = credential.split(".");
  if (
    !isAccountId(accountId) ||
    !isSignupToken(token) ||
    (purpose !== undefined && purpose !== "pro") ||
    extra !== undefined ||
    !browser
  )
    throw invalidLink();
  const upgrade = purpose === "pro";
  if (upgrade ? !billingUpgradeAvailable(env) : !billingManagementAvailable(env))
    throw invalidLink();
  const lookup = () =>
    env.DB.prepare(`SELECT id, email, plan, stripe_customer_id, stripe_subscription_id FROM accounts AS a
    WHERE id = ? AND ${SUBSCRIBER}`)
      .bind(accountId)
      .first<Subscriber>();
  const account = await lookup();
  if (!account || (upgrade && account.plan !== "starter")) throw invalidLink();
  const tokenHash = await billingTokenHash(account, token, upgrade);
  const spent = await env.DB.prepare(
    `UPDATE signup_tokens SET used_at = ?
     WHERE token_hash = ? AND browser_hash = ? AND used_at IS NULL AND expires_at > ?
       AND EXISTS (SELECT 1 FROM accounts AS a WHERE id = ? AND email = ?
         AND stripe_customer_id = ? AND stripe_subscription_id = ? AND ${SUBSCRIBER})`,
  )
    .bind(
      now,
      tokenHash,
      await sha256Hex(browser),
      now,
      accountId,
      account.email,
      account.stripe_customer_id,
      account.stripe_subscription_id,
    )
    .run();
  if (spent.meta.changes !== 1) throw invalidLink();

  const open = upgrade ? createBillingUpgradeSession : createBillingPortalSession;
  const url = await open(
    billingConfig(env),
    account.stripe_customer_id,
    account.stripe_subscription_id,
    new URL("/dashboard", origin).href,
  ).catch(async (error: unknown) => {
    if (!(error instanceof HttpError) || error.status < 500) throw error;
    // Nobody received a Stripe address, so the same link may try again until it expires.
    await env.DB.prepare(
      "UPDATE signup_tokens SET used_at = NULL WHERE token_hash = ? AND used_at = ?",
    )
      .bind(tokenHash, now)
      .run();
    throw new HttpError(
      error.status,
      error.code,
      "We could not open your billing page at Stripe. Open the link in your email again in a few minutes.",
    );
  });
  const current = await lookup();
  if (
    !current ||
    (upgrade && current.plan !== "starter") ||
    (await billingTokenHash(current, token, upgrade)) !== tokenHash
  )
    throw invalidLink();
  if (upgrade) {
    await quotaCheckout(env.DB, account.id, "starter", "pro", account.stripe_subscription_id, now)
      .run()
      .catch(() => {
        console.error({ code: "quota_checkout_count_failed" });
      });
  }
  return { url, upgrade };
}
