import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { Admission, type AdmissionInput } from "../src/admission";
import type { AccountLimiter, AcquireRequest, Grant, ReturnedUnits } from "../src/limiter";

const T0 = Date.UTC(2026, 11, 15, 12, 0, 5);

async function setup(limits = { requestsPerMinute: 6_000, monthlyQuota: 1_000_000 }) {
  const accountId = `acct-adm-${crypto.randomUUID()}`;
  const stub = env.LIMITER.get(env.LIMITER.idFromName(accountId));
  let now = T0;
  await runInDurableObject(stub, (instance: AccountLimiter) => {
    instance.clock = () => now;
  });
  const calls: AcquireRequest[] = [];
  const returns: ReturnedUnits[] = [];
  const lookup = () => ({
    acquire: (request: AcquireRequest) => {
      calls.push(request);
      return stub.acquire(request);
    },
    returnUnits: (keyId: string, returned: ReturnedUnits) => {
      returns.push(returned);
      return stub.returnUnits(keyId, returned);
    },
  });
  const input: AdmissionInput = {
    accountId,
    keyId: "key-a",
    account: { limits, status: "active", revision: 1 },
    key: { revoked: false, expiresAt: null },
  };
  const isolate = (options: ConstructorParameters<typeof Admission>[1] = {}) =>
    new Admission(lookup, { clock: () => now, ...options });
  const used = async () => {
    const snap = await stub.usage("probe", input.account, input.key);
    return snap.used + snap.reserved;
  };
  const snapshot = () => stub.usage("probe", input.account, input.key);
  return {
    stub,
    calls,
    returns,
    isolate,
    input,
    used,
    snapshot,
    advance: (ms: number) => (now += ms),
  };
}

function fakeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    granted: 5,
    expiresAt: Date.now() + 10_000,
    windowStart: 0,
    period: "2026-12",
    requestsPerMinute: 60,
    rateRemaining: 55,
    monthlyQuota: 100,
    quotaRemaining: 95,
    quotaResetsAt: Date.now() + 1e6,
    ...overrides,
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
    expect(calls.length).toBe(refills);
    expect(refills).toBeLessThanOrEqual(20);
    expect(calls.map((c) => c.want).slice(0, 4)).toEqual([1, 2, 4, 8]);
  });

  it("shrinks the lease and returns leftovers with the next refill, crediting them exactly", async () => {
    const { calls, isolate, input, advance, used } = await setup();
    const admission = isolate();
    for (let i = 0; i < 64; i++) await admission.admit(input);
    const before = calls.length;
    const last = calls[before - 1];
    advance(11_000);
    await admission.admit(input);
    const refill = calls[before];
    expect(refill.want).toBe(Math.ceil(last.want / 2));
    expect(refill.returned?.leaseId).toBe(last.leaseId);
    expect(refill.returned?.units).toBeGreaterThan(0);
    expect(await used()).toBe(65 + (refill.want - 1));
  });

  it.each([
    { received: false, deferred: false },
    { received: true, deferred: true },
  ])(
    "returns leftovers when a refill fails (received: $received, deferred: $deferred)",
    async ({ received, deferred }) => {
      const { stub, input, used, advance } = await setup();
      const recovery: Promise<unknown>[] = [];
      const defer = deferred ? (work: Promise<unknown>) => recovery.push(work) : undefined;
      const returnStarted = Promise.withResolvers<void>();
      const releaseReturn = Promise.withResolvers<void>();
      let now = T0;
      let refillGrant = 0;
      const admission = new Admission(
        () =>
          ({
            acquire: async (request: AcquireRequest) => {
              if (!request.returned) return stub.acquire(request);
              if (received) refillGrant = (await stub.acquire(request)).granted;
              throw new Error("refill failed");
            },
            returnUnits: async (keyId: string, returned: ReturnedUnits) => {
              returnStarted.resolve();
              await releaseReturn.promise;
              await stub.returnUnits(keyId, returned);
            },
          }) as never,
        { clock: () => now },
      );

      await admission.admit(input);
      await admission.admit(input);
      expect(await used()).toBe(3);

      now = advance(11_000);
      const failure = expect(admission.admit(input, defer)).rejects.toThrow("refill failed");
      await returnStarted.promise;
      try {
        const state = await Promise.race([
          failure.then(() => "rejected"),
          new Promise((resolve) => setTimeout(() => resolve("pending"), 0)),
        ]);
        expect(state).toBe(deferred ? "rejected" : "pending");
      } finally {
        releaseReturn.resolve();
      }
      await failure;
      expect(recovery).toHaveLength(deferred ? 1 : 0);
      await Promise.all(recovery);
      expect(await used()).toBe(2 + refillGrant);
    },
  );

  it.each([false, true])(
    "returns a forgotten refill exactly once and keeps its replacement (deferred: %s)",
    async (deferred) => {
      const limits = { requestsPerMinute: 60, monthlyQuota: 100 };
      const { stub, input, used, isolate, advance } = await setup(limits);
      const oldGrant = Promise.withResolvers<string>();
      const releaseOldGrant = Promise.withResolvers<void>();
      const acquire = vi
        .fn<(request: AcquireRequest) => Promise<Grant>>((request) => stub.acquire(request))
        .mockImplementationOnce(async (request) => {
          const grant = await stub.acquire(request);
          oldGrant.resolve(request.leaseId);
          await releaseOldGrant.promise;
          return grant;
        });
      const returnUnits = vi.fn((keyId: string, returned: ReturnedUnits) =>
        stub.returnUnits(keyId, returned),
      );
      const wakes: (() => void)[] = [];
      const work: Promise<unknown>[] = [];
      let now = T0;
      const admission = new Admission(() => ({ acquire, returnUnits }) as never, {
        clock: () => now,
        sleep: () => new Promise<void>((resolve) => wakes.push(resolve)),
      });
      const defer = deferred ? (task: Promise<unknown>) => work.push(task) : undefined;

      const first = admission.admit(input, defer);
      const oldLeaseId = await oldGrant.promise;
      admission.forget(input.keyId, defer);
      const updated = { ...input, account: { ...input.account, revision: 2 } };
      expect(await admission.admit(updated, defer)).toMatchObject({
        allowed: true,
        accountRevision: 2,
      });
      expect(await used()).toBe(3);

      releaseOldGrant.resolve();
      expect(await first).toMatchObject({ allowed: true, accountRevision: 2 });
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(wakes).toHaveLength(deferred ? 1 : 0);
      now = advance(10_000);
      wakes.forEach((wake) => wake());
      await Promise.all(work);
      expect(returnUnits.mock.calls).toEqual([[input.keyId, { leaseId: oldLeaseId, units: 1 }]]);
      expect(await used()).toBe(2);
      expect(await isolate().admit(updated)).toMatchObject({
        allowed: true,
        rateRemaining: limits.requestsPerMinute - 3,
        quotaRemaining: limits.monthlyQuota - 3,
      });
    },
  );

  it("keeps a replacement refill in flight when the forgotten refill fails", async () => {
    const { input } = await setup();
    const forgotten = Promise.withResolvers<Grant>();
    const replacement = Promise.withResolvers<Grant>();
    const acquire = vi
      .fn(async () => fakeGrant())
      .mockReturnValueOnce(forgotten.promise)
      .mockReturnValueOnce(replacement.promise);
    const admission = new Admission(() => ({ acquire, returnUnits: async () => {} }) as never);

    const failed = expect(admission.admit(input)).rejects.toThrow("refill failed");
    admission.forget(input.keyId);
    const next = admission.admit(input);
    forgotten.reject(new Error("refill failed"));
    await failed;

    const joined = admission.admit(input);
    replacement.resolve(fakeGrant());
    expect((await Promise.all([next, joined])).map((result) => result.allowed)).toEqual([
      true,
      true,
    ]);
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("returns leftovers at lease expiry through the deferred task", async () => {
    const { isolate, input, returns, used, advance } = await setup();
    const deferred: Promise<unknown>[] = [];
    let wake: () => void = () => {};
    const admission = isolate({ sleep: () => new Promise<void>((resolve) => (wake = resolve)) });
    await admission.admit(input, (work) => deferred.push(work));
    await admission.admit(input, (work) => deferred.push(work));
    expect(deferred.length).toBe(2);
    expect(await used()).toBe(3);
    advance(10_000);
    wake();
    await Promise.all(deferred.slice(-1));
    expect(returns).toHaveLength(1);
    expect(returns[0].units).toBe(1);
    expect(await used()).toBe(2);
  });

  it("forget and eviction hand unused units back, so usage converges to what was served", async () => {
    const { isolate, input, used, returns } = await setup();
    const deferred: Promise<unknown>[] = [];
    const defer = (work: Promise<unknown>) => deferred.push(work);
    const admission = isolate({ sleep: () => new Promise<void>(() => {}), maxTrackedKeys: 1 });
    for (let i = 0; i < 4; i++) await admission.admit(input, defer);
    expect(await used()).toBe(7);
    const settled: Promise<unknown>[] = [];
    admission.forget(input.keyId, (work) => settled.push(work));
    await Promise.all(settled);
    expect(await used()).toBe(4);
    await admission.admit(input, defer);
    await admission.admit(input, defer);
    const before = returns.length;
    await admission.admit({ ...input, keyId: "key-b" }, defer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(returns.length).toBe(before + 1);
    expect(await used()).toBe(4 + 2 + 1);
    expect(returns.length).toBe(2);
  });

  it.each([
    { served: 2, afterForget: { used: 1, reserved: 1, quotaRemaining: 98 } },
    { served: 3, afterForget: { used: 0, reserved: 3, quotaRemaining: 97 } },
  ])(
    "forget keeps exhausted leases reserved after $served requests",
    async ({ served, afterForget }) => {
      const { isolate, input, snapshot } = await setup({
        requestsPerMinute: 60,
        monthlyQuota: 100,
      });
      const admission = isolate();
      for (let i = 0; i < served; i++) expect((await admission.admit(input)).allowed).toBe(true);
      expect(await snapshot()).toMatchObject({ used: 0, reserved: 3, quotaRemaining: 97 });

      const settled: Promise<unknown>[] = [];
      admission.forget(input.keyId, (work) => settled.push(work));
      await Promise.all(settled);
      expect(await snapshot()).toMatchObject(afterForget);
    },
  );

  it("two isolates: reported spend never decreases across expiry, forget, late return and month rollover", async () => {
    const { isolate, input, snapshot, advance } = await setup({
      requestsPerMinute: 6_000,
      monthlyQuota: 2_000,
    });
    const a = isolate({ sleep: () => new Promise<void>(() => {}) });
    const b = isolate({ sleep: () => new Promise<void>(() => {}) });
    let lastUsed = -1;
    let lastPeriod = "";
    const read = async () => {
      const snap = await snapshot();
      if (snap.period === lastPeriod) expect(snap.used).toBeGreaterThanOrEqual(lastUsed);
      expect(snap.used + snap.reserved).toBeLessThanOrEqual(snap.monthlyQuota);
      expect(snap.quotaRemaining).toBe(snap.monthlyQuota - snap.used - snap.reserved);
      lastUsed = snap.used;
      lastPeriod = snap.period;
      return snap;
    };
    await read();
    for (let i = 0; i < 30; i++) {
      await a.admit(input);
      if (i % 3 === 0) await b.admit({ ...input, keyId: "key-b" });
      if (i % 5 === 0) await read();
    }
    advance(11_000);
    await read();
    await a.admit(input);
    await read();
    const returning: Promise<unknown>[] = [];
    b.forget("key-b", (work) => returning.push(work));
    await Promise.all(returning);
    await read();
    advance(135_000);
    await isolate().admit({ ...input, keyId: "key-c" });
    const settled = await read();
    expect(settled.used).toBeGreaterThanOrEqual(41);
    expect(settled.reserved).toBe(1);
    advance(Date.UTC(2027, 0, 1, 0, 0, 1) - (Date.UTC(2026, 11, 15, 12, 0, 5) + 11_000 + 135_000));
    expect(await read()).toMatchObject({ period: "2027-01", used: 0, reserved: 0 });
  });

  it("a refill waits for a pending return and still halves after leftovers", async () => {
    const { isolate, input, advance, calls, returns } = await setup();
    const wakes: (() => void)[] = [];
    const deferred: Promise<unknown>[] = [];
    const admission = isolate({ sleep: () => new Promise<void>((resolve) => wakes.push(resolve)) });
    for (let i = 0; i < 4; i++) await admission.admit(input, (work) => deferred.push(work));
    advance(10_000);
    wakes.forEach((wake) => wake());
    await Promise.all(deferred);
    expect(returns).toHaveLength(1);
    await admission.admit(input);
    const refill = calls.at(-1) as AcquireRequest;
    expect(refill.returned).toBeUndefined();
    expect(refill.want).toBe(2);
  });

  it("does not return a lease early if woken before it expires", async () => {
    const { isolate, input, returns, advance } = await setup();
    const deferred: Promise<unknown>[] = [];
    const wakes: (() => void)[] = [];
    const admission = isolate({ sleep: () => new Promise<void>((resolve) => wakes.push(resolve)) });
    await admission.admit(input, (work) => deferred.push(work));
    await admission.admit(input, (work) => deferred.push(work));
    for (const elapsed of [9_998, 1]) {
      advance(elapsed);
      wakes.splice(0).forEach((wake) => wake());
      await Promise.resolve();
      expect(returns).toHaveLength(0);
    }
    advance(1);
    wakes.forEach((wake) => wake());
    await Promise.all(deferred);
    expect(returns).toHaveLength(1);
  });

  it("skips the expiry return when a refill already returned the units", async () => {
    const { isolate, input, returns, advance } = await setup();
    const deferred: Promise<unknown>[] = [];
    const wakes: (() => void)[] = [];
    const admission = isolate({ sleep: () => new Promise<void>((resolve) => wakes.push(resolve)) });
    for (let i = 0; i < 4; i++) await admission.admit(input, (work) => deferred.push(work));
    advance(11_000);
    await admission.admit(input, (work) => deferred.push(work));
    wakes.slice(0, -1).forEach((wake) => wake());
    await Promise.all(deferred.slice(0, -1));
    expect(returns).toHaveLength(0);
  });

  it("keeps the units counted if the expiry return fails", async () => {
    let now = 0;
    let wake: () => void = () => {};
    const admission = new Admission(
      () =>
        ({
          acquire: async () => fakeGrant({ expiresAt: now + 10_000 }),
          returnUnits: () => Promise.reject(new Error("down")),
        }) as never,
      { clock: () => now, sleep: () => new Promise<void>((resolve) => (wake = resolve)) },
    );
    const deferred: Promise<unknown>[] = [];
    const input: AdmissionInput = {
      accountId: "a",
      keyId: "k",
      account: {
        limits: { requestsPerMinute: 60, monthlyQuota: 100 },
        status: "active",
        revision: 1,
      },
      key: { revoked: false, expiresAt: null },
    };
    await admission.admit(input, (work) => deferred.push(work));
    now = 10_000;
    wake();
    await expect(Promise.all(deferred)).resolves.toBeDefined();
  });

  describe("a quota denial that crosses a return", () => {
    // Ten units: two spent here, one left over here, seven spent elsewhere.
    async function exhausted() {
      const context = await setup({ requestsPerMinute: 6_000, monthlyQuota: 10 });
      const { stub, input, calls } = context;
      const denied = Promise.withResolvers<void>();
      const replyDenial = Promise.withResolvers<void>();
      const sendReturn = Promise.withResolvers<void>();
      const finishReturn = Promise.withResolvers<void>();
      const work: Promise<unknown>[] = [];
      const acquire = async (request: AcquireRequest) => {
        calls.push(request);
        const grant = await stub.acquire(request);
        if (grant.deny) {
          denied.resolve();
          await replyDenial.promise;
        }
        return grant;
      };
      const returnUnits = async (keyId: string, returned: ReturnedUnits) => {
        await sendReturn.promise;
        await stub.returnUnits(keyId, returned);
        await finishReturn.promise;
      };
      const admission = new Admission(() => ({ acquire, returnUnits }) as never, {
        clock: () => T0,
      });
      const take = (keyId: string) =>
        stub.acquire({
          leaseId: crypto.randomUUID(),
          keyId,
          want: 1,
          account: input.account,
          key: input.key,
        });
      await admission.admit(input);
      await admission.admit(input);
      for (let i = 0; i < 7; i++) expect((await take("key-b")).granted).toBe(1);
      expect((await context.snapshot()).quotaRemaining).toBe(0);
      const forget = () => admission.forget(input.keyId, (task) => work.push(task));
      const returned = async () => {
        sendReturn.resolve();
        finishReturn.resolve();
        await Promise.all(work);
      };
      return { ...context, admission, denied, replyDenial, sendReturn, forget, returned, take };
    }

    it("is dropped when the return ends after the denial arrived", async () => {
      const { admission, input, replyDenial, forget, returned, snapshot } = await exhausted();
      replyDenial.resolve();
      forget();
      expect((await admission.admit(input)).deny?.code).toBe("quota_exceeded");
      await returned();
      expect((await snapshot()).quotaRemaining).toBe(1);
      expect((await admission.admit(input)).allowed).toBe(true);
      expect((await admission.admit(input)).deny?.code).toBe("quota_exceeded");
      expect((await snapshot()).quotaRemaining).toBe(0);
    });

    it("is asked again when the return ends while the denial is on its way", async () => {
      const { admission, input, denied, replyDenial, forget, returned, snapshot } =
        await exhausted();
      forget();
      const waiting = admission.admit(input);
      await denied.promise;
      await returned();
      expect((await snapshot()).quotaRemaining).toBe(1);
      replyDenial.resolve();
      expect((await waiting).allowed).toBe(true);
      expect((await admission.admit(input)).deny?.code).toBe("quota_exceeded");
      expect((await snapshot()).quotaRemaining).toBe(0);
    });

    it.each(["key-a", "key-b"])(
      "is dropped for every key of the account, and %s can spend the unit first",
      async (first) => {
        const { admission, input, calls, replyDenial, forget, returned, snapshot } =
          await exhausted();
        const other = { ...input, keyId: "key-b" };
        const keys = first === input.keyId ? [input, other] : [other, input];
        const expectCachedDenials = async () => {
          for (const key of keys) {
            expect((await admission.admit(key)).deny?.code).toBe("quota_exceeded");
          }
          const asked = calls.length;
          for (const key of [...keys, ...keys]) {
            expect((await admission.admit(key)).deny?.code).toBe("quota_exceeded");
          }
          expect(calls).toHaveLength(asked);
        };
        replyDenial.resolve();
        forget();
        await expectCachedDenials();
        await returned();
        expect((await admission.admit(keys[0])).allowed).toBe(true);
        await expectCachedDenials();
        expect((await snapshot()).quotaRemaining).toBe(0);
      },
    );

    it.each(["before", "after"])(
      "stays when another key takes the unit and the denial arrives %s the return ends",
      async (order) => {
        const { admission, input, calls, denied, replyDenial, sendReturn, forget, returned, take } =
          await exhausted();
        forget();
        const waiting = admission.admit(input);
        await denied.promise;
        if (order === "before") {
          replyDenial.resolve();
          expect((await waiting).allowed).toBe(false);
        }
        sendReturn.resolve();
        await vi.waitFor(async () => expect((await take("key-b")).granted).toBe(1));
        await returned();
        replyDenial.resolve();
        await waiting;
        expect((await admission.admit(input)).deny?.code).toBe("quota_exceeded");
        const asked = calls.length;
        for (let i = 0; i < 5; i++) {
          expect((await admission.admit(input)).deny?.code).toBe("quota_exceeded");
        }
        expect(calls).toHaveLength(asked);
      },
    );
  });

  it.each(["on its way", "in use"])(
    "keeps a newer grant that is %s when an older return ends",
    async (state) => {
      const { stub, calls, input, used } = await setup();
      const reserved = Promise.withResolvers<void>();
      const replyGrant = Promise.withResolvers<void>();
      const finishReturn = Promise.withResolvers<void>();
      const work: Promise<unknown>[] = [];
      const admission = new Admission(
        () =>
          ({
            acquire: async (request: AcquireRequest) => {
              const grant = await stub.acquire(request);
              if (calls.push(request) === 3) {
                reserved.resolve();
                await replyGrant.promise;
              }
              return grant;
            },
            returnUnits: async (keyId: string, returned: ReturnedUnits) => {
              await finishReturn.promise;
              await stub.returnUnits(keyId, returned);
            },
          }) as never,
        { clock: () => T0 },
      );
      const endReturn = async () => {
        finishReturn.resolve();
        await Promise.all(work);
      };
      await admission.admit(input);
      await admission.admit(input);
      admission.forget(input.keyId, (task) => work.push(task));
      const newer = [admission.admit(input), admission.admit(input), admission.admit(input)];
      await reserved.promise;
      if (state === "on its way") await endReturn();
      replyGrant.resolve();
      expect((await Promise.all(newer)).every((result) => result.allowed)).toBe(true);
      const asked = calls.length;
      await endReturn();
      // Two units spent before, three now, and the newer grant still holds one more.
      expect((await admission.admit(input)).refilled).toBe(false);
      expect(calls).toHaveLength(asked);
      expect(await used()).toBe(6);
    },
  );

  it("caches a rate deny until its retry time without asking the limiter again", async () => {
    const { calls, isolate, input, advance } = await setup({
      requestsPerMinute: 3,
      monthlyQuota: 1_000,
    });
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

  it.each(["cached", "in-flight"])(
    "uses quota returned by another key when the quota denial is %s",
    async (timing) => {
      const { input, stub, snapshot } = await setup({ requestsPerMinute: 60, monthlyQuota: 10 });
      const other = { ...input, keyId: "key-b" };
      const acquire = vi.fn<(request: AcquireRequest) => Promise<Grant>>((request) =>
        stub.acquire(request),
      );
      const returnUnits = (keyId: string, units: ReturnedUnits) => stub.returnUnits(keyId, units);
      const admission = new Admission(() => ({ acquire, returnUnits }) as never, {
        clock: () => T0,
      });
      await admission.admit(input);
      await admission.admit(input);
      for (let i = 0; i < 7; i++) expect((await admission.admit(other)).allowed).toBe(true);
      expect(await snapshot()).toMatchObject({ quotaRemaining: 0 });

      const release = Promise.withResolvers<void>();
      let pending;
      if (timing === "cached") {
        expect((await admission.admit(other)).deny?.code).toBe("quota_exceeded");
      } else {
        const denied = Promise.withResolvers<Grant>();
        acquire.mockImplementationOnce(async (request) => {
          const grant = await stub.acquire(request);
          denied.resolve(grant);
          await release.promise;
          return grant;
        });
        pending = admission.admit(other);
        expect((await denied.promise).deny?.code).toBe("quota_exceeded");
      }

      const settled: Promise<unknown>[] = [];
      admission.forget(input.keyId, (work) => settled.push(work));
      await Promise.all(settled);
      expect(await snapshot()).toMatchObject({ quotaRemaining: 1 });
      release.resolve();
      const result = await (pending ?? admission.admit(other));
      expect(result).toMatchObject({ allowed: true, quotaRemaining: 0 });
      expect(await snapshot()).toMatchObject({ quotaRemaining: 0 });
    },
  );

  it("uses the net quota returned with another key's refill", async () => {
    const { input, isolate, advance, snapshot } = await setup({
      requestsPerMinute: 60,
      monthlyQuota: 20,
    });
    const admission = isolate();
    const other = { ...input, keyId: "key-b" };
    for (let i = 0; i < 4; i++) await admission.admit(input);
    advance(5_000);
    for (let i = 0; i < 14; i++) await admission.admit(other);
    expect((await admission.admit(other)).deny?.code).toBe("quota_exceeded");

    advance(5_000);
    expect((await admission.admit(input)).allowed).toBe(true);
    expect(await snapshot()).toMatchObject({ quotaRemaining: 1 });
    expect((await admission.admit(other)).allowed).toBe(true);
  });

  it("re-asks the limiter about a quota deny only after the lease expires", async () => {
    const { calls, isolate, input, advance } = await setup({
      requestsPerMinute: 1_000,
      monthlyQuota: 2,
    });
    const admission = isolate();
    await admission.admit(input);
    await admission.admit(input);
    expect((await admission.admit(input)).deny?.code).toBe("quota_exceeded");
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
    await stub.endKeyAt(input.keyId, T0, "key_revoked");
    advance(10_001);
    expect(await admission.admit(input)).toMatchObject({
      allowed: false,
      deny: { code: "key_revoked" },
    });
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
    const admission = new Admission(
      () =>
        ({
          acquire: async () => {
            await new Promise((r) => setTimeout(r, 5));
            if (fail) throw new Error("limiter down");
            return fakeGrant();
          },
          returnUnits: async () => {},
        }) as never,
    );
    const input: AdmissionInput = {
      accountId: "a",
      keyId: "k",
      account: {
        limits: { requestsPerMinute: 60, monthlyQuota: 100 },
        status: "active",
        revision: 1,
      },
      key: { revoked: false, expiresAt: null },
    };
    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () => admission.admit(input)),
    );
    expect(outcomes.every((o) => o.status === "rejected")).toBe(true);
    fail = false;
    expect((await admission.admit(input)).allowed).toBe(true);
  });

  it("stops with a 503 instead of spinning if refills never yield a unit", async () => {
    const admission = new Admission(
      () =>
        ({
          acquire: async () => fakeGrant({ granted: 0, rateRemaining: 0, quotaRemaining: 50 }),
          returnUnits: async () => {},
        }) as never,
    );
    const input: AdmissionInput = {
      accountId: "a",
      keyId: "k",
      account: {
        limits: { requestsPerMinute: 60, monthlyQuota: 100 },
        status: "active",
        revision: 1,
      },
      key: { revoked: false, expiresAt: null },
    };
    await expect(admission.admit(input)).rejects.toMatchObject({
      status: 503,
      code: "limiter_contention",
      headers: { "Retry-After": "1" },
    });
  });

  it("bounds the number of keys it tracks", async () => {
    const { calls, input, isolate } = await setup();
    const admission = isolate({ maxTrackedKeys: 2 });
    for (const keyId of ["a", "b", "c", "a"]) await admission.admit({ ...input, keyId });
    expect(calls.map((c) => c.keyId)).toEqual(["a", "b", "c", "a"]);
  });

  it("serves 2000 concurrent requests in one isolate with no false denies", async () => {
    const { isolate, input, calls } = await setup({
      requestsPerMinute: 1_000_000,
      monthlyQuota: 1_000_000,
    });
    const admission = isolate();
    const results = await Promise.all(Array.from({ length: 2_000 }, () => admission.admit(input)));
    expect(results.every((r) => r.allowed)).toBe(true);
    expect(calls.length).toBeLessThan(200);
  });

  describe("concurrent bursts never exceed the quota", () => {
    it("one isolate, 500 parallel requests, quota 137", async () => {
      const { isolate, input, used } = await setup({
        requestsPerMinute: 100_000,
        monthlyQuota: 137,
      });
      const results = await Promise.all(Array.from({ length: 500 }, () => isolate().admit(input)));
      expect(results.filter((r) => r.allowed).length).toBeLessThanOrEqual(137);
      expect(await used()).toBeLessThanOrEqual(137);
      const shared = await setup({ requestsPerMinute: 100_000, monthlyQuota: 137 });
      const admission = shared.isolate();
      const sharedResults = await Promise.all(
        Array.from({ length: 500 }, () => admission.admit(shared.input)),
      );
      expect(sharedResults.filter((r) => r.allowed).length).toBe(137);
      expect(sharedResults.filter((r) => r.deny?.code === "quota_exceeded").length).toBe(500 - 137);
      expect(await shared.used()).toBe(137);
    });

    it("20 isolates x 3 keys, 1200 parallel requests, quota 250", async () => {
      const { isolate, input, used } = await setup({
        requestsPerMinute: 100_000,
        monthlyQuota: 250,
      });
      const isolates = Array.from({ length: 20 }, () => isolate());
      const results = await Promise.all(
        Array.from({ length: 1_200 }, (_, i) =>
          isolates[i % 20].admit({ ...input, keyId: `key-${i % 3}` }),
        ),
      );
      const allowed = results.filter((r) => r.allowed).length;
      expect(allowed).toBeLessThanOrEqual(250);
      expect(await used()).toBe(250);
      expect(allowed).toBeGreaterThanOrEqual(235);
    });

    it("per-key rate limit holds across isolates", async () => {
      const { isolate, input } = await setup({ requestsPerMinute: 40, monthlyQuota: 1_000_000 });
      const isolates = Array.from({ length: 8 }, () => isolate());
      const results = await Promise.all(
        Array.from({ length: 400 }, (_, i) => isolates[i % 8].admit(input)),
      );
      expect(results.filter((r) => r.allowed).length).toBe(40);
      for (const denied of results.filter((r) => !r.allowed)) {
        expect(denied.deny?.code).toBe("rate_limited");
        expect(denied.deny?.retryAfterMs).toBeGreaterThan(0);
      }
    });
  });
});
