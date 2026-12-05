import { HttpError } from "./http";
import { MAX_LEASE, type AccountLimiter, type AccountState, type DenyCode, type Grant, type KeyHint, type ReturnedUnits } from "./limiter";

/**
 * Per-isolate admission: spends units from a lease taken from the account's limiter.
 * The hot path is a Map lookup and a decrement, with no I/O. A refill is one Durable
 * Object call, shared by every request in the isolate waiting on the same key.
 *
 * Lease size uses slow start: one unit first, doubling while leases run out quickly,
 * halving when units are left over, and at least the number of requests already queued.
 * Leftover units go back to the limiter when the lease expires (through `defer`, i.e.
 * ctx.waitUntil) or with the next refill, whichever comes first.
 */

const MAX_TRACKED_KEYS = 10_000;
const MAX_ATTEMPTS = 256;

export interface AdmissionResult {
  accountRevision?: number;
  allowed: boolean;
  deny?: { code: DenyCode; retryAfterMs: number };
  requestsPerMinute: number;
  rateRemaining: number;
  rateResetsAt: number;
  monthlyQuota: number;
  quotaRemaining: number;
  quotaResetsAt: number;
  /** True when this request waited on the limiter. */
  refilled: boolean;
}

interface Lease {
  leaseId: string;
  accountId: string;
  keyId: string;
  /** Units handed back early (expiry, forget, eviction): a sign the lease was oversized. */
  leftover: number;
  /** The in-flight return of those units; a refill waits for it so the limiter sees it first. */
  returning?: Promise<void>;
  units: number;
  want: number;
  grantedAt: number;
  grant: Grant;
  /** Units this lease started with, to spot fast drains. */
  size: number;
  inflight?: Promise<void>;
}

export interface AdmissionInput {
  accountId: string;
  keyId: string;
  account: AccountState;
  key: KeyHint;
}

export type LimiterLookup = (accountId: string) => Pick<DurableObjectStub<AccountLimiter>, "acquire" | "returnUnits">;
export type Defer = (work: Promise<unknown>) => void;

export interface AdmissionOptions {
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxTrackedKeys?: number;
}

export class Admission {
  private readonly leases = new Map<string, Lease>();
  /** Requests in flight per key in this isolate. */
  private readonly demand = new Map<string, number>();
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxTrackedKeys: number;

  constructor(
    private readonly limiter: LimiterLookup,
    options: AdmissionOptions = {},
  ) {
    this.clock = options.clock ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxTrackedKeys = options.maxTrackedKeys ?? MAX_TRACKED_KEYS;
  }

  async admit(input: AdmissionInput, defer?: Defer): Promise<AdmissionResult> {
    this.demand.set(input.keyId, (this.demand.get(input.keyId) ?? 0) + 1);
    try {
      return await this.admitOnce(input, defer);
    } finally {
      const left = (this.demand.get(input.keyId) as number) - 1;
      if (left > 0) this.demand.set(input.keyId, left);
      else this.demand.delete(input.keyId);
    }
  }

