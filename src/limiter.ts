import { DurableObject } from "cloudflare:workers";
import type { Limits } from "./plans";

/**
 * One AccountLimiter Durable Object per account is the single source of truth for the
 * per-key one-minute rate window and the account's monthly quota.
 *
 * Workers never ask it about every request. They take a *lease*: a few units already
 * counted here, valid until `expiresAt`. A Durable Object handles one call at a time,
 * every grant is capped by what remains, and grants are persisted before they are
 * returned. So the sum of all leases can never exceed a limit, however many isolates or
 * colos send requests at once.
 *
 * Every lease is recorded in a ledger. Unused units can be returned once, only against
 * the lease that granted them, so retries and replays cannot credit units twice. Units
 * that are never returned (an isolate crashed) stay counted: the limiter errs against
 * over-serving.
 *
 * Account limits and key ends (revocation, rotation expiry) are pushed here when they
 * change, and every acquire carries the caller's view from D1 as a hint. The newest
 * revision wins, so a lost or reordered update heals on the next refill.
 */

export const WINDOW_MS = 60_000;
export const LEASE_TTL_MS = 10_000;
export const MAX_LEASE = 100;
const STATUS_READS_PER_MINUTE = 120;
const LEDGER_RETENTION_MS = 120_000;
const MAX_LEDGER = 4_096;
const KEY_END_RETENTION_MS = 3_600_000;
/** A grant is at most this fraction of what remains, so concurrent isolates share the tail. */
const TAIL_DIVISOR = 8;

export type DenyCode = "rate_limited" | "quota_exceeded" | "key_revoked" | "key_expired" | "account_suspended";
export type AccountStatus = "active" | "suspended";

export interface AccountState {
  limits: Limits;
  status: AccountStatus;
  /** Monotonic: bumped in D1 on every plan, status or limit change. */
  revision: number;
}

export interface KeyHint {
  revoked: boolean;
  /** Epoch ms when a rotated key stops working, or null. */
  expiresAt: number | null;
}

export interface AcquireRequest {
  /** Idempotency key: a retried acquire with the same id returns the same grant. */
  leaseId: string;
  keyId: string;
  want: number;
  account: AccountState;
  key: KeyHint;
  /** Unused units from this key's previous lease. */
  returned?: ReturnedUnits;
}

export interface ReturnedUnits {
  leaseId: string;
  units: number;
}

export interface Grant {
  accountRevision?: number;
  granted: number;
  expiresAt: number;
  windowStart: number;
  period: string;
  requestsPerMinute: number;
  rateRemaining: number;
  monthlyQuota: number;
  quotaRemaining: number;
  quotaResetsAt: number;
  deny?: { code: DenyCode; retryAfterMs: number };
}

export interface UsageSnapshot {
  accountRevision: number;
  period: string;
  /**
   * Units spent this month: counted units that can no longer be handed back. It never
   * decreases within a period. A lease moves its units out of `reserved` and into `used`
   * (less anything returned) once it is returned or leaves the ledger.
   */
  used: number;
  /**
   * Units in leases that isolates may still hand back, whether or not they were spent
   * (an upper bound on spend not yet settled). `used + reserved` is what the limiter
   * counts against the monthly cap, so it never exceeds `monthlyQuota`.
   */
  reserved: number;
  monthlyQuota: number;
  quotaRemaining: number;
  quotaResetsAt: number;
  requestsPerMinute: number;
  status: AccountStatus;
  denied?: Exclude<DenyCode, "rate_limited" | "quota_exceeded">;
  limited?: { retryAfterMs: number };
}

interface Window {
  start: number;
  used: number;
}

interface LedgerEntry {
  keyId: string;
  grant: Grant;
  returned: boolean;
}

interface KeyEnd {
  at: number;
  code: "key_revoked" | "key_expired";
}

