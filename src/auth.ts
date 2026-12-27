import { HttpError } from "./http";
import { parseKey, sha256Hex, timingSafeEqualText, type KeyEnv } from "./keys";
import type { AccountStatus } from "./limiter";
import { isPlanId, limitsFor, PLANS, type Entitlement, type Limits, type PlanId } from "./plans";

export interface KeyRecord {
  keyId: string;
  accountId: string;
  keyHash: string;
  keyStatus: "active" | "revoked";
  expiresAt: number | null;
  plan: PlanId;
  accountStatus: AccountStatus;
  limits: Limits;
  revision: number;
  activationPending: boolean;
}

const INVALID_KEY_MESSAGE =
  "The API key is not valid. Check that you sent the whole key: production takes gda_live_ keys, staging gda_test_ keys";

export interface Principal {
  accountId: string;
  keyId: string;
  plan: PlanId;
  entitlements: ReadonlySet<Entitlement>;
  limits: Limits;
  accountStatus: AccountStatus;
  revision: number;
  keyExpiresAt: number | null;
  activationPending: boolean;
}

export const KEY_CACHE_TTL_MS = 30_000;
export const ENTITLEMENT_RELOAD_MIN_AGE_MS = 1_000;
const MAX_CACHED_KEYS = 10_000;

const WWW_AUTHENTICATE = { "WWW-Authenticate": 'Bearer realm="game-data-api"' };

interface CacheEntry {
  record: KeyRecord | null;
  fetchedAt: number;
}

export interface KeyRow {
  id: string;
  account_id: string;
  key_hash: string;
  status: "active" | "revoked";
  expires_at: string | null;
  plan: string;
  account_status: AccountStatus;
  rpm_override: number | null;
  quota_override: number | null;
  revision: number;
  activation_pending: number;
}

export const KEY_LOOKUP_SQL = `SELECT k.id, k.account_id, k.key_hash, k.status, k.expires_at,
  a.plan, a.status AS account_status, a.rpm_override, a.quota_override, a.revision,
  (a.funnel_day IS NOT NULL AND a.funnel_activated = 0) AS activation_pending
FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE k.id = ?`;

export function limitsFromRow(row: {
  plan: string;
  rpm_override: number | null;
  quota_override: number | null;
}): Limits {
  const base = limitsFor(isPlanId(row.plan) ? row.plan : "free");
  return {
    requestsPerMinute: row.rpm_override ?? base.requestsPerMinute,
    monthlyQuota: row.quota_override ?? base.monthlyQuota,
  };
}

export function keyRecordFromRow(row: KeyRow): KeyRecord {
  return {
    keyId: row.id,
    accountId: row.account_id,
    keyHash: row.key_hash,
    keyStatus: row.status,
    expiresAt: row.expires_at ? Date.parse(row.expires_at) : null,
    plan: isPlanId(row.plan) ? row.plan : "free",
    accountStatus: row.account_status,
    limits: limitsFromRow(row),
    revision: row.revision,
    activationPending: row.activation_pending === 1,
  };
}

export function presentedKey(request: Request): string | null {
  const authorization = request.headers.get("Authorization");
  if (authorization) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
    return match ? match[1] : "";
  }
  return request.headers.get("X-API-Key");
}

function keepsCurrent(current: KeyRecord, candidate: KeyRecord): boolean {
  return (
    current.revision > candidate.revision ||
    (current.keyStatus === "revoked" && candidate.keyStatus !== "revoked") ||
    (current.expiresAt ?? Infinity) < (candidate.expiresAt ?? Infinity)
  );
}

export class KeyResolver {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly reloading = new Map<string, Promise<boolean>>();

  constructor(
    private readonly load: (keyId: string) => Promise<KeyRecord | null>,
    private readonly clock: () => number = () => Date.now(),
    private readonly maxCachedKeys = MAX_CACHED_KEYS,
  ) {}

  forget(keyId: string): void {
    this.cache.delete(keyId);
  }

