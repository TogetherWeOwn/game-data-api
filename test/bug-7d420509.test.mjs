import { createMessageBatch, createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { admin, migrate } from "./helpers";

const meta = { regional: { country: "DE", currency: "EUR" } };
const products = Array.from({ length: 99 }, (_, i) => ({
  sku: String(101 + i),
  on_stock: true,
  final_price: "12.90",
}));
const soldOut = { sku: "101", on_stock: false, final_price: "9.90" };

async function checkMuve(scheduledTime, data) {
  const jobs = [];
  const queue = {
    send: async (body) => jobs.push(body),
    sendBatch: async (batch) => jobs.push(...batch.map(({ body }) => body)),
  };
  vi.spyOn(Date, "now").mockReturnValue(scheduledTime);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/products/"))
      return Response.json({ meta, pagination: { count: 500, pages: 5 }, data });
    if (url.pathname.endsWith("/prices/"))
      return Response.json({
        meta,
        data: url.searchParams.getAll("sku[]").map((sku) => ({ sku, price: "12.90" })),
      });
    throw new Error(`Unexpected request to ${url}`);
  });
  try {
    await worker.scheduled(createScheduledController({ cron: "7 * * * *", scheduledTime }), {
      ...env,
      REFRESH_QUEUE: queue,
    });
    const body = jobs.find((job) => job.kind === "price.canary" && job.store === "muve");
    expect(body).toBeDefined();
    const batch = createMessageBatch("game-data-api-local-refresh", [
      { id: String(scheduledTime), timestamp: scheduledTime, attempts: 1, body },
    ]);
    await worker.queue(batch, env);
    const { canaries } = await (await admin("/v1/prices/status")).json();
    const muve = canaries.find((row) => row.store === "muve");
    expect(muve.lastRunAt).toBe(new Date(scheduledTime).toISOString());
    return muve;
  } finally {
    vi.restoreAllMocks();
  }
}

let control;
let soldOutLast;
beforeAll(async () => {
  await migrate();
  control = await checkMuve(Date.parse("2026-12-03T12:07:00Z"), [soldOut, ...products]);
  soldOutLast = await checkMuve(Date.parse("2026-12-03T13:07:00Z"), [...products, soldOut]);
  // Keep unrelated canary errors outside the expected failure.
  expect([null, "1 disagree, e.g. 101: listed 990, priced 1290"]).toContain(
    soldOutLast.lastFailure,
  );
});

it("counts a Muve pass when the sold-out row precedes the in-stock row for the same SKU", () => {
  expect(control).toMatchObject({ lastFailure: null, streakRuns: 1 });
});

it("bug 7d420509: a later sold-out duplicate should keep Muve's pass streak intact", () => {
  expect(soldOutLast).toMatchObject({ lastFailure: null, streakRuns: 2 });
});
