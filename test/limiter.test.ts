import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LEASE_TTL_MS, monthEnd, monthPeriod, type AccountLimiter, type AccountState, type AcquireRequest } from "../src/limiter";

const limits = { requestsPerMinute: 100, monthlyQuota: 1_000 };
const state = (overrides: Partial<AccountState> = {}): AccountState => ({ limits, status: "active", revision: 1, ...overrides });
const liveKey = { revoked: false, expiresAt: null };

function freshLimiter() {
  return env.LIMITER.get(env.LIMITER.idFromName(`limiter-test-${crypto.randomUUID()}`));
}
function req(overrides: Partial<AcquireRequest> = {}): AcquireRequest {
  return { leaseId: crypto.randomUUID(), keyId: "k1", want: 10, account: state(), key: liveKey, ...overrides };
}
// Fixed time in the middle of a minute and a month, so windows do not roll during a test.
const T0 = Date.UTC(2026, 11, 15, 12, 0, 30);
async function atTime(stub: DurableObjectStub<AccountLimiter>, now: number) {
  await runInDurableObject(stub, (instance: AccountLimiter) => {
    instance.clock = () => now;
  });
}

/** Units the limiter counts against the cap: spent plus still-returnable. */
async function counted(stub: DurableObjectStub<AccountLimiter>): Promise<number> {
  const snap = await stub.usage("k1", state(), liveKey);
  return snap.used + snap.reserved;
}

