import { billingConfig, billingPortalEnabled, createBillingPortalSession } from "./billing";
import type { WorkerEnv } from "./env";
import { HttpError } from "./http";
import { isAccountId, sha256Hex } from "./keys";
import { isSignupToken, LINKS_PER_EMAIL_PER_HOUR, randomToken, sendVerificationEmail, TOKEN_TTL_MS } from "./signup";

type Subscriber = { id: string; email: string; stripe_customer_id: string; stripe_subscription_id: string };

// Require an unambiguous exact email address, including when another account has a
// case variant. A trial signup link, an API key, or a suspended account cannot open billing.
const SUBSCRIBER = `status = 'active' AND plan != 'internal'
  AND stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL
  AND (SELECT count(*) FROM accounts AS same WHERE lower(same.email) = lower(a.email)) = 1`;

export function billingManagementAvailable(env: WorkerEnv): boolean {
  return Boolean(env.SIGNUP_EMAIL && env.EMAIL_FROM && billingPortalEnabled(billingConfig(env)));
}

// Domain separation lets billing links share the sign-in link store, expiry and send cap
// without making either link usable for the other's purpose. The account ID in the fragment
// only locates the row. Authority comes from the random secret scoped to the current binding.
function billingTokenHash(account: Subscriber, token: string): Promise<string> {
  return sha256Hex(JSON.stringify(["billing-portal", account.id, account.email, account.stripe_customer_id, account.stripe_subscription_id, token]));
}

/** Sent after the generic response, so neither the reply nor its timing reveals eligibility. */
export async function issueBillingLink(env: WorkerEnv, email: string, browser: string, origin: string, now: number): Promise<void> {
  try {
    const account = await env.DB.prepare(`SELECT id, email, stripe_customer_id, stripe_subscription_id FROM accounts AS a
      WHERE email = ? AND ${SUBSCRIBER}`).bind(email).first<Subscriber>();
    if (!account) return;
    const token = randomToken();
    const tokenHash = await billingTokenHash(account, token);
    const created = await env.DB.prepare(
      `INSERT INTO signup_tokens (token_hash, email, delivery, created_at, expires_at, browser_hash, new_account)
       SELECT ?, ?, 'email', ?, ?, ?, 0
       WHERE EXISTS (SELECT 1 FROM accounts AS a WHERE id = ? AND email = ?
         AND stripe_customer_id = ? AND stripe_subscription_id = ? AND ${SUBSCRIBER})
         AND (SELECT count(*) FROM signup_tokens WHERE lower(email) = lower(?) AND created_at > ?) < ?`,
    ).bind(tokenHash, email, now, now + TOKEN_TTL_MS, await sha256Hex(browser), account.id, email,
      account.stripe_customer_id, account.stripe_subscription_id, email, now - 3_600_000, LINKS_PER_EMAIL_PER_HOUR).run();
    if (created.meta.changes !== 1) return;
    await sendVerificationEmail(env, {
      email,
      tokenHash,
      subject: "Your Game Data API billing link",
      instruction: `Open this link in the browser that requested it within 30 minutes to manage billing:\n\n${origin}/dashboard/billing/verify#token=${account.id}.${token}`,
    });
  } catch (error) {
    if (!(error instanceof HttpError && error.code === "email_unavailable")) {
      console.error({ code: "billing_link_failed", name: (error as Error)?.name });
    }
  }
}

const invalidLink = () => new HttpError(400, "billing_link_invalid", "This billing link is invalid, expired or already used. Request a new link in this browser.");

export async function redeemBillingLink(
  env: WorkerEnv, credential: string, browser: string | null, origin: string, now: number,
): Promise<string> {
  const [accountId, token, extra] = credential.split(".");
  if (!isAccountId(accountId) || !isSignupToken(token) || extra !== undefined || !browser) throw invalidLink();
  const lookup = () => env.DB.prepare(`SELECT id, email, stripe_customer_id, stripe_subscription_id FROM accounts AS a
    WHERE id = ? AND ${SUBSCRIBER}`).bind(accountId).first<Subscriber>();
  const account = await lookup();
  if (!account) throw invalidLink();
  const tokenHash = await billingTokenHash(account, token);
  const spent = await env.DB.prepare(
    `UPDATE signup_tokens SET used_at = ?
     WHERE token_hash = ? AND browser_hash = ? AND used_at IS NULL AND expires_at > ?
       AND EXISTS (SELECT 1 FROM accounts AS a WHERE id = ? AND email = ?
         AND stripe_customer_id = ? AND stripe_subscription_id = ? AND ${SUBSCRIBER})`,
  ).bind(now, tokenHash, await sha256Hex(browser), now, accountId, account.email,
    account.stripe_customer_id, account.stripe_subscription_id).run();
  if (spent.meta.changes !== 1) throw invalidLink();

  const url = await createBillingPortalSession(billingConfig(env), account.stripe_customer_id, account.stripe_subscription_id, new URL("/dashboard", origin).href);
  const current = await lookup();
  if (!current || await billingTokenHash(current, token) !== tokenHash) throw invalidLink();
  return url;
}
