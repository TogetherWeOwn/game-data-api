import { HttpError } from "./http";
import type { AccountLimiter, AccountStatus, DenyCode, Grant } from "./limiter";
import type { Limits } from "./plans";

/**
 * Per-isolate admission: spends units from a lease taken from the account's limiter.
 * The hot path is a Map lookup and a decrement, with no I/O. A refill is one Durable
 * Object call, shared by every request in the isolate waiting on the same key.
 *
 * Lease size uses slow start: one unit first, doubling while leases run out quickly,
 * halving when units are left over. A key that sends one request a minute never holds
 * idle units, and a busy key refills only every few dozen requests.
 */

const MAX_LEASE = 100;
const MAX_TRACKED_KEYS = 10_000;
const MAX_ATTEMPTS = 64;

export interface AdmissionResult {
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
  limits: Limits;
  status: AccountStatus;
}

export type LimiterLookup = (accountId: string) => Pick<DurableObjectStub<AccountLimiter>, "acquire">;

export class Admission {
  private readonly leases = new Map<string, Lease>();
  /** Requests in flight per key in this isolate. */
  private readonly demand = new Map<string, number>();

  constructor(
    private readonly limiter: LimiterLookup,
    private readonly clock: () => number = () => Date.now(),
    private readonly maxTrackedKeys = MAX_TRACKED_KEYS,
  ) {}

  async admit(input: AdmissionInput): Promise<AdmissionResult> {
    this.demand.set(input.keyId, (this.demand.get(input.keyId) ?? 0) + 1);
    try {
      return await this.admitOnce(input);
    } finally {
      const left = (this.demand.get(input.keyId) as number) - 1;
      if (left > 0) this.demand.set(input.keyId, left);
      else this.demand.delete(input.keyId);
    }
  }

  private async admitOnce(input: AdmissionInput): Promise<AdmissionResult> {
    let refilled = false;
    // Each pass spends a unit, returns a deny, waits on a refill or starts one. Every refill
    // grants at least one unit or a deny, so the isolate as a whole always makes progress;
    // the bound only stops a single request from starving under extreme contention.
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
        if (!expired && deny && (deny.code === "key_revoked" || deny.code === "account_suspended" || now < lease.grantedAt + deny.retryAfterMs)) {
          return this.result(lease, false, refilled);
        }
      }
      if (lease?.inflight) {
        await lease.inflight;
        continue;
      }
      refilled = true;
      await this.refill(input, lease, now);
    }
    // Only reachable if other requests in this isolate won every refill race 64 times in a row.
    throw new HttpError(503, "limiter_contention", "Too many concurrent requests for this key; retry shortly", { "Retry-After": "1" });
  }

  /** Drops local state for a key (after revoke or plan change in this isolate). */
  forget(keyId: string): void {
    this.leases.delete(keyId);
  }

  private refill(input: AdmissionInput, previous: Lease | undefined, now: number): Promise<void> {
    const fastDrain = previous && previous.units === 0 && previous.size > 0 && now - previous.grantedAt < (previous.grant.expiresAt - previous.grantedAt) / 2;
    const ceiling = Math.max(1, Math.min(MAX_LEASE, Math.ceil(input.limits.requestsPerMinute / 6)));
    let want = 1;
    if (previous) {
      if (fastDrain) want = Math.min(ceiling, previous.want * 2);
      else if (previous.units > 0) want = Math.max(1, Math.ceil(previous.want / 2));
      else want = Math.min(ceiling, previous.want);
    }
    // Requests already queued in this isolate for the key: ask for enough to serve them in one call.
    want = Math.max(want, Math.min(MAX_LEASE, this.demand.get(input.keyId) as number));
    const returned = previous && previous.units > 0
      ? { units: previous.units, period: previous.grant.period, windowStart: previous.grant.windowStart }
      : undefined;

    const placeholder: Lease = previous ?? { units: 0, want, grantedAt: now, size: 0, grant: undefined as unknown as Grant };
    // Leftover units are handed back with this call, so they must not be spent meanwhile.
    placeholder.units = 0;
    const inflight = (async () => {
      try {
        const grant = await this.limiter(input.accountId).acquire({
          leaseId: crypto.randomUUID(),
          keyId: input.keyId,
          want,
          limitsHint: input.limits,
          statusHint: input.status,
          returned,
        });
        this.leases.delete(input.keyId);
        this.leases.set(input.keyId, { units: grant.granted, want, grantedAt: this.clock(), size: grant.granted, grant });
        this.trim();
      } catch (error) {
        this.leases.delete(input.keyId);
        throw error;
      }
    })();
    placeholder.inflight = inflight;
    this.leases.set(input.keyId, placeholder);
    return inflight;
  }

  private trim(): void {
    while (this.leases.size > this.maxTrackedKeys) {
      this.leases.delete(this.leases.keys().next().value as string);
    }
  }

  private result(lease: Lease, allowed: boolean, refilled: boolean): AdmissionResult {
    const grant = lease.grant;
    const deny = allowed ? undefined : grant.deny;
    return {
      allowed,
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
