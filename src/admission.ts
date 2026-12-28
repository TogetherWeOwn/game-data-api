import { HttpError } from "./http";
import {
  MAX_LEASE,
  type AccountLimiter,
  type AccountState,
  type DenyCode,
  type Grant,
  type KeyHint,
  type ReturnedUnits,
} from "./limiter";

const MAX_TRACKED_KEYS = 10_000;
const MAX_ATTEMPTS = 256;

function isCapacityDenial(code: DenyCode | undefined): boolean {
  return code === "rate_limited" || code === "quota_exceeded";
}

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
  refilled: boolean;
}

interface Lease {
  leaseId: string;
  accountId: string;
  quotaVersion: number;
  keyId: string;
  leftover: number;
  returning?: Promise<void>;
  units: number;
  want: number;
  grantedAt: number;
  grant: Grant;
  size: number;
  inflight?: Promise<void>;
  /** Units came back after the refill was sent, so its denial may be out of date. */
  outdated?: boolean;
}

export interface AdmissionInput {
  accountId: string;
  keyId: string;
  account: AccountState;
  key: KeyHint;
}

export type LimiterLookup = (
  accountId: string,
) => Pick<DurableObjectStub<AccountLimiter>, "acquire" | "returnUnits">;
export type Defer = (work: Promise<unknown>) => void;

export interface AdmissionOptions {
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxTrackedKeys?: number;
}

