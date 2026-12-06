import { CAPPED_KEYS, getAccount, KEY_COUNTS_TOWARD_CAP, MAX_ACTIVE_KEYS, type AccountRow, type KeySummaryRow } from "./accounts";
import type { WorkerEnv } from "./env";
import { HttpError, readBoundedText } from "./http";
import { issueKey, newAccountId, sha256Hex, timingSafeEqualText, type IssuedKey } from "./keys";
import { listingSource, OPENING_END, OPENING_START, WINTER_SALE_SIGNUP_SOURCE, type SignupSource } from "./signup-source";
import { CONTACT_EMAIL } from "./site/html";

/**
 * Self-serve signup and email sign-in (GDA-PORTAL). A visitor asks for a link; opening
 * it and confirming (a POST, so mail scanners that prefetch links cannot use it) creates a
 * free account with its first key, or issues a new key on the one account registered with
 * exactly that address. Accounts exist only after the email is proven. The link carries
 * its token in the URL fragment, so it never reaches a server log.
 */

export const TOKEN_TTL_MS = 30 * 60_000;
/** Links per email address per hour. */
export const LINKS_PER_EMAIL_PER_HOUR = 3;
/**
 * Links per deployment per day for addresses with no account when the link was issued: caps
 * email spend and bulk abuse. Sign-in links neither count nor are refused by it, so filling
 * it cannot lock customers out.
 */
export const LINKS_PER_DAY = 500;
/**
 * New-account links per client network per day, so one source cannot spend the shared cap: per
 * IPv4 address or IPv6 /64, and per IPv4 /24 or IPv6 /48 (a delegated prefix holds many /64s).
 * Sign-in links are exempt, so a busy shared network (NAT, a carrier) can't lock customers out.
 */
export const LINKS_PER_NETWORK_PER_DAY = 20;
export const LINKS_PER_WIDE_NETWORK_PER_DAY = 100;

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** The eight 16-bit groups of an IPv6 address (zone dropped, dotted IPv4 tail folded), or null. */
function ipv6Groups(text: string): number[] | null {
  const [bare, zone] = text.toLowerCase().split(/%(.*)/s);
  if (zone !== undefined && !/^[0-9a-z._-]+$/.test(zone)) return null;
  let address = bare;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (dotted) {
    if (!IPV4.test(dotted[2])) return null;
    const [a, b, c, d] = dotted[2].split(".").map(Number);
    address = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const part = (half: string) => (half === "" ? [] : half.split(":"));
  const left = part(halves[0]);
  const right = halves.length === 2 ? part(halves[1]) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

export interface ClientNetworks {
  /** IPv4 address, or IPv6 /64. */
  host: string;
  /** IPv4 /24, or IPv6 /48. */
  wide: string;
}

/**
 * The client's networks for the per-network caps (IPv4-mapped addresses count as IPv4). A missing
 * or malformed address counts as the one shared `unknown` network.
 */
export function clientNetworksOf(ip: string | null): ClientNetworks {
  const text = (ip ?? "").trim();
  const v4 = (address: string): ClientNetworks => ({ host: address, wide: `${address.split(".").slice(0, 3).join(".")}.0/24` });
  if (IPV4.test(text)) return v4(text);
  const groups = text.includes(":") ? ipv6Groups(text) : null;
  if (groups === null) return { host: "unknown", wide: "unknown" };
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return v4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join("."));
  }
  const hex = groups.map((group) => group.toString(16));
  return { host: `${hex.slice(0, 4).join(":")}::/64`, wide: `${hex.slice(0, 3).join(":")}::/48` };
}

/**
 * Keyed hashes of the client's networks: HMACs under a key derived from the Worker's admin
 * secret, so a database copy cannot be matched against the IPv4 space. Null where no admin
 * secret is configured (local, or a staging deploy without one): nothing about the client is
 * stored and the per-network caps do not apply.
 */
