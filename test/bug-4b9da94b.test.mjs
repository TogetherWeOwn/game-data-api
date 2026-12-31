import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, createAccount, migrate } from "./helpers";

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

async function getUsage(analyticsResponse) {
  const { key } = await createAccount();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(analyticsResponse));
  const response = await worker.fetch(
    new Request(`${BASE}/v1/usage?breakdown=true`, {
      headers: { Authorization: `Bearer ${key}` },
    }),
    { ...env, CF_ACCOUNT_ID: "analytics-account", CF_ANALYTICS_TOKEN: "test-token" },
    createExecutionContext(),
  );
  return { status: response.status, body: await response.json() };
}

it("returns an empty usage breakdown when the analytics query succeeds with no rows", async () => {
  const result = await getUsage({ success: true, data: [] });
  expect(result).toMatchObject({
    status: 200,
    body: { breakdown: { available: true, rows: [] } },
  });
});

it("bug 4b9da94b: returns 502 when Analytics Engine reports a failed query with no rows", async () => {
  const result = await getUsage({ success: false, data: [] });
  expect(result).toMatchObject({
    status: 502,
    body: { error: { code: "analytics_upstream_error" } },
  });
});
