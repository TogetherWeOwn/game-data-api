import { limitsFromRow } from "./auth";
import { HttpError } from "./http";
import { issueKey, newAccountId, type IssuedKey, type KeyEnv } from "./keys";
import type { AccountStatus } from "./limiter";
import { isPlanId, type Limits, type PlanId } from "./plans";

export const MAX_ACTIVE_KEYS = 10;
export const MAX_ROTATION_GRACE_SECONDS = 7 * 24 * 3600;

export interface AccountRow {
  id: string;
  name: string;
  email: string | null;
  plan: PlanId;
  status: AccountStatus;
  rpm_override: number | null;
  quota_override: number | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface KeySummaryRow {
  id: string;
  name: string | null;
  last4: string;
  status: "active" | "revoked";
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

export function accountView(row: AccountRow) {
  const limits = limitsFromRow(row);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    plan: row.plan,
    status: row.status,
    limits,
    billing: { customerLinked: row.stripe_customer_id !== null, subscriptionActive: row.stripe_subscription_id !== null },
    createdAt: row.created_at,
  };
}

export function keyView(row: KeySummaryRow, keyEnv: KeyEnv) {
  return {
    id: row.id,
    prefix: `gda_${keyEnv}_${row.id}`,
    name: row.name,
    last4: row.last4,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

export function issuedKeyView(key: IssuedKey, name: string | null, createdAt: string) {
  return {
    id: key.id,
    prefix: key.prefix,
    name,
    last4: key.last4,
    status: "active" as const,
    createdAt,
    expiresAt: null,
    revokedAt: null,
    /** Returned exactly once. Only its SHA-256 is stored. */
    secret: key.plaintext,
  };
}

export function limitsOf(row: AccountRow): Limits {
  return limitsFromRow(row);
}

export async function getAccount(db: D1Database, accountId: string): Promise<AccountRow | null> {
  return db.prepare("SELECT * FROM accounts WHERE id = ?").bind(accountId).first<AccountRow>();
}

export async function requireAccount(db: D1Database, accountId: string): Promise<AccountRow> {
  const account = await getAccount(db, accountId);
  if (!account) throw new HttpError(404, "account_not_found", "No account with that id");
  return account;
}

export interface CreateAccountInput {
  name: string;
  email: string | null;
  plan: PlanId;
  rpmOverride: number | null;
  quotaOverride: number | null;
}

export async function createAccount(
  db: D1Database,
  keyEnv: KeyEnv,
  input: CreateAccountInput,
): Promise<{ account: AccountRow; key: IssuedKey }> {
  const now = new Date().toISOString();
  const id = newAccountId();
  const key = await issueKey(keyEnv);
  await db.batch([
    db
      .prepare(
        `INSERT INTO accounts (id, name, email, plan, status, rpm_override, quota_override, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      )
      .bind(id, input.name, input.email, input.plan, input.rpmOverride, input.quotaOverride, now, now),
    db
      .prepare(
        `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at)
         VALUES (?, ?, 'default', ?, ?, 'active', ?)`,
      )
      .bind(key.id, id, key.hash, key.last4, now),
  ]);
  return { account: (await getAccount(db, id)) as AccountRow, key };
}

export async function listKeys(db: D1Database, accountId: string): Promise<KeySummaryRow[]> {
  const result = await db
    .prepare(
      `SELECT id, name, last4, status, created_at, expires_at, revoked_at FROM api_keys
       WHERE account_id = ? ORDER BY created_at DESC LIMIT 100`,
    )
    .bind(accountId)
    .all<KeySummaryRow>();
  return result.results;
}

/**
 * SQL condition that is true only while the calling key may still act: active, not past a
 * rotation deadline, on an active account. Put in the same statement as a credential
 * change so a key revoked a moment ago cannot mint or rotate keys from a stale cache.
 * Binds: caller key id, now.
 */
const CALLER_ACTIVE = `EXISTS (SELECT 1 FROM api_keys c JOIN accounts a ON a.id = c.account_id
  WHERE c.id = ? AND c.status = 'active' AND (c.expires_at IS NULL OR c.expires_at > ?) AND a.status = 'active')`;

/**
 * Keys counted against the cap: usable keys that are not a rotated key in its grace period
 * (that one is replaced by its successor, which is counted). Binds: account id, now.
 */
export const KEY_COUNTS_TOWARD_CAP = `status = 'active' AND rotated_to IS NULL AND (expires_at IS NULL OR expires_at > ?)`;
export const CAPPED_KEYS = `(SELECT count(*) FROM api_keys WHERE account_id = ? AND ${KEY_COUNTS_TOWARD_CAP})`;

/** Who is changing credentials: a customer key (checked in the write) or an operator. */
export type Actor = { keyId: string } | "admin";

function actorCondition(actor: Actor, now: string): { sql: string; binds: unknown[] } {
  return actor === "admin" ? { sql: "1", binds: [] } : { sql: CALLER_ACTIVE, binds: [actor.keyId, now] };
}

async function explainCallerFailure(db: D1Database, actor: Actor, now: string): Promise<void> {
  if (actor === "admin") return;
  const ok = await db.prepare(`SELECT ${CALLER_ACTIVE} AS ok`).bind(actor.keyId, now).first<number>("ok");
  if (!ok) throw new HttpError(401, "api_key_revoked", "This API key is no longer active");
}

export async function createKey(
  db: D1Database,
  keyEnv: KeyEnv,
  accountId: string,
  name: string | null,
  actor: Actor,
): Promise<{ key: IssuedKey; createdAt: string }> {
  const createdAt = new Date().toISOString();
  const key = await issueKey(keyEnv);
  const caller = actorCondition(actor, createdAt);
  // One statement: the cap and the caller check hold even for parallel requests.
  const result = await db
    .prepare(
      `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at)
       SELECT ?, ?, ?, ?, ?, 'active', ?
       WHERE ${CAPPED_KEYS} < ? AND ${caller.sql}`,
    )
    .bind(key.id, accountId, name, key.hash, key.last4, createdAt, accountId, createdAt, MAX_ACTIVE_KEYS, ...caller.binds)
    .run();
  if (result.meta.changes !== 1) {
    await explainCallerFailure(db, actor, createdAt);
    throw new HttpError(409, "key_limit_reached", `An account can have at most ${MAX_ACTIVE_KEYS} active keys`);
  }
  return { key, createdAt };
}

const KEY_SUMMARY = "SELECT id, name, last4, status, created_at, expires_at, revoked_at, rotated_to FROM api_keys";

async function ownedKey(db: D1Database, accountId: string, keyId: string): Promise<KeySummaryRow & { rotated_to: string | null }> {
  const row = await db
    .prepare(`${KEY_SUMMARY} WHERE id = ? AND account_id = ?`)
    .bind(keyId, accountId)
    .first<KeySummaryRow & { rotated_to: string | null }>();
  if (!row) throw new HttpError(404, "key_not_found", "No key with that id on this account");
  return row;
}

/**
 * Revokes a key. If it is a rotation successor whose predecessor is still in grace, the
 * predecessor's grace ends in the same transaction, so revoking a lineage's current key
 * never leaves an uncounted older key working. Returns the predecessor ids that ended.
 */
export async function revokeKey(
  db: D1Database,
  accountId: string,
  keyId: string,
  actor: Actor,
): Promise<{ key: KeySummaryRow; endedPredecessors: string[] }> {
  const now = new Date().toISOString();
  const caller = actorCondition(actor, now);
  // One statement, so the caller check and the target check are evaluated once, against the
  // state before either row changes (SQLite evaluates the WHERE before applying the UPDATE),
  // even when the caller is the predecessor whose grace this ends.
  const result = await db
    .prepare(
      `UPDATE api_keys SET
         status = CASE WHEN id = ? THEN 'revoked' ELSE status END,
         revoked_at = CASE WHEN id = ? THEN ? ELSE revoked_at END,
         expires_at = CASE WHEN id = ? THEN expires_at ELSE ? END
       WHERE account_id = ? AND status = 'active'
         AND (id = ? OR (rotated_to = ? AND expires_at > ?))
         AND EXISTS (SELECT 1 FROM api_keys t WHERE t.id = ? AND t.account_id = ? AND t.status = 'active')
         AND ${caller.sql}
       RETURNING id`,
    )
    .bind(keyId, keyId, now, keyId, now, accountId, keyId, keyId, now, keyId, accountId, ...caller.binds)
    .all<{ id: string }>();
  const changed = result.results.map((row) => row.id);
  if (!changed.includes(keyId)) {
    const row = await ownedKey(db, accountId, keyId);
    if (row.status !== "active") throw new HttpError(409, "key_revoked", "This key is already revoked");
    await explainCallerFailure(db, actor, now);
    throw new HttpError(409, "key_revoke_conflict", "The key could not be revoked. Try again.", { "Retry-After": "1" });
  }
  return {
    key: await ownedKey(db, accountId, keyId),
    endedPredecessors: changed.filter((id) => id !== keyId),
  };
}

/** True when the key and its account can still act, read straight from D1 (no cache). */
export async function keyIsActive(db: D1Database, keyId: string): Promise<boolean> {
  return Boolean(await db.prepare(`SELECT ${CALLER_ACTIVE} AS ok`).bind(keyId, new Date().toISOString()).first<number>("ok"));
}

/**
 * Issues a replacement key. The old key keeps working until `graceSeconds` from now
 * (0 ends it at once). A key can be rotated once, and only after its own predecessor's
 * grace has ended, so an account has at most one key in grace per lineage. The insert and
 * the old key's update run in one D1 transaction, each guarded by the same conditions.
 */
export async function rotateKey(
  db: D1Database,
  keyEnv: KeyEnv,
  accountId: string,
  keyId: string,
  graceSeconds: number,
  actor: Actor,
): Promise<{ key: IssuedKey; createdAt: string; oldExpiresAt: string; name: string | null }> {
  const createdAt = new Date().toISOString();
  const oldExpiresAt = new Date(Date.parse(createdAt) + graceSeconds * 1000).toISOString();
  const key = await issueKey(keyEnv);
  const caller = actorCondition(actor, createdAt);
  const eligible = `id = ? AND account_id = ? AND status = 'active' AND expires_at IS NULL AND rotated_to IS NULL
    AND NOT EXISTS (SELECT 1 FROM api_keys p WHERE p.rotated_to = ? AND p.status = 'active' AND p.expires_at > ?)
    AND ${caller.sql}`;
  const eligibleBinds = [keyId, accountId, keyId, createdAt, ...caller.binds];
  const [insert] = await db.batch([
    db
      .prepare(
        `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at)
         SELECT ?, ?, name, ?, ?, 'active', ? FROM api_keys WHERE ${eligible}`,
      )
      .bind(key.id, accountId, key.hash, key.last4, createdAt, ...eligibleBinds),
    db
      .prepare(`UPDATE api_keys SET expires_at = ?, rotated_to = ? WHERE ${eligible} AND EXISTS (SELECT 1 FROM api_keys n WHERE n.id = ?)`)
      .bind(oldExpiresAt, key.id, ...eligibleBinds, key.id),
  ]);
  if (insert.meta.changes !== 1) {
    const row = await ownedKey(db, accountId, keyId);
    if (row.status !== "active") throw new HttpError(409, "key_revoked", "This key is already revoked");
    await explainCallerFailure(db, actor, createdAt);
    if (row.expires_at !== null || row.rotated_to !== null) {
      throw new HttpError(409, "key_already_rotated", "This key was already rotated; rotate its replacement instead");
    }
    throw new HttpError(409, "predecessor_in_grace", "This key's predecessor is still in its grace period; revoke it or wait");
  }
  const name = (await ownedKey(db, accountId, key.id)).name;
  return { key, createdAt, oldExpiresAt, name };
}

export interface AccountPatch {
  plan?: PlanId;
  status?: AccountStatus;
  rpmOverride?: number | null;
  quotaOverride?: number | null;
}

export function parseAccountPatch(body: Record<string, unknown>): AccountPatch {
  const patch: AccountPatch = {};
  if (body.plan !== undefined) {
    if (!isPlanId(body.plan)) throw new HttpError(400, "invalid_plan", "Unknown plan");
    patch.plan = body.plan;
  }
  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "suspended") {
      throw new HttpError(400, "invalid_request", "status must be active or suspended");
    }
    patch.status = body.status;
  }
  for (const [field, target] of [["requestsPerMinute", "rpmOverride"], ["monthlyQuota", "quotaOverride"]] as const) {
    const value = body[field];
    if (value === undefined) continue;
    if (value !== null && (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 1_000_000_000)) {
      throw new HttpError(400, "invalid_request", `${field} must be a positive integer or null`);
    }
    patch[target] = value as number | null;
  }
  return patch;
}

export async function updateAccount(db: D1Database, accountId: string, patch: AccountPatch): Promise<AccountRow> {
  // A Stripe subscription is the only source of a billed account's plan: an admin edit
  // would drift from what was paid for (and the webhook's past_due rule compares against
  // the plan). Suspend the account or set overrides instead, or end the subscription.
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.plan !== undefined) { sets.push("plan = ?"); values.push(patch.plan); }
  if (patch.status !== undefined) { sets.push("status = ?"); values.push(patch.status); }
  if (patch.rpmOverride !== undefined) { sets.push("rpm_override = ?"); values.push(patch.rpmOverride); }
  if (patch.quotaOverride !== undefined) { sets.push("quota_override = ?"); values.push(patch.quotaOverride); }
  if (sets.length > 0) {
    sets.push("revision = revision + 1", "updated_at = ?");
    values.push(new Date().toISOString());
    // The guard is in the write itself, so a subscription linked meanwhile still refuses it.
    const guard = patch.plan !== undefined ? " AND (stripe_subscription_id IS NULL OR plan = ?)" : "";
    const result = await db
      .prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?${guard}`)
      .bind(...values, accountId, ...(patch.plan !== undefined ? [patch.plan] : []))
      .run();
    if (result.meta.changes === 0 && patch.plan !== undefined && (await requireAccount(db, accountId)).stripe_subscription_id) {
      throw new HttpError(409, "plan_managed_by_billing", "This account's plan follows its Stripe subscription");
    }
  }
  return requireAccount(db, accountId);
}