describe("AccountLimiter", () => {
  it("grants what was asked, capped at an eighth of what remains, and counts it", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const grant = await stub.acquire(req({ want: 10 }));
    expect(grant).toMatchObject({ granted: 10, rateRemaining: 90, quotaRemaining: 990, period: "2026-12" });
    expect(grant.expiresAt).toBe(T0 + LEASE_TTL_MS);
    const big = await stub.acquire(req({ want: 1_000 }));
    expect(big.granted).toBe(Math.ceil(90 / 8));
  });

  it("sanitises want: non-integers and non-positive values ask for one unit", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    for (const want of [Number.NaN, -5, 0, 2.5, Number.POSITIVE_INFINITY]) {
      expect((await stub.acquire(req({ want }))).granted).toBe(1);
    }
  });

  it("is idempotent per lease id, also after a restart", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const request = req({ want: 5 });
    const first = await stub.acquire(request);
    expect(await stub.acquire(request)).toEqual(first);
    const replay = await runInDurableObject(stub, async (_i: AccountLimiter, durable) => {
      const { AccountLimiter: Limiter } = await import("../src/limiter");
      const fresh = new Limiter(durable, {});
      await fresh.restore();
      fresh.clock = () => T0;
      return fresh.acquire(request);
    });
    expect(replay).toEqual(first);
    expect(await counted(stub)).toBe(5);
  });

  it("never grants past the per-minute rate and tells when to retry", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    let total = 0;
    for (let i = 0; i < 80; i++) total += (await stub.acquire(req({ want: 100 }))).granted;
    expect(total).toBe(100);
    const denied = await stub.acquire(req());
    expect(denied.granted).toBe(0);
    expect(denied.deny).toEqual({ code: "rate_limited", retryAfterMs: 30_000 });
    expect((await stub.acquire(req({ keyId: "k2", want: 1 }))).granted).toBe(1);
    await atTime(stub, T0 + 30_000);
    expect((await stub.acquire(req({ want: 1 }))).granted).toBe(1);
  });

  it("never grants past the monthly quota and resets at the month boundary", async () => {
    const stub = freshLimiter();
    const tight = state({ limits: { requestsPerMinute: 10_000, monthlyQuota: 30 } });
    await atTime(stub, T0);
    let total = 0;
    for (let i = 0; i < 60; i++) total += (await stub.acquire(req({ want: 100, account: tight }))).granted;
    expect(total).toBe(30);
    const denied = await stub.acquire(req({ account: tight }));
    expect(denied.deny).toEqual({ code: "quota_exceeded", retryAfterMs: monthEnd(T0) - T0 });
    await atTime(stub, monthEnd(T0) + 1_000);
    expect(await stub.acquire(req({ want: 1, account: tight }))).toMatchObject({ granted: 1, period: "2027-01" });
  });

  describe("returns", () => {
    it("credits unused units once, to the lease's window and month", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      const first = req({ want: 10 });
      await stub.acquire(first);
      const second = await stub.acquire(req({ want: 1, returned: { leaseId: first.leaseId, units: 7 } }));
      expect(second.rateRemaining).toBe(100 - 10 + 7 - 1);
      expect(second.quotaRemaining).toBe(1_000 - 10 + 7 - 1);
      // A replay of the same return is ignored, through acquire or returnUnits.
      const third = await stub.acquire(req({ want: 1, returned: { leaseId: first.leaseId, units: 7 } }));
      expect(third.quotaRemaining).toBe(second.quotaRemaining - 1);
      await stub.returnUnits("k1", { leaseId: first.leaseId, units: 7 });
      expect(await counted(stub)).toBe(10 - 7 + 1 + 1);
    });

    it("ignores returns for unknown leases, other keys, more units than granted, or bad numbers", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      const lease = req({ want: 4 });
      await stub.acquire(lease);
      await stub.returnUnits("k1", { leaseId: crypto.randomUUID(), units: 4 });
      await stub.returnUnits("k2", { leaseId: lease.leaseId, units: 4 });
      expect(await counted(stub)).toBe(4);
      await stub.returnUnits("k1", { leaseId: lease.leaseId, units: 1_000 });
      expect(await counted(stub)).toBe(0);

      const other = req({ want: 4 });
      await stub.acquire(other);
      await stub.returnUnits("k1", { leaseId: other.leaseId, units: Number.NaN });
      expect(await counted(stub)).toBe(4);
      // The NaN return used up the lease's one return.
      await stub.returnUnits("k1", { leaseId: other.leaseId, units: 4 });
      expect(await counted(stub)).toBe(4);
    });

    it("credits only the month when the lease's window has passed, and nothing from an old month", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      const lease = req({ want: 5 });
      await stub.acquire(lease);
      await atTime(stub, T0 + 60_000);
      const next = await stub.acquire(req({ want: 1, returned: { leaseId: lease.leaseId, units: 5 } }));
      expect(next.rateRemaining).toBe(99);
      expect(next.quotaRemaining).toBe(1_000 - 1);

      const monthly = freshLimiter();
      await atTime(monthly, monthEnd(T0) - 1_000);
      const late = req({ want: 5 });
      await monthly.acquire(late);
      await atTime(monthly, monthEnd(T0) + 1_000);
      const after = await monthly.acquire(req({ want: 1, returned: { leaseId: late.leaseId, units: 5 } }));
      expect(after.quotaRemaining).toBe(1_000 - 1);
    });
  });

  describe("account state", () => {
    it("adopts the newest revision from configure or a hint, never an older one", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      await stub.configure(state({ limits: { requestsPerMinute: 2, monthlyQuota: 1_000 }, revision: 5 }));
      // An older hint (a stale D1 read) does not undo revision 5.
      let total = 0;
      for (let i = 0; i < 5; i++) total += (await stub.acquire(req({ want: 10, account: state({ revision: 4 }) }))).granted;
      expect(total).toBe(2);
      // An older configure is ignored too.
      await stub.configure(state({ revision: 3, status: "suspended" }));
      expect((await stub.acquire(req({ keyId: "k2", account: state({ revision: 4 }) }))).deny).toBeUndefined();
      // A newer hint heals a lost configure.
      expect((await stub.acquire(req({ keyId: "k3", account: state({ revision: 6, status: "suspended" }) }))).deny?.code).toBe("account_suspended");
    });

    it("ends keys at revocation or at the end of a rotation grace", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      await stub.endKeyAt("k1", T0, "key_revoked");
      expect((await stub.acquire(req())).deny?.code).toBe("key_revoked");
      await stub.endKeyAt("k2", T0 + 3_000, "key_expired");
      const lease = await stub.acquire(req({ keyId: "k2" }));
      // The lease cannot outlive the key.
      expect(lease.expiresAt).toBe(T0 + 3_000);
      await atTime(stub, T0 + 3_000);
      expect((await stub.acquire(req({ keyId: "k2" }))).deny?.code).toBe("key_expired");
      // A hint carries a rotation deadline that never reached the limiter.
      expect((await stub.acquire(req({ keyId: "k3", key: { revoked: false, expiresAt: T0 } }))).deny?.code).toBe("key_expired");
      expect((await stub.acquire(req({ keyId: "k4", key: { revoked: true, expiresAt: null } }))).deny?.code).toBe("key_revoked");
      // A later end never extends an earlier one.
      await stub.endKeyAt("k1", T0 + 999_999, "key_expired");
      expect((await stub.acquire(req())).deny?.code).toBe("key_revoked");
    });

    it("prunes key ends an hour after they pass", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      await stub.endKeyAt("old", T0, "key_revoked");
      await atTime(stub, T0 + 3_600_001);
      await stub.endKeyAt("new", T0 + 3_600_001, "key_revoked");
      const names = await runInDurableObject(stub, async (_i: AccountLimiter, durable) => [...(await durable.storage.list({ prefix: "k:" })).keys()]);
      expect(names).toEqual(["k:new"]);
    });
  });

  it("prunes passed key ends during acquire once many keys have ended", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    for (let i = 0; i < 64; i++) await stub.endKeyAt(`k-${i}`, T0, "key_revoked");
    await atTime(stub, T0 + 3_600_001);
    await stub.acquire(req({ keyId: "live" }));
    const left = await runInDurableObject(stub, async (_i: AccountLimiter, durable) => (await durable.storage.list({ prefix: "k:" })).size);
    expect(left).toBe(0);
  });

  it("restores counters, windows, key ends, ledger and config in a new instance", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    await stub.configure(state({ limits: { requestsPerMinute: 50, monthlyQuota: 500 }, revision: 2 }));
    const lease = req({ want: 10 });
    await stub.acquire(lease);
    await stub.endKeyAt("gone", T0, "key_revoked");
    const restored = await runInDurableObject(stub, async (_instance: AccountLimiter, durable) => {
      const { AccountLimiter: Limiter } = await import("../src/limiter");
      const fresh = new Limiter(durable, {});
      await fresh.restore();
      fresh.clock = () => T0 + 1_000;
      return {
        next: await fresh.acquire(req({ want: 1, returned: { leaseId: lease.leaseId, units: 2 } })),
        revoked: await fresh.acquire(req({ keyId: "gone" })),
      };
    });
    // The first grant was capped at ceil(50 / 8) = 7 units.
    expect(restored.next).toMatchObject({ granted: 1, rateRemaining: 50 - 7 + 2 - 1, quotaRemaining: 500 - 7 + 2 - 1 });
    expect(restored.revoked.deny?.code).toBe("key_revoked");
  });

  it("keeps a bounded, pruned lease ledger", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const big = state({ limits: { requestsPerMinute: 100_000, monthlyQuota: 100_000 } });
    for (let i = 0; i < 20; i++) await stub.acquire(req({ want: 1, account: big }));
    await atTime(stub, T0 + LEASE_TTL_MS + 120_001);
    await stub.acquire(req({ want: 1, account: big }));
    const size = await runInDurableObject(stub, async (_i: AccountLimiter, durable) => (await durable.storage.list({ prefix: "l:" })).size);
    expect(size).toBe(1);
  });

  it("under ledger pressure drops settled leases before unsettled ones", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const big = state({ limits: { requestsPerMinute: 1_000_000, monthlyQuota: 1_000_000 } });
    const kept = await runInDurableObject(stub, async (instance: AccountLimiter, durable) => {
      const first = req({ want: 2, account: big });
      await instance.acquire(first);
      const settled: string[] = [];
      for (let i = 0; i < 4_095; i++) {
        const lease = req({ want: 1, account: big });
        await instance.acquire(lease);
        if (i < 5) settled.push(lease.leaseId);
      }
      for (const leaseId of settled) await instance.returnUnits("k1", { leaseId, units: 1 });
      for (let i = 0; i < 5; i++) await instance.acquire(req({ want: 1, account: big }));
      return {
        firstKept: (await durable.storage.get(`l:${first.leaseId}`)) !== undefined,
        settledKept: (await Promise.all(settled.map((id) => durable.storage.get(`l:${id}`)))).filter(Boolean).length,
      };
    });
    expect(kept).toEqual({ firstKept: true, settledKept: 0 });
  });

  it("reports units still reserved in live leases", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const lease = req({ want: 8 });
    await stub.acquire(lease);
    expect(await stub.usage("k1", state(), liveKey)).toMatchObject({ used: 0, reserved: 8, quotaRemaining: 992 });
    await stub.returnUnits("k1", { leaseId: lease.leaseId, units: 5 });
    expect(await stub.usage("k1", state(), liveKey)).toMatchObject({ used: 3, reserved: 0, quotaRemaining: 997 });
    await stub.acquire(req({ want: 2 }));
    expect(await stub.usage("k1", state(), liveKey)).toMatchObject({ used: 3, reserved: 2, quotaRemaining: 995 });
    // Expired but unreturned: still returnable, so still reserved until it leaves the ledger.
    await atTime(stub, T0 + LEASE_TTL_MS);
    expect(await stub.usage("k1", state(), liveKey)).toMatchObject({ used: 3, reserved: 2, quotaRemaining: 995 });
    await atTime(stub, T0 + LEASE_TTL_MS + 120_001);
    // Reads never prune: the lost lease stays reserved until the next acquire drops it.
    expect(await stub.usage("k1", state(), liveKey)).toMatchObject({ used: 3, reserved: 2, quotaRemaining: 995 });
    await stub.acquire(req({ keyId: "k2", want: 1 }));
    expect(await stub.usage("k1", state(), liveKey)).toMatchObject({ used: 5, reserved: 1, quotaRemaining: 994 });
  });

  it("a usage read never changes what a later carried return credits", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const lease = req({ want: 9 });
    await stub.acquire(lease);
    await atTime(stub, T0 + LEASE_TTL_MS + 130_000);
    await stub.usage("k1", state(), liveKey);
    const next = await stub.acquire(req({ want: 1, returned: { leaseId: lease.leaseId, units: 5 } }));
    expect(next.quotaRemaining).toBe(1_000 - 9 + 5 - 1);
  });

  describe("usage never goes down", () => {
    type Snap = { used: number; reserved: number; monthlyQuota: number; quotaRemaining: number; period: string };
    async function reader(stub: DurableObjectStub<AccountLimiter>, account = state()) {
      let last = -1;
      let lastPeriod = "";
      return async (): Promise<Snap> => {
        const snap = await stub.usage("k1", account, liveKey);
        if (snap.period === lastPeriod) expect(snap.used).toBeGreaterThanOrEqual(last);
        expect(snap.used + snap.reserved).toBeLessThanOrEqual(snap.monthlyQuota);
        last = snap.used;
        lastPeriod = snap.period;
        return snap;
      };
    }

    it("holds across two isolates through lease expiry, a late forget-and-return and the ledger prune", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      const wide = state({ limits: { requestsPerMinute: 1_000, monthlyQuota: 1_000 } });
      const read = await reader(stub, wide);
      const a = req({ keyId: "k1", want: 20, account: wide });
      const b = req({ keyId: "k2", want: 10, account: wide });
      await stub.acquire(a);
      await stub.acquire(b);
      expect(await read()).toMatchObject({ used: 0, reserved: 30 });
      // Isolate B refills early and hands back 4 of its 10.
      await stub.returnUnits("k2", { leaseId: b.leaseId, units: 4 });
      expect(await read()).toMatchObject({ used: 6, reserved: 20 });
      // Both leases expire; isolate A forgets its key and returns 7 late, after expiry.
      await atTime(stub, T0 + LEASE_TTL_MS + 5_000);
      expect(await read()).toMatchObject({ used: 6, reserved: 20 });
      await stub.returnUnits("k1", { leaseId: a.leaseId, units: 7 });
      expect(await read()).toMatchObject({ used: 19, reserved: 0 });
      // A second return of the same lease credits nothing.
      await stub.returnUnits("k1", { leaseId: a.leaseId, units: 7 });
      expect(await read()).toMatchObject({ used: 19, reserved: 0 });
    });

    it("moves a lost lease into used once its ledger entry is gone, never out", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      const read = await reader(stub);
      await stub.acquire(req({ want: 9 }));
      expect(await read()).toMatchObject({ used: 0, reserved: 9 });
      await atTime(stub, T0 + LEASE_TTL_MS + 120_001);
      await stub.acquire(req({ keyId: "k2", want: 1 }));
      expect(await read()).toMatchObject({ used: 9, reserved: 1, quotaRemaining: 990 });
    });

    it("keeps the cap decision unchanged: used plus reserved is what admission counts", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      const small = state({ limits: { requestsPerMinute: 1_000, monthlyQuota: 10 } });
      const read = await reader(stub, small);
      const returned: Array<{ leaseId: string; units: number }> = [];
      let grantedTotal = 0;
      for (let i = 0; i < 12; i++) {
        const lease = req({ want: 4, account: small });
        const grant = await stub.acquire(lease);
        grantedTotal += grant.granted;
        if (grant.granted > 1 && i % 2 === 0) returned.push({ leaseId: lease.leaseId, units: 1 });
        const snap = await read();
        expect(snap.used + snap.reserved).toBe(snap.monthlyQuota - snap.quotaRemaining);
      }
      expect(grantedTotal).toBe(10);
      expect(await stub.acquire(req({ account: small }))).toMatchObject({ granted: 0, deny: { code: "quota_exceeded" } });
      expect(await read()).toMatchObject({ used: 0, reserved: 10, quotaRemaining: 0 });
      for (const unit of returned) await stub.returnUnits("k1", unit);
      await read();
    });

    it("resets at a month rollover and ignores a lease returned from the old month", async () => {
      const stub = freshLimiter();
      await atTime(stub, Date.UTC(2026, 11, 31, 23, 59, 55));
      const read = await reader(stub);
      const lease = req({ want: 10 });
      await stub.acquire(lease);
      await stub.returnUnits("k1", { leaseId: lease.leaseId, units: 3 });
      expect(await read()).toMatchObject({ period: "2026-12", used: 7, reserved: 0 });
      const open = req({ want: 5 });
      await stub.acquire(open);
      await atTime(stub, Date.UTC(2027, 0, 1, 0, 0, 5));
      expect(await read()).toMatchObject({ period: "2027-01", used: 0, reserved: 0, quotaRemaining: 1_000 });
      await stub.returnUnits("k1", { leaseId: open.leaseId, units: 5 });
      expect(await read()).toMatchObject({ period: "2027-01", used: 0, reserved: 0, quotaRemaining: 1_000 });
      await stub.acquire(req({ want: 6 }));
      expect(await read()).toMatchObject({ used: 0, reserved: 6 });
    });

    it("stays exact for an account at its limit", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      const tiny = state({ limits: { requestsPerMinute: 100, monthlyQuota: 1 } });
      const read = await reader(stub, tiny);
      const lease = req({ want: 1, account: tiny });
      expect((await stub.acquire(lease)).granted).toBe(1);
      expect(await read()).toMatchObject({ used: 0, reserved: 1, quotaRemaining: 0 });
      await atTime(stub, T0 + LEASE_TTL_MS);
      await stub.returnUnits("k1", { leaseId: lease.leaseId, units: 0 });
      expect(await read()).toMatchObject({ used: 1, reserved: 0, quotaRemaining: 0 });
      expect((await stub.acquire(req({ account: tiny }))).deny?.code).toBe("quota_exceeded");
      expect(await read()).toMatchObject({ used: 1, reserved: 0, quotaRemaining: 0 });
    });
  });

  it("deletes more than 128 stale entries in supported batches", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const big = state({ limits: { requestsPerMinute: 100_000, monthlyQuota: 100_000 } });
    const sizes = await runInDurableObject(stub, async (instance: AccountLimiter, durable) => {
      const calls: number[] = [];
      const original = durable.storage.delete.bind(durable.storage);
      (durable.storage as { delete: unknown }).delete = (keys: string | string[]) => {
        if (Array.isArray(keys)) calls.push(keys.length);
        return original(keys as string[]);
      };
      for (let i = 0; i < 300; i++) await instance.acquire(req({ want: 1, account: big }));
      instance.clock = () => T0 + LEASE_TTL_MS + 120_001;
      await instance.acquire(req({ want: 1, account: big }));
      return { calls, left: (await durable.storage.list({ prefix: "l:" })).size };
    });
    expect(Math.max(...sizes.calls)).toBeLessThanOrEqual(128);
    expect(sizes.left).toBe(1);
  });

  it("caps the ledger at 4096 entries even before they expire", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const big = state({ limits: { requestsPerMinute: 1_000_000, monthlyQuota: 1_000_000 } });
    await runInDurableObject(stub, async (instance: AccountLimiter) => {
      for (let i = 0; i < 4_100; i++) await instance.acquire(req({ want: 1, account: big }));
    });
    const size = await runInDurableObject(stub, async (_i: AccountLimiter, durable) => (await durable.storage.list({ prefix: "l:" })).size);
    expect(size).toBe(4_096);
  });

  describe("usage", () => {
    it("rate limits reads separately and never spends quota", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      for (let i = 0; i < 120; i++) expect((await stub.usage("k1", state(), liveKey)).limited).toBeUndefined();
      const limited = await stub.usage("k1", state(), liveKey);
      expect(limited.limited).toEqual({ retryAfterMs: 30_000 });
      expect(limited.used).toBe(0);
    });

    it("refuses ended keys and suspended accounts", async () => {
      const stub = freshLimiter();
      await atTime(stub, T0);
      await stub.endKeyAt("k1", T0, "key_revoked");
      expect((await stub.usage("k1", state(), liveKey)).denied).toBe("key_revoked");
      expect((await stub.usage("k2", state(), { revoked: false, expiresAt: T0 })).denied).toBe("key_expired");
      expect((await stub.usage("k3", state({ revision: 2, status: "suspended" }), liveKey)).denied).toBe("account_suspended");
    });
  });

  it("prunes stale windows once many keys were seen", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    for (let i = 0; i < 70; i++) await stub.acquire(req({ keyId: `key-${i}`, want: 1 }));
    await atTime(stub, T0 + 60_000);
    await stub.acquire(req({ keyId: "fresh", want: 1 }));
    const remaining = await runInDurableObject(stub, async (_i: AccountLimiter, durable) => (await durable.storage.list({ prefix: "w:" })).size);
    expect(remaining).toBeLessThanOrEqual(2);
  });

  it("formats periods in UTC", () => {
    expect(monthPeriod(Date.UTC(2026, 0, 31, 23, 59))).toBe("2026-01");
  });
});