export class Admission {
  private readonly leases = new Map<string, Lease>();
  private readonly quotas = new Map<string, { keys: number; version: number }>();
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
    for (let attempt = 0; ; attempt++) {
      const lease = this.leases.get(input.keyId);
      const now = this.clock();
      if (lease && !lease.inflight) {
        const expired = now >= lease.grant.expiresAt;
        if (!expired && lease.units > 0) {
          lease.units--;
          return this.result(lease, true, refilled);
        }
        const deny = lease.grant.deny;
        const holdsUntil =
          deny && isCapacityDenial(deny.code)
            ? lease.grantedAt + deny.retryAfterMs
            : lease.grant.expiresAt;
        const quotaReturned =
          deny?.code === "quota_exceeded" &&
          lease.quotaVersion !== this.quotas.get(lease.accountId)!.version;
        if (!expired && deny && !quotaReturned && now < holdsUntil) {
          return this.result(lease, false, refilled);
        }
      }
      if (attempt === MAX_ATTEMPTS) break;
      if (lease?.inflight) {
        await lease.inflight;
        continue;
      }
      refilled = true;
      await this.refill(input, lease, now, defer);
    }
    throw new HttpError(
      503,
      "limiter_contention",
      "Too many concurrent requests for this key; retry shortly",
      { "Retry-After": "1" },
    );
  }

  forget(keyId: string, defer?: Defer): void {
    const lease = this.leases.get(keyId);
    if (!lease) return;
    this.leases.delete(keyId);
    const quota = this.quotas.get(lease.accountId)!;
    if (--quota.keys === 0) this.quotas.delete(lease.accountId);
    defer?.(this.settle(lease));
  }

  private settle(lease: Lease): Promise<void> {
    if (lease.inflight || lease.units === 0) return lease.returning ?? Promise.resolve();
    const units = lease.units;
    lease.units = 0;
    lease.leftover = units;
    lease.returning = this.returnUnused(this.limiter(lease.accountId), lease, {
      leaseId: lease.leaseId,
      units,
    });
    return lease.returning;
  }

  private quotaReturned(accountId: string): void {
    const quota = this.quotas.get(accountId);
    if (quota) quota.version++;
  }

  private async returnUnused(
    stub: ReturnType<LimiterLookup>,
    { accountId, keyId }: Pick<Lease, "accountId" | "keyId">,
    returned: ReturnedUnits,
  ): Promise<void> {
    try {
      await stub.returnUnits(keyId, returned);
    } catch {
      console.error({ code: "lease_return_failed" });
      return;
    }
    this.quotaReturned(accountId);
    const current = this.leases.get(keyId);
    if (current?.inflight) current.outdated = true;
    else if (isCapacityDenial(current?.grant.deny?.code)) this.forget(keyId);
  }

  private refill(
    input: AdmissionInput,
    previous: Lease | undefined,
    now: number,
    defer?: Defer,
  ): Promise<void> {
    const ceiling = Math.max(
      1,
      Math.min(MAX_LEASE, Math.ceil(input.account.limits.requestsPerMinute / 6)),
    );
    let want = 1;
    if (previous) {
      const lifetime = previous.grant.expiresAt - previous.grantedAt;
      const fastDrain =
        previous.units === 0 && previous.size > 0 && now - previous.grantedAt < lifetime / 2;
      if (fastDrain) want = Math.min(ceiling, previous.want * 2);
      else if (previous.units > 0 || previous.leftover > 0)
        want = Math.max(1, Math.ceil(previous.want / 2));
      else want = Math.min(ceiling, previous.want);
    }
    want = Math.max(want, Math.min(MAX_LEASE, this.demand.get(input.keyId) as number));
    const returned =
      previous && previous.units > 0
        ? { leaseId: previous.leaseId, units: previous.units }
        : undefined;

    const leaseId = crypto.randomUUID();
    const pendingReturn = previous?.returning;
    const quota = this.quotas.get(input.accountId) ?? { keys: 0, version: 0 };
    const placeholder: Lease = previous ?? {
      leaseId,
      accountId: input.accountId,
      quotaVersion: quota.version,
      keyId: input.keyId,
      leftover: 0,
      units: 0,
      want,
      grantedAt: now,
      size: 0,
      grant: undefined as unknown as Grant,
    };
    placeholder.units = 0;
    const stub = this.limiter(input.accountId);
    if (!previous) {
      quota.keys++;
      this.quotas.set(input.accountId, quota);
    }
    const inflight = (async () => {
      try {
        await pendingReturn;
        const quotaVersion = quota.version;
        const grant = await stub.acquire({
          leaseId,
          keyId: input.keyId,
          want,
          account: input.account,
          key: input.key,
          returned,
        });
        if (returned && returned.units > grant.granted && grant.quotaRemaining > 0)
          this.quotaReturned(input.accountId);
        const lease: Lease = {
          leaseId,
          accountId: input.accountId,
          quotaVersion,
          keyId: input.keyId,
          leftover: 0,
          units: grant.granted,
          want,
          grantedAt: this.clock(),
          size: grant.granted,
          grant,
        };
        if (this.leases.get(input.keyId) !== placeholder) {
          const recovery = this.settle(lease);
          if (defer) defer(recovery);
          else await recovery;
          return;
        }
        if (placeholder.outdated && isCapacityDenial(grant.deny?.code)) {
          this.forget(input.keyId);
          return;
        }
        this.leases.delete(input.keyId);
        this.leases.set(input.keyId, lease);
        this.trim(defer);
        if (defer && grant.granted > 0) defer(this.returnOnExpiry(input, lease));
      } catch (error) {
        if (this.leases.get(input.keyId) === placeholder) this.forget(input.keyId);
        if (returned) {
          const recovery = this.returnUnused(stub, input, returned);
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

  private async returnOnExpiry(input: AdmissionInput, lease: Lease): Promise<void> {
    do {
      await this.sleep(Math.max(0, lease.grant.expiresAt - this.clock()));
    } while (this.clock() < lease.grant.expiresAt);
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
      ...(deny
        ? {
            deny: {
              code: deny.code,
              retryAfterMs: Math.max(0, lease.grantedAt + deny.retryAfterMs - this.clock()),
            },
          }
        : {}),
      requestsPerMinute: grant.requestsPerMinute,
      rateRemaining: grant.rateRemaining + lease.units,
      rateResetsAt: grant.windowStart + 60_000,
      monthlyQuota: grant.monthlyQuota,
      quotaRemaining: grant.quotaRemaining + lease.units,
      quotaResetsAt: grant.quotaResetsAt,
      refilled,
    };
  }
}
