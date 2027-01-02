import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { dueListingMessages } from "../src/prices/listing";
import { psnAdapter } from "../src/stores/psn/adapter";
import { admin, migrate } from "./helpers";

const start = Date.parse("2026-12-02T12:00:00Z");
let clean;
let graphqlError;
let wrongOffset;

const dealsKey = psnAdapter.hotListingPlan({ code: "us", currency: "USD" })[0].key;

async function checkDeals(at, { offset = 0, errors } = {}) {
  const { messages } = await dueListingMessages(env, psnAdapter, at);
  const body = messages.find(
    (m) => m.kind === "price.listing" && m.region === "us" && m.entry.key === dealsKey,
  );
  const pageInfo = { offset, size: 1000, totalCount: 0, isLast: true };
  const data = { categoryGridRetrieve: { products: [], pageInfo } };
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data, errors }));
  const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  vi.setSystemTime(at);
  try {
    await worker.queue({ queue: "test", messages: [message] }, env);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    const url = new URL(fetch.mock.calls[0][0]);
    expect(JSON.parse(url.searchParams.get("variables")).pageArgs.offset).toBe(0);
  } finally {
    vi.useRealTimers();
    fetch.mockRestore();
  }

  const { freshness } = await (await admin("/v1/prices/status")).json();
  const row = freshness.find((r) => r.store === "psn" && r.region === "us");
  expect(row.checkUnits).toBe(1);
  return { checkUnitsWithError: row.checkUnitsWithError, newestSuccess: row.newestSuccess };
}

beforeAll(async () => {
  await migrate();
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, last_pass_at, enabled_at) VALUES ('psn', ?1, ?1, ?1)",
  )
    .bind(start)
    .run();
  clean = await checkDeals(start);
  graphqlError = await checkDeals(start + psnAdapter.hotSweepEveryMs, {
    errors: [{ message: "Deals unavailable", path: ["categoryGridRetrieve", "products"] }],
  });
  wrongOffset = await checkDeals(start + 2 * psnAdapter.hotSweepEveryMs, { offset: 1000 });
});

it("reports a successful PSN deals check when the requested page is genuinely empty", () => {
  expect(clean).toEqual({ checkUnitsWithError: 0, newestSuccess: new Date(start).toISOString() });
});

it("bug 32105f81: empty PSN pages with GraphQL errors or the wrong offset report an error and keep the last successful check", () => {
  const failed = { checkUnitsWithError: 1, newestSuccess: new Date(start).toISOString() };
  expect({ graphqlError, wrongOffset }).toEqual({ graphqlError: failed, wrongOffset: failed });
});
