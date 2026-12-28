import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { admin, BASE, createAccount, migrate } from "./helpers";

beforeAll(migrate);

async function usage(key) {
  const request = new Request(`${BASE}/v1/usage`, { headers: { Authorization: `Bearer ${key}` } });
  const response = await worker.fetch(request, env, createExecutionContext());
  expect(response.status).toBe(200);
  return response.json();
}

// Delay delivery of a real D1 result after the query has read the account.
async function holdUsage(key) {
  const read = Promise.withResolvers();
  const release = Promise.withResolvers();
  const statement = Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
  const first = statement.first;
  const spy = vi.spyOn(statement, "first").mockImplementationOnce(async function (...args) {
    const row = await first.apply(this, args);
    read.resolve();
    await release.promise;
    return row;
  });
  const response = usage(key);
  try {
    await Promise.race([read.promise, response]);
  } finally {
    spy.mockRestore();
  }
  return () => {
    release.resolve();
    return response;
  };
}

async function planAfterUpgrade(firstToFinish) {
  const { accountId, key } = await createAccount();
  const older = await holdUsage(key);
  const upgrade = await admin(`/v1/admin/accounts/${accountId}`, "PATCH", { plan: "starter" });
  expect(upgrade.status).toBe(200);
  const newer = await holdUsage(key);

  if (firstToFinish === "older") await older();
  expect(await newer()).toMatchObject({ accountId, plan: "starter" });
  if (firstToFinish === "newer") await older();

  const latest = await usage(key);
  expect(latest).toMatchObject({ accountId, quota: { limit: 250_000 } });
  return latest.plan;
}

it("keeps Starter when the two usage lookups finish in order", async () => {
  expect(await planAfterUpgrade("older")).toBe("starter");
});

describe("when the pre-upgrade lookup finishes last", () => {
  let plan;

  // Keep request failures and unexpected responses outside the expected failure.
  beforeAll(async () => {
    plan = await planAfterUpgrade("newer");
    expect(["free", "starter"]).toContain(plan);
  });

  it("bug 10421044: GET /v1/usage keeps reporting Starter after the older lookup finishes", () => {
    expect(plan).toBe("starter");
  });
});
