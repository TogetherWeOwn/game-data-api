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

export async function createKey(
  db: D1Database,
  keyEnv: KeyEnv,
  accountId: string,
  name: string | null,
): Promise<{ key: IssuedKey; createdAt: string }> {
  const createdAt = new Date().toISOString();
  const key = await issueKey(keyEnv);
  // One statement, so the active-key cap holds even for parallel creates.
  const result = await db
    .prepare(
      `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at)
       SELECT ?, ?, ?, ?, ?, 'active', ?
       WHERE (SELECT count(*) FROM api_keys WHERE account_id = ? AND status = 'active'
              AND (expires_at IS NULL OR expires_at > ?)) < ?`,
    )
    .bind(key.id, accountId, name, key.hash, key.last4, createdAt, accountId, createdAt, MAX_ACTIVE_KEYS)
    .run();
  if (result.meta.changes !== 1) {
    throw new HttpError(409, "key_limit_reached", `An account can have at most ${MAX_ACTIVE_KEYS} active keys`);
  }
  return { key, createdAt };
}

async function requireOwnedActiveKey(db: D1Database, accountId: string, keyId: string): Promise<KeySummaryRow> {
  const row = await db
    .prepare(
      `SELECT id, name, last4, status, created_at, expires_at, revoked_at FROM api_keys
       WHERE id = ? AND account_id = ?`,
    )
    .bind(keyId, accountId)
    .first<KeySummaryRow>();
  if (!row) throw new HttpError(404, "key_not_found", "No key with that id on this account");
  if (row.status !== "active") throw new HttpError(409, "key_revoked", "This key is already revoked");
  return row;
}

export async function revokeKey(db: D1Database, accountId: string, keyId: string): Promise<KeySummaryRow> {
  await requireOwnedActiveKey(db, accountId, keyId);
  const now = new Date().toISOString();
  await db
    .prepare("UPDATE api_keys SET status = 'revoked', revoked_at = ? WHERE id = ? AND account_id = ? AND status = 'active'")
    .bind(now, keyId, accountId)
    .run();
  return (await db
    .prepare("SELECT id, name, last4, status, created_at, expires_at, revoked_at FROM api_keys WHERE id = ?")
    .bind(keyId)
    .first<KeySummaryRow>()) as KeySummaryRow;
}

/**
 * Issues a replacement key. The old key keeps working for `graceSeconds` (0 revokes it at
 * once in the limiter's view: callers revoke when grace is 0).
 */
export async function rotateKey(
  db: D1Database,
  keyEnv: KeyEnv,
  accountId: string,
  keyId: string,
  graceSeconds: number,
): Promise<{ key: IssuedKey; createdAt: string; oldExpiresAt: string; name: string | null }> {
  const old = await requireOwnedActiveKey(db, accountId, keyId);
  if (old.expires_at !== null) {
    throw new HttpError(409, "key_already_rotated", "This key was already rotated; rotate its replacement instead");
  }
  const createdAt = new Date().toISOString();
  const oldExpiresAt = new Date(Date.now() + graceSeconds * 1000).toISOString();
  const key = await issueKey(keyEnv);
  const [, update] = await db.batch([
    db
      .prepare(
        `INSERT INTO api_keys (id, account_id, name, key_hash, last4, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?)`,
      )
      .bind(key.id, accountId, old.name, key.hash, key.last4, createdAt),
    db
      .prepare(
        `UPDATE api_keys SET expires_at = ?, rotated_to = ?
         WHERE id = ? AND account_id = ? AND status = 'active' AND expires_at IS NULL`,
      )
      .bind(oldExpiresAt, key.id, keyId, accountId),
  ]);
  if (update.meta.changes !== 1) {
    // Lost a race with another rotate or revoke: undo the new key.
    await db.prepare("DELETE FROM api_keys WHERE id = ?").bind(key.id).run();
    throw new HttpError(409, "key_already_rotated", "This key changed while rotating; try again");
  }
  return { key, createdAt, oldExpiresAt, name: old.name };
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
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.plan !== undefined) { sets.push("plan = ?"); values.push(patch.plan); }
  if (patch.status !== undefined) { sets.push("status = ?"); values.push(patch.status); }
  if (patch.rpmOverride !== undefined) { sets.push("rpm_override = ?"); values.push(patch.rpmOverride); }
  if (patch.quotaOverride !== undefined) { sets.push("quota_override = ?"); values.push(patch.quotaOverride); }
  if (sets.length > 0) {
    sets.push("updated_at = ?");
    values.push(new Date().toISOString());
    await db.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`).bind(...values, accountId).run();
  }
  return requireAccount(db, accountId);
}
