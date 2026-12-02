import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LEASE_TTL_MS, monthEnd, monthPeriod, type AccountLimiter, type AcquireRequest } from "../src/limiter";

const limits = { requestsPerMinute: 100, monthlyQuota: 1_000 };
let counter = 0;
function freshLimiter() {
  return env.LIMITER.get(env.LIMITER.idFromName(`limiter-test-${counter++}-${crypto.randomUUID()}`));
}
function req(overrides: Partial<AcquireRequest> = {}): AcquireRequest {
  return { leaseId: crypto.randomUUID(), keyId: "k1", want: 10, limitsHint: limits, statusHint: "active", ...overrides };
}
// Fixed time in the middle of a minute and a month, so windows do not roll during a test.
const T0 = Date.UTC(2026, 11, 15, 12, 0, 30);
async function atTime(stub: DurableObjectStub<AccountLimiter>, now: number) {
  await runInDurableObject(stub, (instance: AccountLimiter) => {
    instance.clock = () => now;
  });
}

describe("AccountLimiter", () => {
  it("grants what was asked, capped at a quarter of what remains, and counts it", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const grant = await stub.acquire(req({ want: 10 }));
    expect(grant).toMatchObject({ granted: 10, rateRemaining: 90, quotaRemaining: 990, period: "2026-12" });
    expect(grant.expiresAt).toBe(T0 + LEASE_TTL_MS);
    const big = await stub.acquire(req({ want: 1_000 }));
    expect(big.granted).toBe(Math.ceil(90 / 4));
  });

  it("is idempotent per lease id", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const request = req({ want: 5 });
    const first = await stub.acquire(request);
    const retry = await stub.acquire(request);
    expect(retry).toEqual(first);
    expect((await stub.usage(limits, "active")).used).toBe(5);
  });

  it("never grants past the per-minute rate and tells when to retry", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    let total = 0;
    for (let i = 0; i < 50; i++) total += (await stub.acquire(req({ want: 100 }))).granted;
    expect(total).toBe(100);
    const denied = await stub.acquire(req());
    expect(denied.granted).toBe(0);
    expect(denied.deny).toEqual({ code: "rate_limited", retryAfterMs: 30_000 });
    // Other keys have their own window.
    expect((await stub.acquire(req({ keyId: "k2", want: 1 }))).granted).toBe(1);
    // The next minute opens a new window.
    await atTime(stub, T0 + 30_000);
    expect((await stub.acquire(req({ want: 1 }))).granted).toBe(1);
  });

  it("never grants past the monthly quota and resets at the month boundary", async () => {
    const stub = freshLimiter();
    await stub.configure({ requestsPerMinute: 10_000, monthlyQuota: 30 }, "active");
    await atTime(stub, T0);
    let total = 0;
    for (let i = 0; i < 40; i++) total += (await stub.acquire(req({ want: 100 }))).granted;
    expect(total).toBe(30);
    const denied = await stub.acquire(req());
    expect(denied.deny).toEqual({ code: "quota_exceeded", retryAfterMs: monthEnd(T0) - T0 });
    await atTime(stub, monthEnd(T0) + 1_000);
    const next = await stub.acquire(req({ want: 1 }));
    expect(next).toMatchObject({ granted: 1, period: "2027-01" });
  });

  it("takes returned units back into the window and the month they came from", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    const first = await stub.acquire(req({ want: 10 }));
    const second = await stub.acquire(req({ want: 1, returned: { units: 7, period: first.period, windowStart: first.windowStart } }));
    expect(second.rateRemaining).toBe(100 - 10 + 7 - 1);
    expect(second.quotaRemaining).toBe(1_000 - 10 + 7 - 1);
    // Units from an old window only go back to the month.
    await atTime(stub, T0 + 60_000);
    const third = await stub.acquire(req({ want: 1, returned: { units: 1, period: first.period, windowStart: first.windowStart } }));
    expect(third.rateRemaining).toBe(99);
    expect(third.quotaRemaining).toBe(1_000 - 4 + 1 - 1);
  });

  it("ignores returns from another month", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    await stub.acquire(req({ want: 5 }));
    const grant = await stub.acquire(req({ want: 1, returned: { units: 5, period: "2026-11", windowStart: 0 } }));
    expect(grant.quotaRemaining).toBe(1_000 - 6);
  });

  it("denies revoked keys and suspended accounts", async () => {
    const stub = freshLimiter();
    await stub.revokeKey("k1");
    expect((await stub.acquire(req())).deny?.code).toBe("key_revoked");
    expect((await stub.acquire(req({ keyId: "k2" }))).granted).toBeGreaterThan(0);
    await stub.configure(limits, "suspended");
    expect((await stub.acquire(req({ keyId: "k2" }))).deny?.code).toBe("account_suspended");
  });

  it("prefers configured limits over the caller's hint", async () => {
    const stub = freshLimiter();
    await stub.configure({ requestsPerMinute: 2, monthlyQuota: 1_000 }, "active");
    await atTime(stub, T0);
    let total = 0;
    for (let i = 0; i < 5; i++) total += (await stub.acquire(req({ want: 10 }))).granted;
    expect(total).toBe(2);
  });

  it("keeps counts across a restart of the object", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    await stub.acquire(req({ want: 10 }));
    await stub.revokeKey("gone");
    await stub.configure(limits, "active");
    // Read persisted storage the way a fresh instance would.
    const stored = await runInDurableObject(stub, async (_instance: AccountLimiter, state) => ({
      month: await state.storage.get("month"),
      window: await state.storage.get("w:k1"),
      revoked: await state.storage.get("revoked"),
    }));
    expect(stored.month).toEqual({ period: monthPeriod(T0), used: 10 });
    expect(stored.window).toMatchObject({ used: 10 });
    expect(stored.revoked).toEqual(["gone"]);
  });

  it("restores counters, windows, revocations and config in a new instance", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    await stub.configure({ requestsPerMinute: 50, monthlyQuota: 500 }, "active");
    await stub.acquire(req({ want: 10 }));
    await stub.revokeKey("gone");
    const restored = await runInDurableObject(stub, async (_instance: AccountLimiter, state) => {
      const { AccountLimiter: Limiter } = await import("../src/limiter");
      const fresh = new Limiter(state, {});
      await fresh.restore();
      fresh.clock = () => T0 + 1_000;
      return {
        next: await fresh.acquire(req({ want: 1 })),
        revoked: await fresh.acquire(req({ keyId: "gone" })),
      };
    });
    expect(restored.next).toMatchObject({ granted: 1, rateRemaining: 50 - 11, quotaRemaining: 500 - 11 });
    expect(restored.revoked.deny?.code).toBe("key_revoked");
  });

  it("remembers a bounded number of lease ids", async () => {
    const stub = freshLimiter();
    await stub.configure({ requestsPerMinute: 100_000, monthlyQuota: 100_000 }, "active");
    await atTime(stub, T0);
    const first = req({ want: 1 });
    await stub.acquire(first);
    for (let i = 0; i < 512; i++) await stub.acquire(req({ want: 1 }));
    // The first lease id was forgotten, so a replay is a new grant (callers only retry within seconds).
    const replay = await stub.acquire(first);
    expect(replay.quotaRemaining).toBe(100_000 - 514);
  });

  it("rate limits usage reads separately and never spends quota on them", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    for (let i = 0; i < 120; i++) expect((await stub.usage(limits, "active")).limited).toBeUndefined();
    const limited = await stub.usage(limits, "active");
    expect(limited.limited).toEqual({ retryAfterMs: 30_000 });
    expect(limited.used).toBe(0);
  });

  it("prunes stale windows once many keys were seen", async () => {
    const stub = freshLimiter();
    await atTime(stub, T0);
    for (let i = 0; i < 70; i++) await stub.acquire(req({ keyId: `key-${i}`, want: 1 }));
    await atTime(stub, T0 + 60_000);
    await stub.acquire(req({ keyId: "fresh", want: 1 }));
    const remaining = await runInDurableObject(stub, async (_i: AccountLimiter, state) => (await state.storage.list({ prefix: "w:" })).size);
    expect(remaining).toBeLessThanOrEqual(2);
  });
});
