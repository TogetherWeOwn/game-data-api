import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, call, createAccount, migrate } from "./helpers";

async function quotaAfterExpiry(clockAdjustment) {
  const { key } = await createAccount({ requestsPerMinute: 60, monthlyQuota: 100 });
  const spare = await call("/v1/keys", { method: "POST", key });
  expect(spare.status).toBe(201);
  const otherKey = (await spare.json()).key.secret;

  async function prices(token) {
    const ctx = createExecutionContext();
    const request = new Request(`${BASE}/v1/prices/steam?region=us`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(200);
    return ctx;
  }

  async function quota() {
    const response = await call("/v1/usage", { key });
    expect(response.status).toBe(200);
    const { used, reserved, remaining } = (await response.json()).quota;
    return { used, reserved, remaining };
  }

  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    vi.setSystemTime(Date.UTC(2026, 11, 15, 12, 0, 5));
    const first = await prices(key);
    const second = await prices(key);

    // A wall clock correction does not change the elapsed time on the running timers.
    await vi.advanceTimersByTimeAsync(5_000);
    vi.setSystemTime(Date.now() + clockAdjustment);
    await vi.advanceTimersByTimeAsync(4_999 - clockAdjustment);
    expect(await quota()).toEqual({ used: 0, reserved: 3, remaining: 97 });
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([waitOnExecutionContext(first), waitOnExecutionContext(second)]);
    const atExpiry = await quota();

    // A different key triggers ledger pruning without refilling the original lease.
    await vi.advanceTimersByTimeAsync(120_001);
    const third = await prices(otherKey);
    const afterPruning = await quota();
    await vi.advanceTimersByTimeAsync(10_000);
    await waitOnExecutionContext(third);
    return { atExpiry, afterPruning };
  } finally {
    vi.useRealTimers();
  }
}

// The fully spent first lease stays reserved until pruning. The second returns one unit.
const expected = {
  atExpiry: { used: 1, reserved: 1, remaining: 98 },
  afterPruning: { used: 2, reserved: 1, remaining: 97 },
};

// Keep request and pre-expiry checks outside the expected failure.
let onTime, early;
beforeAll(async () => {
  await migrate();
  onTime = await quotaAfterExpiry(0);
  early = await quotaAfterExpiry(-1);
});

it("returns the unused quota unit when the timer fires at expiry", () => {
  expect(onTime).toEqual(expected);
});

it("bug 3169c8dd: returns unused quota at expiry even if the timer wakes 1 ms early", () => {
  expect(early).toEqual(expected);
});
