import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Admission } from "../src/admission";
import type { AccountLimiter, AcquireRequest } from "../src/limiter";

const T0 = Date.UTC(2026, 11, 15, 12, 0, 5);

async function setup(limits = { requestsPerMinute: 6_000, monthlyQuota: 1_000_000 }) {
  const accountId = `acct-adm-${crypto.randomUUID()}`;
  const stub = env.LIMITER.get(env.LIMITER.idFromName(accountId));
  let now = T0;
  await runInDurableObject(stub, (instance: AccountLimiter) => {
    instance.clock = () => now;
  });
  await stub.configure(limits, "active");
  const calls: AcquireRequest[] = [];
  const lookup = () => ({
    acquire: (request: AcquireRequest) => {
      calls.push(request);
      return stub.acquire(request);
    },
  });
  const isolate = () => new Admission(lookup as never, () => now);
  return {
    stub,
    calls,
    isolate,
    input: { accountId, keyId: "key-a", limits, status: "active" as const },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("Admission (per-isolate leases)", () => {
  it("serves repeat traffic from memory: slow start, then almost no limiter calls", async () => {
    const { calls, isolate, input } = await setup();
    const admission = isolate();
    let refills = 0;
    for (let i = 0; i < 1_000; i++) {
      const result = await admission.admit(input);
      expect(result.allowed).toBe(true);
      if (result.refilled) refills++;
    }
    // 1, 2, 4, ... 100 units per lease: about 16 calls for 1000 requests (98%+ from memory).
    expect(calls.length).toBe(refills);
    expect(refills).toBeLessThanOrEqual(20);
    expect(calls.map((c) => c.want).slice(0, 4)).toEqual([1, 2, 4, 8]);
  });

  it("shrinks the lease and returns leftovers when traffic slows", async () => {
    const { calls, isolate, input, advance, stub } = await setup();
    const admission = isolate();
    for (let i = 0; i < 64; i++) await admission.admit(input);
    const before = calls.length;
    const lastWant = calls[before - 1].want;
    advance(11_000); // lease expired with units left
    await admission.admit(input);
    const refill = calls[before];
    expect(refill.want).toBe(Math.ceil(lastWant / 2));
    expect(refill.returned?.units).toBeGreaterThan(0);
    const usage = await stub.usage(input.limits, "active");
    // Exactly what was served plus what the current lease holds: nothing lost.
    expect(usage.used).toBe(65 + (refill.want - 1));
  });

  it("caches a deny until its retry time without asking the limiter again", async () => {
    const { calls, isolate, input, advance } = await setup({ requestsPerMinute: 3, monthlyQuota: 1_000 });
    const admission = isolate();
    const results = [];
    for (let i = 0; i < 10; i++) results.push(await admission.admit(input));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
    const denied = results[9];
    expect(denied.deny?.code).toBe("rate_limited");
    expect(denied.deny?.retryAfterMs).toBe(55_000);
    const callsAtDeny = calls.length;
    for (let i = 0; i < 20; i++) await admission.admit(input);
    expect(calls.length).toBe(callsAtDeny);
    advance(55_000);
    expect((await admission.admit(input)).allowed).toBe(true);
  });

  it("re-asks the limiter about a quota deny only after the lease expires", async () => {
    const { calls, isolate, input, advance } = await setup({ requestsPerMinute: 1_000, monthlyQuota: 2 });
    const admission = isolate();
    await admission.admit(input);
    await admission.admit(input);
    const denied = await admission.admit(input);
    expect(denied.deny?.code).toBe("quota_exceeded");
    const n = calls.length;
    await admission.admit(input);
    expect(calls.length).toBe(n);
    advance(10_001);
    expect((await admission.admit(input)).deny?.code).toBe("quota_exceeded");
    expect(calls.length).toBe(n + 1);
  });

  it("holds a revoked-key deny locally for the lease lifetime", async () => {
    const { isolate, input, stub, advance, calls } = await setup();
    const admission = isolate();
    await admission.admit(input);
    await stub.revokeKey(input.keyId);
    advance(10_001);
    const result = await admission.admit(input);
    expect(result).toMatchObject({ allowed: false, deny: { code: "key_revoked" } });
    const n = calls.length;
    expect((await admission.admit(input)).deny?.code).toBe("key_revoked");
    expect(calls.length).toBe(n);
  });

  it("forget drops the local lease", async () => {
    const { isolate, input, calls } = await setup();
    const admission = isolate();
    await admission.admit(input);
    admission.forget(input.keyId);
    await admission.admit(input);
    expect(calls).toHaveLength(2);
  });

  it("propagates limiter failures to every waiting request and recovers", async () => {
    let fail = true;
    const admission = new Admission(() => ({
      acquire: async () => {
        await new Promise((r) => setTimeout(r, 5));
        if (fail) throw new Error("limiter down");
        return { granted: 5, expiresAt: Date.now() + 10_000, windowStart: 0, period: "2026-12", requestsPerMinute: 60, rateRemaining: 55, monthlyQuota: 100, quotaRemaining: 95, quotaResetsAt: Date.now() + 1e6 };
      },
    }) as never);
    const input = { accountId: "a", keyId: "k", limits: { requestsPerMinute: 60, monthlyQuota: 100 }, status: "active" as const };
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => admission.admit(input)));
    expect(outcomes.every((o) => o.status === "rejected")).toBe(true);
    fail = false;
    expect((await admission.admit(input)).allowed).toBe(true);
  });

  it("gives up with a rate limit after too many lost races", async () => {
    // A limiter that always grants one unit someone else takes first can only be simulated by
    // a grant that is already empty: the loop must stop instead of spinning.
    const admission = new Admission(() => ({
      acquire: async () => ({ granted: 0, expiresAt: Date.now() + 10_000, windowStart: 0, period: "2026-12", requestsPerMinute: 60, rateRemaining: 0, monthlyQuota: 100, quotaRemaining: 50, quotaResetsAt: Date.now() + 1e6 }),
    }) as never);
    await expect(admission.admit({ accountId: "a", keyId: "k", limits: { requestsPerMinute: 60, monthlyQuota: 100 }, status: "active" })).rejects.toMatchObject({
      status: 503,
      code: "limiter_contention",
      headers: { "Retry-After": "1" },
    });
  });

  it("bounds the number of keys it tracks", async () => {
    const { calls, input, stub } = await setup();
    const admission = new Admission(() => ({ acquire: (r: AcquireRequest) => { calls.push(r); return stub.acquire(r); } }) as never, () => T0, 2);
    for (const keyId of ["a", "b", "c", "a"]) await admission.admit({ ...input, keyId });
    // "a" was evicted when "c" arrived, so its second request needed a new lease.
    expect(calls.map((c) => c.keyId)).toEqual(["a", "b", "c", "a"]);
  });

  describe("concurrent bursts never exceed the quota", () => {
    it("one isolate, 500 parallel requests, quota 137", async () => {
      const { isolate, input, stub } = await setup({ requestsPerMinute: 100_000, monthlyQuota: 137 });
      const admission = isolate();
      const results = await Promise.all(Array.from({ length: 500 }, () => admission.admit(input)));
      const allowed = results.filter((r) => r.allowed).length;
      expect(allowed).toBe(137);
      expect(results.filter((r) => r.deny?.code === "quota_exceeded").length).toBe(500 - 137);
      expect((await stub.usage(input.limits, "active")).used).toBe(137);
    });

    it("20 isolates x 3 keys, 1200 parallel requests, quota 250", async () => {
      const { isolate, input, stub } = await setup({ requestsPerMinute: 100_000, monthlyQuota: 250 });
      const isolates = Array.from({ length: 20 }, isolate);
      const requests = [];
      for (let i = 0; i < 1_200; i++) {
        requests.push(isolates[i % 20].admit({ ...input, keyId: `key-${i % 3}` }));
      }
      const results = await Promise.all(requests);
      const allowed = results.filter((r) => r.allowed).length;
      // The hard invariant: never more than the quota served. The limiter has handed out
      // exactly the quota; a few units can sit unspent in leases of isolates whose burst ended
      // (they go back on that isolate's next acquire), so served may be slightly below it.
      expect(allowed).toBeLessThanOrEqual(250);
      expect((await stub.usage(input.limits, "active")).used).toBe(250);
      expect(allowed).toBeGreaterThanOrEqual(225);
    });

    it("per-key rate limit holds across isolates", async () => {
      const { isolate, input } = await setup({ requestsPerMinute: 40, monthlyQuota: 1_000_000 });
      const isolates = Array.from({ length: 8 }, isolate);
      const results = await Promise.all(Array.from({ length: 400 }, (_, i) => isolates[i % 8].admit(input)));
      expect(results.filter((r) => r.allowed).length).toBe(40);
      for (const denied of results.filter((r) => !r.allowed)) {
        expect(denied.deny?.code).toBe("rate_limited");
        expect(denied.deny?.retryAfterMs).toBeGreaterThan(0);
      }
    });
  });
});