export async function clientNetworkHashes(env: WorkerEnv, ip: string | null): Promise<ClientNetworks | null> {
  if (!env.ADMIN_TOKEN_SHA256) return null;
  const material = new TextEncoder().encode(`gda-signup-network:${env.ADMIN_TOKEN_SHA256}`);
  const key = await crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = async (value: string) =>
    [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const networks = clientNetworksOf(ip);
  return { host: await mac(`host:${networks.host}`), wide: await mac(`wide:${networks.wide}`) };
}
/** Sign-in link rows are deleted after this (the privacy notice says 2 days). */
export const TOKEN_RETENTION_MS = 2 * 24 * 3_600_000;
const MAX_FORM_BYTES = 4 * 1024;
export const CSRF_COOKIE = "__Host-gda_form";
/** Identifies the browser that asked for a link; only that browser can spend it. */
export const BROWSER_COOKIE = "__Host-gda_browser";
const RECOVERY_COOKIE_PREFIX = "__Host-gda_recovery_";

export type Delivery = "email" | "response";

/** How links reach visitors here, or null when signup is closed. `response` never on live keys. */
export function signupDelivery(env: WorkerEnv): Delivery | null {
  if (env.SIGNUP_DELIVERY === "response") return env.KEY_ENV === "test" ? "response" : null;
  if (env.SIGNUP_DELIVERY === "email") return env.SIGNUP_EMAIL && env.EMAIL_FROM ? "email" : null;
  return null;
}

/**
 * The address with its domain lower-cased; the local part keeps its case, since a mail
 * server may treat it as case-sensitive. No spaces, CR/LF or angle brackets, so it is safe
 * as a header.
 */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim();
  if (email.length < 3 || email.length > 254) return null;
  const at = email.lastIndexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1).toLowerCase();
  // No control characters anywhere (a NUL would end the string early in SQLite's length()).
  if (/[\u0000-\u001f\u007f]/.test(email)) return null;
  if (at < 1 || local.length > 64 || !/^[^\s@<>()",;:\\[\]]+$/.test(local)) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) return null;
  return `${local}@${domain}`;
}

export type PaidPlan = "starter" | "pro" | "business";

export function paidPlan(value: unknown): PaidPlan | null {
  return value === "starter" || value === "pro" || value === "business" ? value : null;
}

/** Public form choices that can travel with the link even when redemption fails. */
export function signupQuery(plan: PaidPlan | null, source: SignupSource | null): string {
  const params = new URLSearchParams();
  if (source) params.set("source", source);
  if (plan) params.set("plan", plan);
  return params.size ? `?${params}` : "";
}

export function signupVerificationLink(origin: string, token: string, plan: PaidPlan | null, source: SignupSource | null): string {
  // The fragment keeps the token out of HTTP request URLs.
  return `${origin}/signup/verify${signupQuery(plan, source)}#token=${token}`;
}

/** Reads an urlencoded form body (bounded). */
export async function readForm(request: Request): Promise<URLSearchParams> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    throw new HttpError(415, "unsupported_media_type", "Send the form as application/x-www-form-urlencoded");
  }
  return new URLSearchParams(await readBoundedText(request, MAX_FORM_BYTES));
}

/**
 * Per-IP gate on every signup POST, with separate buckets for asking for a link and redeeming
 * one, so link requests from a busy shared IP cannot stop a customer spending a valid link.
 */
export async function gateSignup(request: Request, env: WorkerEnv, action: "request" | "redeem" | "billing-request" | "billing-redeem"): Promise<void> {
  if (!env.SIGNUP_LIMITER) return;
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const { success } = await env.SIGNUP_LIMITER.limit({ key: `${action}:${ip}` });
  if (!success) throw new HttpError(429, "too_many_signup_attempts", "Too many requests. Wait a minute and try again.", { "Retry-After": "60" });
}

function base64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function isSignupToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** A fresh form nonce and the cookie that binds it to this browser (double submit). */
export function formNonce(): { nonce: string; cookie: string } {
  const nonce = randomToken();
  return { nonce, cookie: `${CSRF_COOKIE}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600` };
}