  refresh(keyId: string, beforeLoad?: () => Promise<void>): Promise<boolean> {
    const pending = this.reloading.get(keyId);
    if (pending) return pending;
    const cached = this.cache.get(keyId);
    if (!cached || this.clock() - cached.fetchedAt < ENTITLEMENT_RELOAD_MIN_AGE_MS)
      return Promise.resolve(false);
    const reload = (async () => {
      try {
        await beforeLoad?.();
        const startedAt = this.clock();
        const record = await this.load(keyId);
        if (this.cache.get(keyId) !== cached) return true;
        this.store(keyId, record, startedAt);
        return true;
      } catch {
        return false;
      }
    })().finally(() => this.reloading.delete(keyId));
    this.reloading.set(keyId, reload);
    return reload;
  }

  async authenticate(
    request: Request,
    keyEnv: KeyEnv,
    beforeLoad?: () => Promise<void>,
  ): Promise<Principal> {
    const candidate = presentedKey(request);
    if (candidate === null) {
      throw new HttpError(
        401,
        "missing_api_key",
        "No API key was sent. Send it as 'Authorization: Bearer <key>'; get a free key at /signup",
        WWW_AUTHENTICATE,
      );
    }
    const parsed = parseKey(candidate);
    if (!parsed.ok) {
      throw new HttpError(401, "invalid_api_key", INVALID_KEY_MESSAGE, WWW_AUTHENTICATE);
    }
    if (parsed.env !== keyEnv) {
      throw new HttpError(
        401,
        "wrong_environment_key",
        `This is a ${parsed.env} key; this environment accepts ${keyEnv} keys`,
        WWW_AUTHENTICATE,
      );
    }

    const record = await this.lookup(parsed.id, beforeLoad);
    const presentedHash = await sha256Hex(parsed.plaintext);
    const matches = timingSafeEqualText(presentedHash, record?.keyHash ?? "0".repeat(64));
    if (!record || !matches) {
      throw new HttpError(401, "invalid_api_key", INVALID_KEY_MESSAGE, WWW_AUTHENTICATE);
    }
    if (record.keyStatus === "revoked") {
      throw new HttpError(
        401,
        "api_key_revoked",
        "This API key was revoked. Sign in again to get a new key, or create one in the dashboard with another active key.",
        WWW_AUTHENTICATE,
      );
    }
    if (record.expiresAt !== null && this.clock() >= record.expiresAt) {
      throw new HttpError(
        401,
        "api_key_expired",
        "This API key was rotated and its grace period has ended. Use the replacement key, or sign in again to get a new one.",
        WWW_AUTHENTICATE,
      );
    }
    if (record.accountStatus !== "active") {
      throw new HttpError(403, "account_suspended", "This account is suspended. Contact support.");
    }
    return {
      accountId: record.accountId,
      keyId: record.keyId,
      plan: record.plan,
      entitlements: new Set(PLANS[record.plan].entitlements),
      limits: record.limits,
      accountStatus: record.accountStatus,
      revision: record.revision,
      keyExpiresAt: record.expiresAt,
      activationPending: record.activationPending,
    };
  }

  private async lookup(keyId: string, beforeLoad?: () => Promise<void>): Promise<KeyRecord | null> {
    const now = this.clock();
    const cached = this.cache.get(keyId);
    if (cached && now - cached.fetchedAt < KEY_CACHE_TTL_MS) return cached.record;
    await beforeLoad?.();
    const record = await this.load(keyId);
    const current = this.cache.get(keyId)?.record;
    if (current && record && keepsCurrent(current, record)) return current;
    this.store(keyId, record, now);
    return record;
  }

  private store(keyId: string, record: KeyRecord | null, fetchedAt: number): void {
    this.cache.delete(keyId);
    this.cache.set(keyId, { record, fetchedAt });
    while (this.cache.size > this.maxCachedKeys) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
  }
}

export function d1KeyLoader(db: D1Database): (keyId: string) => Promise<KeyRecord | null> {
  return async (keyId) => {
    const row = await db
      .withSession("first-primary")
      .prepare(KEY_LOOKUP_SQL)
      .bind(keyId)
      .first<KeyRow>();
    return row ? keyRecordFromRow(row) : null;
  };
}