export function monthPeriod(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

export function monthEnd(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

function wholeUnits(value: unknown, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) ? Math.min(Math.max(value, 0), max) : 0;
}

export class AccountLimiter extends DurableObject<unknown> {
  /** Overridable in tests to move time. */
  clock: () => number = () => Date.now();

  private config: AccountState | undefined;
  private monthUsed = 0;
  private period = "";
  private readonly windows = new Map<string, Window>();
  private readonly keyEnds = new Map<string, KeyEnd>();
  private readonly ledger = new Map<string, LedgerEntry>();
  private statusReads: Window = { start: 0, used: 0 };

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.restore());
  }

  /** Loads persisted state. Runs before any call reaches a new instance. */
  async restore(): Promise<void> {
    const stored = await this.ctx.storage.get<unknown>(["config", "month"]);
    this.config = stored.get("config") as AccountState | undefined;
    const month = stored.get("month") as { period: string; used: number } | undefined;
    if (month) {
      this.period = month.period;
      this.monthUsed = month.used;
    }
    for (const [name, window] of await this.ctx.storage.list<Window>({ prefix: "w:" })) this.windows.set(name.slice(2), window);
    for (const [name, end] of await this.ctx.storage.list<KeyEnd>({ prefix: "k:" })) this.keyEnds.set(name.slice(2), end);
    const entries = [...(await this.ctx.storage.list<LedgerEntry>({ prefix: "l:" }))];
    entries.sort((a, b) => a[1].grant.expiresAt - b[1].grant.expiresAt);
    for (const [name, entry] of entries) this.ledger.set(name.slice(2), entry);
  }

  private rollMonth(now: number): void {
    const period = monthPeriod(now);
    if (period !== this.period) {
      this.period = period;
      this.monthUsed = 0;
    }
  }

  private windowFor(keyId: string, now: number): Window {
    const start = now - (now % WINDOW_MS);
    let window = this.windows.get(keyId);
    if (!window || window.start !== start) {
      window = { start, used: 0 };
      this.windows.set(keyId, window);
    }
    return window;
  }

  /** Adopts a newer account state. Returns true when it changed. */
  private adopt(state: AccountState): boolean {
    if (this.config && state.revision <= this.config.revision) return false;
    this.config = { limits: { ...state.limits }, status: state.status, revision: state.revision };
    return true;
  }

  /** Records the earliest end for a key. Returns true when it changed. */
  private endKey(keyId: string, end: KeyEnd): boolean {
    const current = this.keyEnds.get(keyId);
    if (current && current.at <= end.at) return false;
    this.keyEnds.set(keyId, end);
    return true;
  }

  private mergeKeyHint(keyId: string, hint: KeyHint, now: number): boolean {
    const ends: KeyEnd[] = [];
    if (hint.revoked) ends.push({ at: now, code: "key_revoked" });
    if (hint.expiresAt !== null) ends.push({ at: hint.expiresAt, code: "key_expired" });
    let changed = false;
    for (const end of ends) if (this.endKey(keyId, end)) changed = true;
    return changed;
  }

  async configure(state: AccountState): Promise<void> {
    if (this.adopt(state)) await this.ctx.storage.put("config", this.config);
  }

  /** Stops a key at `at` (now for a revoke, the grace deadline for a rotation). */
  async endKeyAt(keyId: string, at: number, code: KeyEnd["code"]): Promise<void> {
    if (this.endKey(keyId, { at, code })) await this.ctx.storage.put(`k:${keyId}`, this.keyEnds.get(keyId));
    await this.pruneKeyEnds(this.clock());
  }

  /** Hands back unused units of a lease. Each lease can be returned once. */
  async returnUnits(keyId: string, returned: ReturnedUnits): Promise<void> {
    const now = this.clock();
    this.rollMonth(now);
    const writes = this.applyReturn(keyId, returned, now);
    if (writes) await this.ctx.storage.put(writes);
  }

  private applyReturn(keyId: string, returned: ReturnedUnits, now: number): Record<string, unknown> | null {
    const entry = this.ledger.get(returned.leaseId);
    if (!entry || entry.returned || entry.keyId !== keyId) return null;
    const units = wholeUnits(returned.units, entry.grant.granted);
    entry.returned = true;
    const writes: Record<string, unknown> = { [`l:${returned.leaseId}`]: entry };
    if (units === 0) return writes;
    if (entry.grant.period === this.period) {
      this.monthUsed = Math.max(0, this.monthUsed - units);
      writes.month = { period: this.period, used: this.monthUsed };
    }
    const window = this.windowFor(keyId, now);
    if (window.start === entry.grant.windowStart) {
      window.used = Math.max(0, window.used - units);
      writes[`w:${keyId}`] = window;
    }
    return writes;
  }

  async acquire(request: AcquireRequest): Promise<Grant> {
    const previous = this.ledger.get(request.leaseId);
    if (previous) return previous.grant;

    const now = this.clock();
    this.rollMonth(now);
    const writes: Record<string, unknown> = {};
    if (this.adopt(request.account)) writes.config = this.config;
    if (this.mergeKeyHint(request.keyId, request.key, now)) writes[`k:${request.keyId}`] = this.keyEnds.get(request.keyId);
    if (request.returned) Object.assign(writes, this.applyReturn(request.keyId, request.returned, now));

    const { limits, status, revision } = this.config as AccountState;
    const window = this.windowFor(request.keyId, now);
    const quotaResetsAt = monthEnd(now);
    const windowEnd = window.start + WINDOW_MS;
    const rateRemaining = Math.max(0, limits.requestsPerMinute - window.used);
    const quotaRemaining = Math.max(0, limits.monthlyQuota - this.monthUsed);
    const keyEnd = this.keyEnds.get(request.keyId);

    let deny: Grant["deny"];
    if (status === "suspended") deny = { code: "account_suspended", retryAfterMs: 0 };
    else if (keyEnd && now >= keyEnd.at) deny = { code: keyEnd.code, retryAfterMs: 0 };
    else if (quotaRemaining === 0) deny = { code: "quota_exceeded", retryAfterMs: quotaResetsAt - now };
    else if (rateRemaining === 0) deny = { code: "rate_limited", retryAfterMs: windowEnd - now };

    const want = Math.max(1, wholeUnits(request.want, MAX_LEASE));
    const granted = deny
      ? 0
      : Math.min(want, Math.ceil(rateRemaining / TAIL_DIVISOR), Math.ceil(quotaRemaining / TAIL_DIVISOR));

    window.used += granted;
    this.monthUsed += granted;

    const grant: Grant = {
      accountRevision: revision,
      granted,
      expiresAt: Math.min(windowEnd, now + LEASE_TTL_MS, quotaResetsAt, keyEnd && !deny ? keyEnd.at : Infinity),
      windowStart: window.start,
      period: this.period,
      requestsPerMinute: limits.requestsPerMinute,
      rateRemaining: rateRemaining - granted,
      monthlyQuota: limits.monthlyQuota,
      quotaRemaining: quotaRemaining - granted,
      quotaResetsAt,
      ...(deny ? { deny } : {}),
    };
    const entry: LedgerEntry = { keyId: request.keyId, grant, returned: granted === 0 };
    this.ledger.set(request.leaseId, entry);

    writes.month = { period: this.period, used: this.monthUsed };
    writes[`w:${request.keyId}`] = window;
    writes[`l:${request.leaseId}`] = entry;
    // One atomic write, durable before the grant leaves the object (output gate).
    await this.ctx.storage.put(writes);
    await this.prune(now);
    return grant;
  }

  /** Exact usage for the account. Checks the key, has its own small rate limit, never uses quota. */
  async usage(keyId: string, account: AccountState, key: KeyHint): Promise<UsageSnapshot> {
    const now = this.clock();
    this.rollMonth(now);
    const writes: Record<string, unknown> = {};
    if (this.adopt(account)) writes.config = this.config;
    if (this.mergeKeyHint(keyId, key, now)) writes[`k:${keyId}`] = this.keyEnds.get(keyId);
    if (Object.keys(writes).length) await this.ctx.storage.put(writes);

    // Entries past retention can no longer be returned, so their units are spent. Pruning here
    // gives the same view the next acquire would, even for an idle account.
    await this.prune(now);
    const { limits, status, revision } = this.config as AccountState;
    const quotaResetsAt = monthEnd(now);
    // A lease stays reserved until it is returned or dropped from the ledger, expired or not:
    // a late return still credits the month, so counting it as spent earlier would let `used` fall.
    let leased = 0;
    for (const entry of this.ledger.values()) {
      if (!entry.returned && entry.grant.period === this.period) leased += entry.grant.granted;
    }
    const reserved = Math.min(leased, this.monthUsed);
    const snapshot: UsageSnapshot = {
      accountRevision: revision,
      period: this.period,
      used: this.monthUsed - reserved,
      reserved,
      monthlyQuota: limits.monthlyQuota,
      quotaRemaining: Math.max(0, limits.monthlyQuota - this.monthUsed),
      quotaResetsAt,
      requestsPerMinute: limits.requestsPerMinute,
      status,
    };
    const keyEnd = this.keyEnds.get(keyId);
    if (status === "suspended") return { ...snapshot, denied: "account_suspended" };
    if (keyEnd && now >= keyEnd.at) return { ...snapshot, denied: keyEnd.code };

    const start = now - (now % WINDOW_MS);
    if (this.statusReads.start !== start) this.statusReads = { start, used: 0 };
    if (this.statusReads.used >= STATUS_READS_PER_MINUTE) {
      return { ...snapshot, limited: { retryAfterMs: start + WINDOW_MS - now } };
    }
    this.statusReads.used++;
    return snapshot;
  }

  private async prune(now: number): Promise<void> {
    const stale: string[] = [];
    for (const [leaseId, entry] of this.ledger) {
      // The ledger is in grant order; expiry is monotonic enough to stop at the first live entry.
      if (entry.grant.expiresAt + LEDGER_RETENTION_MS > now) break;
      stale.push(leaseId);
    }
    for (const leaseId of stale) this.ledger.delete(leaseId);
    // Over capacity (thousands of live leases): drop settled entries first, then the oldest.
    // A dropped unsettled lease can no longer be returned, so its units stay counted:
    // the limiter errs against over-serving, never for it.
    let overflow = this.ledger.size - MAX_LEDGER;
    for (const pass of [true, false]) {
      for (const [leaseId, entry] of this.ledger) {
        if (overflow <= 0) break;
        if (pass && !entry.returned) continue;
        this.ledger.delete(leaseId);
        stale.push(leaseId);
        overflow--;
      }
    }
    const names = stale.map((leaseId) => `l:${leaseId}`);

    if (this.windows.size >= 64) {
      const current = now - (now % WINDOW_MS);
      for (const [keyId, window] of this.windows) {
        if (window.start < current) {
          this.windows.delete(keyId);
          names.push(`w:${keyId}`);
        }
      }
    }
    await this.deleteKeys(names);
    if (this.keyEnds.size >= 64) await this.pruneKeyEnds(now);
  }

  private async pruneKeyEnds(now: number): Promise<void> {
    // After this long every cached key row has been reloaded from D1, which has the end too.
    const stale = [...this.keyEnds].filter(([, end]) => end.at + KEY_END_RETENTION_MS < now).map(([keyId]) => keyId);
    for (const keyId of stale) this.keyEnds.delete(keyId);
    await this.deleteKeys(stale.map((keyId) => `k:${keyId}`));
  }

  /** storage.delete takes at most 128 keys per call. */
  private async deleteKeys(names: string[]): Promise<void> {
    for (let i = 0; i < names.length; i += 128) await this.ctx.storage.delete(names.slice(i, i + 128));
  }
}
