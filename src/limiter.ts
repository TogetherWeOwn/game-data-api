import { DurableObject } from "cloudflare:workers";
import type { Limits } from "./plans";

/**
 * One AccountLimiter Durable Object per account is the single source of truth for the
 * per-key one-minute rate window and the account's monthly quota.
 *
 * Workers never ask it about every request. They take a *lease*: a small number of units
 * that are already counted here, valid until `expiresAt`. A Durable Object handles one
 * call at a time and every grant is capped by what remains, so the sum of all leases
 * can never exceed a limit, however many isolates or colos send requests at once. Units
 * a Worker did not use come back on its next acquire.
 */

export const WINDOW_MS = 60_000;
export const LEASE_TTL_MS = 10_000;
const STATUS_READS_PER_MINUTE = 120;
const LEASE_MEMORY = 512;

export type DenyCode = "rate_limited" | "quota_exceeded" | "key_revoked" | "account_suspended";

export interface AcquireRequest {
  /** Idempotency key: a retried acquire with the same id returns the same grant. */
  leaseId: string;
  keyId: string;
  want: number;
  /** Fallback when this account was never configured (D1 is the source of the value). */
  limitsHint: Limits;
  statusHint: AccountStatus;
  returned?: ReturnedUnits;
}

export interface ReturnedUnits {
  units: number;
  period: string;
  windowStart: number;
}

export interface Grant {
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

export type AccountStatus = "active" | "suspended";

export interface UsageSnapshot {
  period: string;
  used: number;
  monthlyQuota: number;
  quotaRemaining: number;
  quotaResetsAt: number;
  requestsPerMinute: number;
  status: AccountStatus;
  limited?: { retryAfterMs: number };
}

interface Window {
  start: number;
  used: number;
}

interface Config {
  limits: Limits;
  status: AccountStatus;
}

export function monthPeriod(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

export function monthEnd(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

export class AccountLimiter extends DurableObject<unknown> {
  /** Overridable in tests to move time. */
  clock: () => number = () => Date.now();

  private config: Config | undefined;
  private monthUsed = 0;
  private period = "";
  private readonly windows = new Map<string, Window>();
  private readonly revoked = new Set<string>();
  private readonly leases = new Map<string, Grant>();
  private statusReads: Window = { start: 0, used: 0 };

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.restore());
  }

  /** Loads persisted counters. Runs before any call reaches a new instance. */
  async restore(): Promise<void> {
    const stored = await this.ctx.storage.get<unknown>(["config", "month", "revoked"]);
    this.config = stored.get("config") as Config | undefined;
    const month = stored.get("month") as { period: string; used: number } | undefined;
    if (month) {
      this.period = month.period;
      this.monthUsed = month.used;
    }
    for (const keyId of (stored.get("revoked") as string[] | undefined) ?? []) this.revoked.add(keyId);
    const windows = await this.ctx.storage.list<Window>({ prefix: "w:" });
    for (const [name, window] of windows) this.windows.set(name.slice(2), window);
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

  private effective(limitsHint: Limits, statusHint: AccountStatus): Config {
    return this.config ?? { limits: limitsHint, status: statusHint };
  }

  async configure(limits: Limits, status: AccountStatus): Promise<void> {
    this.config = { limits, status };
    await this.ctx.storage.put("config", this.config);
  }

  async revokeKey(keyId: string): Promise<void> {
    this.revoked.add(keyId);
    await this.ctx.storage.put("revoked", [...this.revoked]);
  }

  async acquire(request: AcquireRequest): Promise<Grant> {
    const previous = this.leases.get(request.leaseId);
    if (previous) return previous;

    const now = this.clock();
    this.rollMonth(now);
    const window = this.windowFor(request.keyId, now);
    const { limits, status } = this.effective(request.limitsHint, request.statusHint);

    const returned = request.returned;
    if (returned && returned.units > 0) {
      const units = Math.floor(returned.units);
      if (returned.period === this.period) this.monthUsed = Math.max(0, this.monthUsed - units);
      if (returned.windowStart === window.start) window.used = Math.max(0, window.used - units);
    }

    const quotaResetsAt = monthEnd(now);
    const windowEnd = window.start + WINDOW_MS;
    const rateRemaining = Math.max(0, limits.requestsPerMinute - window.used);
    const quotaRemaining = Math.max(0, limits.monthlyQuota - this.monthUsed);

    let deny: Grant["deny"];
    if (status === "suspended") deny = { code: "account_suspended", retryAfterMs: 0 };
    else if (this.revoked.has(request.keyId)) deny = { code: "key_revoked", retryAfterMs: 0 };
    else if (quotaRemaining === 0) deny = { code: "quota_exceeded", retryAfterMs: quotaResetsAt - now };
    else if (rateRemaining === 0) deny = { code: "rate_limited", retryAfterMs: windowEnd - now };

    // Never grant more than a quarter of what remains (rounded up), so concurrent isolates
    // split the tail and the last units go out one by one.
    const granted = deny
      ? 0
      : Math.max(
          1,
          Math.min(
            Math.floor(request.want),
            Math.ceil(rateRemaining / 4),
            Math.ceil(quotaRemaining / 4),
          ),
        );

    window.used += granted;
    this.monthUsed += granted;

    const grant: Grant = {
      granted,
      expiresAt: Math.min(windowEnd, now + LEASE_TTL_MS, quotaResetsAt),
      windowStart: window.start,
      period: this.period,
      requestsPerMinute: limits.requestsPerMinute,
      rateRemaining: rateRemaining - granted,
      monthlyQuota: limits.monthlyQuota,
      quotaRemaining: quotaRemaining - granted,
      quotaResetsAt,
      ...(deny ? { deny } : {}),
    };

    this.leases.set(request.leaseId, grant);
    if (this.leases.size > LEASE_MEMORY) {
      this.leases.delete(this.leases.keys().next().value as string);
    }
    this.pruneWindows(now);

    // Durable before the grant leaves the object (output gate), so a restart cannot reissue units.
    await this.ctx.storage.put({
      month: { period: this.period, used: this.monthUsed },
      [`w:${request.keyId}`]: window,
    });
    return grant;
  }

  /** Exact usage for the account. Has its own small rate limit and never uses quota. */
  async usage(limitsHint: Limits, statusHint: AccountStatus): Promise<UsageSnapshot> {
    const now = this.clock();
    this.rollMonth(now);
    const { limits, status } = this.effective(limitsHint, statusHint);
    const quotaResetsAt = monthEnd(now);
    const snapshot: UsageSnapshot = {
      period: this.period,
      used: this.monthUsed,
      monthlyQuota: limits.monthlyQuota,
      quotaRemaining: Math.max(0, limits.monthlyQuota - this.monthUsed),
      quotaResetsAt,
      requestsPerMinute: limits.requestsPerMinute,
      status,
    };
    const start = now - (now % WINDOW_MS);
    if (this.statusReads.start !== start) this.statusReads = { start, used: 0 };
    if (this.statusReads.used >= STATUS_READS_PER_MINUTE) {
      return { ...snapshot, limited: { retryAfterMs: start + WINDOW_MS - now } };
    }
    this.statusReads.used++;
    return snapshot;
  }

  private pruneWindows(now: number): void {
    if (this.windows.size < 64) return;
    const current = now - (now % WINDOW_MS);
    const stale: string[] = [];
    for (const [keyId, window] of this.windows) {
      if (window.start < current) {
        this.windows.delete(keyId);
        stale.push(`w:${keyId}`);
      }
    }
    if (stale.length) void this.ctx.storage.delete(stale);
  }
}
