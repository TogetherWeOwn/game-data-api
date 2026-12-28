import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { Admission, type AdmissionInput } from "../src/admission";
import type { AcquireRequest, Grant, ReturnedUnits } from "../src/limiter";

it("makes a forgotten grant's rate unit available exactly once during grace", async () => {
  const now = Date.UTC(2026, 11, 15, 12, 0, 5);
  const input: AdmissionInput = {
    accountId: crypto.randomUUID(),
    keyId: "old-key",
    account: { limits: { requestsPerMinute: 1, monthlyQuota: 100 }, status: "active", revision: 1 },
    key: { revoked: false, expiresAt: null },
  };
  const stub = env.LIMITER.get(env.LIMITER.idFromName(input.accountId));
  await runInDurableObject(stub, (limiter) => {
    limiter.clock = () => now;
  });
  const reserved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const acquire = vi
    .fn<(request: AcquireRequest) => Promise<Grant>>((request) => stub.acquire(request))
    .mockImplementationOnce(async (request) => {
      const grant = await stub.acquire(request);
      reserved.resolve();
      await release.promise;
      return grant;
    });
  const returnUnits = (keyId: string, units: ReturnedUnits) => stub.returnUnits(keyId, units);
  const admission = new Admission(() => ({ acquire, returnUnits }) as never, { clock: () => now });

  const first = admission.admit(input);
  await reserved.promise;
  await stub.endKeyAt(input.keyId, now + 60_000, "key_expired");
  admission.forget(input.keyId);
  expect((await admission.admit(input)).deny?.code).toBe("rate_limited");
  release.resolve();
  expect((await first).allowed).toBe(true);
  expect((await admission.admit(input)).deny?.code).toBe("rate_limited");
});
