import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { LEASE_TTL_MS } from "../src/limiter";
import { call, createAccount, migrate } from "./helpers";

beforeAll(migrate);

const prices = "/v1/prices/steam?region=us";

async function requestPrices(lateReplies) {
  const { accountId, key } = await createAccount({ monthlyQuota: 1 });
  const stub = env.LIMITER.get(env.LIMITER.idFromName(accountId));
  let now = Date.UTC(2026, 11, 15, 12);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await runInDurableObject(stub, (limiter) => {
      limiter.clock = () => {
        const issuedAt = now;
        // Simulate replies that take a full lease lifetime to reach the Worker.
        if (lateReplies > 0) {
          now += LEASE_TTL_MS;
          lateReplies--;
        }
        return issuedAt;
      };
    });
    const response = await call(prices, { key });
    const usage = await call("/v1/usage", { key });
    const { quota } = await usage.json();
    expect(quota).toMatchObject({ used: 0, reserved: 1, remaining: 0 });
    if (response.status !== 200) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "limiter_contention" } });
      // The only unit is already reserved. A retry can still spend it.
      const retry = await call(prices, { key });
      expect(retry.status).toBe(200);
      expect(retry.headers.get("X-Quota-Remaining")).toBe("0");
    }
    return response;
  } finally {
    clock.mockRestore();
  }
}

it("serves prices when the 255th lease arrives in time", async () => {
  const response = await requestPrices(254);
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Quota-Remaining")).toBe("0");
});

describe("the last permitted refill", () => {
  let response;
  // Keep setup, the error code and the retry outside the expected failure.
  beforeAll(async () => {
    response = await requestPrices(255);
  });

  it("bug 2e5b3cb4: serves prices without a retry when the 256th lease arrives in time", () => {
    expect(response.status).toBe(200);
  });
});
