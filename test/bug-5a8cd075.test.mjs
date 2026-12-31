import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { adapterFor, HOUR_MS } from "../src/prices/engine";
import { dueListingMessages } from "../src/prices/listing";
import { admin, call, createAccount, migrate } from "./helpers";

async function sweep(key, at, sku, price) {
  vi.spyOn(Date, "now").mockReturnValue(at);
  const meta = { regional: { country: "DE", currency: "EUR" } };
  const store = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/products/")) {
      return Response.json({
        meta,
        pagination: { pages: 1, count: 1 },
        data: [{ sku, name: "Test game", on_stock: true, final_price: price }],
      });
    }
    if (pathname.endsWith("/prices/") && searchParams.get("sku[]") === sku) {
      return Response.json({
        meta,
        data: [{ sku, is_range: false, has_special_price: false, price }],
      });
    }
    throw new Error(`Unexpected store request ${url}`);
  });

  const pending = [];
  const REFRESH_QUEUE = {
    async sendBatch(batch) {
      pending.push(...batch.map(({ body }) => body));
    },
  };
  async function deliver(body) {
    const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ messages: [message] }, { ...env, REFRESH_QUEUE });
    expect(message.ack).toHaveBeenCalledOnce();
  }

  const { messages } = await dueListingMessages(env, adapterFor("muve"), at);
  await deliver(messages.find((job) => job.kind === "price.listing" && job.region === "de"));
  expect(pending).toHaveLength(1);
  await deliver(pending[0]);
  expect(store).toHaveBeenCalledTimes(2);
  store.mockRestore();

  const response = await call(`/v1/prices/muve?ids=${sku}&region=de`, { key });
  expect(response.status).toBe(200);
  const { items } = await response.json();
  const { health } = await (await admin("/v1/prices/status")).json();
  const block = health.find((row) => row.store === "muve" && row.state === "blocked");
  return { prices: items[0].prices, error: items[0].error, block: block?.last_signal };
}

let oneCent;
let zero;
beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "starter" });
  const at = Date.parse("2026-12-10T00:07:00Z");
  await env.DB.prepare(
    `INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
     VALUES ('muve', ?1, ?1, 6, 6, ?1)`,
  )
    .bind(at)
    .run();
  try {
    oneCent = await sweep(key, at, "101", "0.01");
    zero = await sweep(key, at + 12 * HOUR_MS, "102", "0.00");
  } finally {
    vi.restoreAllMocks();
  }
});

it("publishes a one-cent regular Muve price without blocking the store", () => {
  expect(oneCent).toMatchObject({
    prices: [
      {
        status: "priced",
        price: { currency: "EUR", initialMinor: 1, finalMinor: 1, discountPercent: 0 },
      },
    ],
    error: undefined,
    block: undefined,
  });
});

it("bug 5a8cd075: publishes a confirmed regular Muve price of zero without blocking the store", () => {
  expect(zero).toMatchObject({
    prices: [
      {
        status: "priced",
        price: { currency: "EUR", initialMinor: 0, finalMinor: 0, discountPercent: 0 },
      },
    ],
    error: undefined,
    block: undefined,
  });
});