const cookieValue = (request: Request, name: string) =>
  new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]{43})(?:;|$)`).exec(request.headers.get("Cookie") ?? "")?.[1];

/**
 * This browser's id (reused while its cookie lasts, so earlier links keep working) and the
 * cookie that sets it. It lasts a little longer than a link.
 */
export function browserId(request: Request): { id: string; cookie: string } {
  const id = cookieValue(request, BROWSER_COOKIE) ?? randomToken();
  return { id, cookie: `${BROWSER_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600` };
}

/** The id of the browser posting this request, if it has one. */
export const requestBrowserId = (request: Request) => cookieValue(request, BROWSER_COOKIE) ?? null;

function recoveryCookie(formId: string, token: string, maxAge: number): string {
  return `${RECOVERY_COOKIE_PREFIX}${formId}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

/** Keeps the verified link out of the key picker's HTML. Tie the form to this specific link. */
export async function recoveryForm(token: string): Promise<{ formId: string; cookie: string }> {
  const formId = await sha256Hex(`gda-recovery-form:${token}`);
  return { formId, cookie: recoveryCookie(formId, token, TOKEN_TTL_MS / 1000) };
}

export async function readRecoveryForm(request: Request, formId: string | null): Promise<{ token: string; clearCookie: string } | null> {
  if (!formId || !/^[a-f0-9]{64}$/.test(formId)) return null;
  const token = cookieValue(request, `${RECOVERY_COOKIE_PREFIX}${formId}`);
  if (!token || !timingSafeEqualText(formId, await sha256Hex(`gda-recovery-form:${token}`))) return null;
  return { token, clearCookie: recoveryCookie(formId, "", 0) };
}

/**
 * Refuses cross-site form posts: the Origin must be this site (when sent) and the form's
 * nonce must match this browser's cookie.
 */
export function checkFormOrigin(request: Request, form: URLSearchParams, origin: string): string {
  const sentOrigin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  const cookie = cookieValue(request, CSRF_COOKIE);
  const nonce = form.get("nonce") ?? "";
  if (
    (sentOrigin !== null && sentOrigin !== origin) ||
    (site !== null && site !== "same-origin") ||
    !cookie ||
    !isSignupToken(nonce) ||
    !timingSafeEqualText(cookie, nonce)
  ) {
    throw new HttpError(403, "form_expired", "This form has expired. Reload the page and try again.");
  }
  return nonce;
}

function openingAttempt(source: SignupSource | null, createdAt: number): boolean {
  return source === WINTER_SALE_SIGNUP_SOURCE && createdAt >= OPENING_START && createdAt < OPENING_END;
}

/** Use the same inserted token as the daily write, including for a failed send's reversal. */
function changeOpeningAttempts(db: D1Database, tokenHash: string, delta: 1 | -1) {
  return db.prepare(
    `UPDATE sale_opening_signups SET attempts = attempts + ?1
     WHERE starts_at = ?2 AND ends_at = ?3 AND attempts + ?1 >= 0 AND EXISTS (
       SELECT 1 FROM signup_tokens WHERE token_hash = ?4 AND new_account = 1 AND funnel_source = ?5
         AND created_at >= ?2 AND created_at < ?3
     )`,
  ).bind(delta, OPENING_START, OPENING_END, tokenHash, WINTER_SALE_SIGNUP_SOURCE);
}

/**
 * Records a new single-use link for `email` and returns its token. The per-email and daily
 * caps are checked in the same statement as the insert, so parallel requests cannot pass
 * them together. Old rows are pruned in the same batch.
 */
export async function createSignupToken(
  db: D1Database,
  email: string,
  plan: PaidPlan | null,
  delivery: Delivery,
  browser: string,
  now: number,
  networks: ClientNetworks | null,
  source: SignupSource | null,
): Promise<string> {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const host = networks?.host ?? null;
  const wide = networks?.wide ?? null;
  // Sign-in links (an account has this address) are exempt from the shared and per-network caps,
  // so neither a full day nor a busy shared network locks customers out. Only the per-address
  // cap applies to every link.
  const hasAccount = `EXISTS (SELECT 1 FROM accounts WHERE lower(email) = lower(?))`;
  const since = now - 86_400_000;
  // The refusal reason is read in the same transaction as the insert, so a link withdrawn
  // concurrently (a failed send) cannot change the answer.
  const [, insert, , , perAddress, perHost, perWide] = await db.batch([
    db.prepare("DELETE FROM signup_tokens WHERE created_at < ?").bind(now - TOKEN_RETENTION_MS),
    db
      .prepare(
        `INSERT INTO signup_tokens (token_hash, email, plan, delivery, created_at, expires_at, browser_hash, ip_hash, net_hash, new_account, funnel_day, funnel_source, listing_source)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ${hasAccount} THEN 0 ELSE 1 END, ?, ?, ?
         WHERE (SELECT count(*) FROM signup_tokens WHERE lower(email) = lower(?) AND created_at > ?) < ?
           AND (${hasAccount} OR (
             (SELECT count(*) FROM signup_tokens WHERE new_account = 1 AND created_at > ?) < ?
             AND (SELECT count(*) FROM signup_tokens WHERE new_account = 1 AND ip_hash = ? AND created_at > ?) < ?
             AND (SELECT count(*) FROM signup_tokens WHERE new_account = 1 AND net_hash = ? AND created_at > ?) < ?))`,
      )
      .bind(
        tokenHash, email, plan, delivery, now, now + TOKEN_TTL_MS, await sha256Hex(browser), host, wide,
        email, new Date(now).toISOString().slice(0, 10), source === WINTER_SALE_SIGNUP_SOURCE ? source : null, listingSource(source),
        email, now - 3_600_000, LINKS_PER_EMAIL_PER_HOUR,
        email,
        since, LINKS_PER_DAY,
        host, since, LINKS_PER_NETWORK_PER_DAY,
        wide, since, LINKS_PER_WIDE_NETWORK_PER_DAY,
      ),
    db.prepare(
      `INSERT INTO signup_funnel_days (day, signup_attempts, winter_sale_attempts)
       SELECT funnel_day, 1, coalesce(funnel_source = ?, 0) FROM signup_tokens WHERE token_hash = ? AND new_account = 1
       ON CONFLICT(day) DO UPDATE SET signup_attempts = signup_attempts + 1,
         winter_sale_attempts = winter_sale_attempts + excluded.winter_sale_attempts`,
    ).bind(WINTER_SALE_SIGNUP_SOURCE, tokenHash),
    db.prepare(
      `INSERT INTO signup_listing_days (day, source, attempts)
       SELECT funnel_day, listing_source, 1 FROM signup_tokens WHERE token_hash = ? AND new_account = 1 AND listing_source IS NOT NULL
       ON CONFLICT(day, source) DO UPDATE SET attempts = attempts + 1`,
    ).bind(tokenHash),
    db.prepare("SELECT count(*) AS n FROM signup_tokens WHERE lower(email) = lower(?) AND created_at > ?").bind(email, now - 3_600_000),
    db.prepare("SELECT count(*) AS n FROM signup_tokens WHERE new_account = 1 AND ip_hash = ? AND created_at > ?").bind(host, since),
    db.prepare("SELECT count(*) AS n FROM signup_tokens WHERE new_account = 1 AND net_hash = ? AND created_at > ?").bind(wide, since),
    ...(openingAttempt(source, now) ? [changeOpeningAttempts(db, tokenHash, 1)] : []),
  ]);
  if (insert.meta.changes === 1) return token;
  const count = (result: D1Result) => (result.results[0] as { n: number } | undefined)?.n ?? 0;
  if (count(perAddress) >= LINKS_PER_EMAIL_PER_HOUR) {
    throw new HttpError(429, "too_many_links", "Too many links were requested for this address. Try again in an hour.", { "Retry-After": "3600" });
  }
  if (count(perHost) >= LINKS_PER_NETWORK_PER_DAY || count(perWide) >= LINKS_PER_WIDE_NETWORK_PER_DAY) {
    throw new HttpError(429, "too_many_signups", "Too many signups from this network today. Try again tomorrow or contact us.", { "Retry-After": "3600" });
  }
  throw new HttpError(503, "signup_busy", "Signup is busy right now. Try again later or contact us.", { "Retry-After": "3600" });
}

/** Deletes sign-in link rows past retention. Runs hourly, so quiet days still clear them. */
export async function pruneSignupTokens(db: D1Database, now: number): Promise<void> {
  await db.prepare("DELETE FROM signup_tokens WHERE created_at < ?").bind(now - TOKEN_RETENTION_MS).run();
}

/** Confirm the running Worker supports opening-hour accounting before the interval. */
export async function markOpeningSignupTracking(db: D1Database, now: number): Promise<void> {
  if (now > OPENING_START) return;
  await db.prepare(
    "UPDATE sale_opening_signups SET tracking_started_at = ? WHERE starts_at = ? AND ends_at = ? AND tracking_started_at IS NULL",
  ).bind(now, OPENING_START, OPENING_END).run();
}

/** Cap refusals: where links are emailed, these send nothing (the caller has already answered). */
const QUIET_REFUSALS = new Set(["too_many_links", "too_many_signups", "signup_busy"]);

/**
 * Issues and emails a link after the response was sent (ctx.waitUntil). Never throws: a cap
 * refusal sends nothing, and any other failure is logged by code and name only.
 */
export async function issueEmailedLink(
  env: WorkerEnv,
  email: string,
  plan: PaidPlan | null,
  browser: string,
  now: number,
  ip: string | null,
  origin: string,
  source: SignupSource | null,
): Promise<void> {
  try {
    const networks = await clientNetworkHashes(env, ip);
    const token = await createSignupToken(env.DB, email, plan, "email", browser, now, networks, source);
    await sendSignupEmail(env, email, signupVerificationLink(origin, token, plan, source), token, openingAttempt(source, now));
  } catch (error) {
    if (error instanceof HttpError && QUIET_REFUSALS.has(error.code)) return;
    if (!(error instanceof HttpError && error.code === "email_unavailable")) {
      console.error({ code: "signup_link_failed", name: (error as Error)?.name });
    }
  }
}

/** Sends the link by Email Service and withdraws it on failure. */
async function sendSignupEmail(env: WorkerEnv, email: string, link: string, token: string, countOpeningAttempt: boolean): Promise<void> {
  await sendVerificationEmail(env, {
    email,
    tokenHash: await sha256Hex(token),
    subject: "Your Game Data API sign-in link",
    instruction: `Open this link within 30 minutes to get your Game Data API key:\n\n${link}`,
    countOpeningAttempt,
  });
}

export async function sendAccountEmail(env: WorkerEnv, to: string, subject: string, text: string): Promise<void> {
  if (!env.SIGNUP_EMAIL || !env.EMAIL_FROM) throw new Error("Email sender unavailable");
  await env.SIGNUP_EMAIL.send({
    to, from: { email: env.EMAIL_FROM, name: "Game Data API" }, replyTo: CONTACT_EMAIL, subject,
    text: `${text}\n\nQuestions: ${CONTACT_EMAIL}\n\nTWO Gaming LLC`,
  });
}

export async function sendVerificationEmail(
  env: WorkerEnv,
  message: { email: string; tokenHash: string; subject: string; instruction: string; countOpeningAttempt?: boolean },
): Promise<void> {
  try {
    await sendAccountEmail(env, message.email, message.subject, message.instruction + "\n\n" +
      "If you did not ask for it, ignore this email: nothing happens unless the link is opened and confirmed.");
  } catch (error) {
    console.error({ code: "signup_email_failed", name: (error as Error)?.name });
    try {
      const withdraw = env.DB.prepare("DELETE FROM signup_tokens WHERE token_hash = ?").bind(message.tokenHash);
      if (message.countOpeningAttempt) await env.DB.batch([changeOpeningAttempts(env.DB, message.tokenHash, -1), withdraw]);
      else await withdraw.run();
    } catch (cleanup) {
      // The unsent link then holds its cap slot until it ages out; say so.
      console.error({ code: "signup_link_withdraw_failed", name: (cleanup as Error)?.name });
    }
    throw new HttpError(503, "email_unavailable", "We could not send the email. Try again later or contact us.");
  }
}

export type RecoveryKey = Pick<KeySummaryRow, "id" | "name" | "last4" | "created_at"> & { grace_until: string | null };

type Redeemed = {
  kind: "issued";
  account: AccountRow;
  key: IssuedKey;
  created: boolean;
  plan: PaidPlan | null;
  replacedKeyId: string | null;
} | { kind: "choose_key"; keys: RecoveryKey[]; selectionChanged: boolean };

const INVALID_LINK = () => new HttpError(400, "link_invalid", "This link has expired or was already used. Ask for a new one.");

/**
 * Spends a link and issues a key, committing both in one batch: the key insert requires
 * the link to have been spent by this redemption, and a refused key un-spends it.
 */
export async function redeemSignupToken(
  env: WorkerEnv, token: string, browser: string | null, now: number, replaceKeyId: string | null,
): Promise<Redeemed> {
  const db = env.DB;
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare("SELECT email, plan, delivery, browser_hash FROM signup_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .bind(tokenHash, now)
    .first<{ email: string; plan: string | null; delivery: Delivery; browser_hash: string }>();
  if (!row) throw INVALID_LINK();
  // Only the browser that asked for the link may spend it (no signing in through a
  // forwarded or planted link).
  if (!browser || !timingSafeEqualText(await sha256Hex(browser), row.browser_hash)) {
    throw new HttpError(403, "link_other_browser", "Open this link in the browser where you asked for it, or ask for a new link here.");
  }
  const plan = paidPlan(row.plan);
  const at = new Date(now).toISOString();

  for (let attempt = 0; attempt < 2; attempt++) {
    const redemption = randomToken();
    const spend = db
      .prepare("UPDATE signup_tokens SET used_at = ?, redemption = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
      .bind(now, redemption, tokenHash, now);
    // Last statement of each batch: hands the link back unless this redemption's key exists,
    // so a refused key and the spend commit (or roll back) together.
    const unspendUnless = (keyId: string) =>
      db
        .prepare(
          `UPDATE signup_tokens SET used_at = NULL, redemption = NULL
           WHERE token_hash = ? AND redemption = ? AND NOT EXISTS (SELECT 1 FROM api_keys WHERE id = ?)`,
        )
        .bind(tokenHash, redemption, keyId);
    const spentByUs = "EXISTS (SELECT 1 FROM signup_tokens WHERE token_hash = ? AND redemption = ?)";
    const key = await issueKey(env.KEY_ENV);

    const matches = await db
      .prepare("SELECT * FROM accounts WHERE lower(email) = lower(?) ORDER BY created_at LIMIT 2")
      .bind(row.email)
      .all<AccountRow>();
    if (matches.results.length > 1) {
      throw new HttpError(409, "signin_ambiguous", "More than one account uses this email. Contact us to sign in.");
    }
    const existing = matches.results[0];
    if (existing) {
      // Exactly the address on the account, never a differently spelled one.
      if (existing.email !== row.email) throw new HttpError(403, "signin_not_allowed", "This account was registered with a different spelling of the address. Contact us.");
      if (existing.plan === "internal") throw new HttpError(403, "signin_not_allowed", "This account cannot sign in by email. Contact us.");
      if (existing.status !== "active") throw new HttpError(403, "account_suspended", "This account is suspended. Contact us.");
      if (row.delivery !== "email") {
        throw new HttpError(403, "signin_needs_email", "On this test deployment, links only create new accounts. Use your existing key or contact us.");
      }
      const accountEligible = `EXISTS (SELECT 1 FROM accounts WHERE id = ? AND email = ? AND status = 'active' AND plan != 'internal')
        AND (SELECT count(*) FROM accounts WHERE lower(email) = lower(?)) = 1`;
      const accountBinds = [existing.id, row.email, row.email];
      const capBinds = [existing.id, at, MAX_ACTIVE_KEYS];
      const existingActiveKey = `account_id = ? AND ${KEY_COUNTS_TOWARD_CAP}`;
      const insert = db.prepare(
        `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at)
         SELECT ?, ?, 'email sign-in', ?, ?, 'active', ?
         WHERE ${spentByUs} AND ${accountEligible}
           AND ${replaceKeyId === null ? `${CAPPED_KEYS} < ?` : `${CAPPED_KEYS} >= ?
             AND EXISTS (SELECT 1 FROM api_keys WHERE id = ? AND ${existingActiveKey})`}`,
      ).bind(key.id, existing.id, key.hash, key.last4, at, tokenHash, redemption, ...accountBinds, ...capBinds,
        ...(replaceKeyId === null ? [] : [replaceKeyId, existing.id, at]));
      const writes = [spend, insert];
      if (replaceKeyId !== null) {
        // The insert proves the chosen key still counts at the cap. End exactly that key and
        // move any live rotation predecessor to the new key without changing its deadline.
        writes.push(db.prepare(
          `UPDATE api_keys SET
             status = CASE WHEN id = ? THEN 'revoked' ELSE status END,
             revoked_at = CASE WHEN id = ? THEN ? ELSE revoked_at END,
             rotated_to = CASE WHEN id = ? THEN rotated_to ELSE ? END
           WHERE account_id = ? AND status = 'active'
             AND (id = ? OR (rotated_to = ? AND expires_at > ?))
             AND EXISTS (SELECT 1 FROM api_keys WHERE id = ? AND key_hash = ?)
             AND ${spentByUs}`,
        ).bind(replaceKeyId, replaceKeyId, at, replaceKeyId, key.id,
          existing.id, replaceKeyId, replaceKeyId, at, key.id, key.hash, tokenHash, redemption));
      }
      writes.push(db.prepare(`UPDATE accounts SET quota_verified_email = email
        WHERE id = ? AND email = ? AND quota_verified_email IS NOT email
          AND EXISTS (SELECT 1 FROM api_keys WHERE id = ? AND account_id = accounts.id)`)
        .bind(existing.id, row.email, key.id));
      const [spent, inserted] = await db.batch([...writes, unspendUnless(key.id)]);
      if (spent.meta.changes !== 1) throw INVALID_LINK();
      if (inserted.meta.changes === 1) {
        return { kind: "issued", account: existing, key, created: false, plan, replacedKeyId: replaceKeyId };
      }

      // Check authorization again before showing metadata from an account that may have
      // changed since the write. A concurrent redemption may also have spent the link.
      const { results: keys } = await db.prepare(
        `SELECT id, name, last4, created_at,
           (SELECT max(p.expires_at) FROM api_keys p
            WHERE p.rotated_to = api_keys.id AND p.account_id = api_keys.account_id
              AND p.status = 'active' AND p.expires_at > ?) AS grace_until
         FROM api_keys
         WHERE ${existingActiveKey} AND ${accountEligible} AND ${CAPPED_KEYS} >= ?
           AND EXISTS (SELECT 1 FROM signup_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?)
         ORDER BY created_at DESC, id LIMIT ?`,
      ).bind(at, existing.id, at, ...accountBinds, ...capBinds, tokenHash, now, MAX_ACTIVE_KEYS).all<RecoveryKey>();
      if (keys.length > 0) return { kind: "choose_key", keys, selectionChanged: replaceKeyId !== null };
      throw new HttpError(409, "signin_changed", "This sign-in changed. Open the link from your email and try again.");
    }

    if (replaceKeyId !== null) throw INVALID_LINK();
    // New account and its first key, only if no account took this address meanwhile.
    const id = newAccountId();
    const [spent, account] = await db.batch([
      spend,
      db
        .prepare(
          `INSERT INTO accounts (id, name, email, plan, status, created_at, updated_at, funnel_day, funnel_source, listing_source, quota_verified_email)
           SELECT ?, ?, ?, 'free', 'active', ?, ?, CASE WHEN new_account = 1 THEN funnel_day END,
             CASE WHEN new_account = 1 THEN funnel_source END, CASE WHEN new_account = 1 THEN listing_source END,
             CASE WHEN delivery = 'email' THEN email END
           FROM signup_tokens WHERE token_hash = ? AND redemption = ?
             AND NOT EXISTS (SELECT 1 FROM accounts WHERE lower(email) = lower(?))`,
        )
        .bind(id, row.email.slice(0, 200), row.email, at, at, tokenHash, redemption, row.email),
      db
        .prepare(
          `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at)
           SELECT ?, ?, 'default', ?, ?, 'active', ? WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ?)`,
        )
        .bind(key.id, id, key.hash, key.last4, at, id),
      unspendUnless(key.id),
    ]);
    if (spent.meta.changes !== 1) throw INVALID_LINK();
    if (account.meta.changes === 1) {
      return { kind: "issued", account: (await getAccount(db, id)) as AccountRow, key, created: true, plan, replacedKeyId: null };
    }
    // Another redemption created the account first; the batch handed the link back, so
    // sign in to that account instead.
  }
  throw new HttpError(409, "signup_conflict", "Try the link again.");
}