  private async admitOnce(input: AdmissionInput, defer?: Defer): Promise<AdmissionResult> {
    let refilled = false;
    // Each pass spends a unit, returns a deny, waits on a refill or starts one. Every refill
    // grants at least one unit or a deny, so the isolate as a whole always makes progress.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const lease = this.leases.get(input.keyId);
      const now = this.clock();
      if (lease && !lease.inflight) {
        const expired = now >= lease.grant.expiresAt;
        if (!expired && lease.units > 0) {
          lease.units--;
          return this.result(lease, true, refilled);
        }
        const deny = lease.grant.deny;
        // Rate and quota denies hold until their retry time; key and account denies until expiry.
        const holdsUntil = deny && (deny.code === "rate_limited" || deny.code === "quota_exceeded") ? lease.grantedAt + deny.retryAfterMs : lease.grant.expiresAt;
        if (!expired && deny && now < holdsUntil) {
          return this.result(lease, false, refilled);
        }
      }
      if (lease?.inflight) {
        await lease.inflight;
        continue;
      }
      refilled = true;
      await this.refill(input, lease, now, defer);
    }
    // Only reachable if other requests in this isolate won every refill race in a row.
    throw new HttpError(503, "limiter_contention", "Too many concurrent requests for this key; retry shortly", { "Retry-After": "1" });
  }

  /** Drops local state for a key (after revoke or plan change), returning its unused units. */
  forget(keyId: string, defer?: Defer): void {
    const lease = this.leases.get(keyId);
    this.leases.delete(keyId);
    if (lease) defer?.(this.settle(lease));
  }

  /** Hands a lease's unused units back to the limiter, once. */
  private settle(lease: Lease): Promise<void> {
    if (lease.inflight || lease.units === 0) return lease.returning ?? Promise.resolve();
    const units = lease.units;
    lease.units = 0;
    lease.leftover = units;
    lease.returning = this.returnUnused(this.limiter(lease.accountId), lease.keyId, { leaseId: lease.leaseId, units });
    return lease.returning;
  }

  private returnUnused(stub: ReturnType<LimiterLookup>, keyId: string, returned: ReturnedUnits): Promise<void> {
    return stub.returnUnits(keyId, returned).catch(() => {
      // The units stay counted; the limiter errs against over-serving.
      console.error({ code: "lease_return_failed" });
    });
  }

  private refill(input: AdmissionInput, previous: Lease | undefined, now: number, defer?: Defer): Promise<void> {
    const ceiling = Math.max(1, Math.min(MAX_LEASE, Math.ceil(input.account.limits.requestsPerMinute / 6)));
    let want = 1;
    if (previous) {
      const lifetime = previous.grant.expiresAt - previous.grantedAt;
      const fastDrain = previous.units === 0 && previous.size > 0 && now - previous.grantedAt < lifetime / 2;
      if (fastDrain) want = Math.min(ceiling, previous.want * 2);
      else if (previous.units > 0 || previous.leftover > 0) want = Math.max(1, Math.ceil(previous.want / 2));
      else want = Math.min(ceiling, previous.want);
    }
    // Requests already queued in this isolate for the key: ask for enough to serve them in one call.
    want = Math.max(want, Math.min(MAX_LEASE, this.demand.get(input.keyId) as number));
    const returned = previous && previous.units > 0 ? { leaseId: previous.leaseId, units: previous.units } : undefined;

    const leaseId = crypto.randomUUID();
    const pendingReturn = previous?.returning;
    const placeholder: Lease = previous ?? {
      leaseId,
      accountId: input.accountId,
      keyId: input.keyId,
      leftover: 0,
      units: 0,
      want,
      grantedAt: now,
      size: 0,
      grant: undefined as unknown as Grant,
    };
    // Leftover units are handed back with this call, so they must not be spent meanwhile.
    placeholder.units = 0;
    const stub = this.limiter(input.accountId);
    const inflight = (async () => {
      try {
        await pendingReturn;
        const grant = await stub.acquire({ leaseId, keyId: input.keyId, want, account: input.account, key: input.key, returned });
        const lease: Lease = {
          leaseId,
          accountId: input.accountId,
          keyId: input.keyId,
          leftover: 0,
          units: grant.granted,
          want,
          grantedAt: this.clock(),
          size: grant.granted,
          grant,
        };
        // Forget or eviction can remove this refill while the limiter is granting units.
        if (this.leases.get(input.keyId) !== placeholder) {
          const recovery = this.settle(lease);
          if (defer) defer(recovery);
          else await recovery;
          return;
        }
        this.leases.delete(input.keyId);
        this.leases.set(input.keyId, lease);
        this.trim(defer);
        if (defer && grant.granted > 0) defer(this.returnOnExpiry(input, lease));
      } catch (error) {
        if (this.leases.get(input.keyId) === placeholder) this.leases.delete(input.keyId);
        if (returned) {
          // A refill can fail before or after accepting the return. The limiter credits each lease once.
          const recovery = this.returnUnused(stub, input.keyId, returned);
          if (defer) defer(recovery);
          else await recovery;
        }
        throw error;
      }
    })();
    placeholder.inflight = inflight;
    this.leases.set(input.keyId, placeholder);
    return inflight;
  }

  /** At expiry, gives unused units back unless a refill already did. */
  private async returnOnExpiry(input: AdmissionInput, lease: Lease): Promise<void> {
    await this.sleep(Math.max(0, lease.grant.expiresAt - this.clock()));
    if (this.clock() < lease.grant.expiresAt) return;
    await this.settle(lease);
  }

  private trim(defer?: Defer): void {
    while (this.leases.size > this.maxTrackedKeys) {
      const keyId = this.leases.keys().next().value as string;
      this.forget(keyId, defer);
    }
  }

  private result(lease: Lease, allowed: boolean, refilled: boolean): AdmissionResult {
    const grant = lease.grant;
    const deny = allowed ? undefined : grant.deny;
    return {
      allowed,
      accountRevision: grant.accountRevision,
      ...(deny ? { deny: { code: deny.code, retryAfterMs: Math.max(0, lease.grantedAt + deny.retryAfterMs - this.clock()) } } : {}),
      requestsPerMinute: grant.requestsPerMinute,
      // Upper bound across the whole account: what the limiter had left plus this lease's units.
      rateRemaining: grant.rateRemaining + lease.units,
      rateResetsAt: grant.windowStart + 60_000,
      monthlyQuota: grant.monthlyQuota,
      quotaRemaining: grant.quotaRemaining + lease.units,
      quotaResetsAt: grant.quotaResetsAt,
      refilled,
    };
  }
}
