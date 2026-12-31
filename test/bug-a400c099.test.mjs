import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, call, createAccount, migrate } from "./helpers";

async function prices(key) {
  const ctx = createExecutionContext();
  const request = new Request(`${BASE}/v1/prices/steam?region=us`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const response = await worker.fetch(request, env, ctx);
  expect(response.status).toBe(200);
  return ctx;
}

async function usageAfterRotation(oldKeyFirst) {
  vi.setSystemTime(Date.UTC(2026, 11, 15, 12, 0, 5));
  const account = await createAccount({ monthlyQuota: 100 });
  const rotation = await call(`/v1/keys/${account.keyId}/rotate`, {
    key: account.key,
    method: "POST",
    body: JSON.stringify({ graceSeconds: 1 }),
  });
  expect(rotation.status).toBe(201);
  const { key, previousKey } = await rotation.json();
  expect(Date.parse(previousKey.expiresAt)).toBe(Date.now() + 1_000);

  const keys = oldKeyFirst ? [account.key, key.secret] : [key.secret, account.key];
  const first = await prices(keys[0]);
  const second = await prices(keys[1]);

  // The old lease expired 120 seconds ago. The replacement's expired 111 seconds ago.
  await vi.advanceTimersByTimeAsync(121_000);
  await waitOnExecutionContext(first);
  await waitOnExecutionContext(second);
  const refill = await prices(key.secret);

  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
  await waitOnExecutionContext(refill);
  const usage = await call("/v1/usage", { key: key.secret });
  expect(usage.status).toBe(200);
  const { quota } = await usage.json();
  expect(quota.remaining).toBe(97);
  return { used: quota.used, reserved: quota.reserved };
}

let oldFirst;
let replacementFirst;

// Keep request and setup failures outside the expected failure.
beforeAll(async () => {
  await migrate();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
  try {
    oldFirst = await usageAfterRotation(true);
    replacementFirst = await usageAfterRotation(false);
  } finally {
    vi.useRealTimers();
  }
});

it("settles the old key's request at the next refill when it was served first", () => {
  expect(oldFirst).toEqual({ used: 1, reserved: 2 });
});

it("bug a400c099: a refill settles the old key's request even if the new key was used first", () => {
  expect(replacementFirst).toEqual({ used: 1, reserved: 2 });
});
