import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { BASE, call, createAccount, migrate } from "./helpers";

const pennyId = "1".repeat(24);
const freeId = "2".repeat(24);
const collectorKey = "test-dreamgame-collector";

async function ingest(payload) {
  const at = Date.now();
  const body = JSON.stringify(payload);
  const request = new Request(`${BASE}/v1/ingest/dreamgame`, {
    method: "POST",
    headers: {
      "X-GDA-Timestamp": String(at),
      "X-GDA-Signature": await signIngest(collectorKey, at, "dreamgame", body),
    },
    body,
  });
  const response = await worker.fetch(
    request,
    { ...env, INGEST_KEY_DREAMGAME: collectorKey, INGEST_TICKET_SECRET_DREAMGAME: "test-ticket" },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

function product(id, cents) {
  return {
    Id: id,
    ProductPrice: {
      DisableBuyButton: false,
      IsComingSoon: false,
      OldPrice: "$1.00",
      OldPriceValue: 1,
      Price: `$${(cents / 100).toFixed(2)}`,
      PriceValue: cents / 100,
      Discount: String(100 - cents),
    },
  };
}

let penny;
let free;

beforeAll(async () => {
  await migrate();
  const { key } = await createAccount();
  const at = Date.parse("2026-12-19T12:00:00Z");
  vi.useFakeTimers({ toFake: ["Date"], now: at });
  try {
    await env.DB.prepare(
      `INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
       VALUES ('dreamgame', ?1, ?1, 6, 6, ?1)`,
    )
      .bind(at)
      .run();

    const { pages } = await ingest({ type: "due" });
    async function relay(sweep, products) {
      const { ticket } = pages.find(({ entry }) => entry.key === `dreamgame:us:${sweep}:p1`);
      const model = {
        PagingFilteringContext: { PageNumber: 1, PageSize: 24, TotalItems: 2, TotalPages: 1 },
        Products: products,
      };
      const body = `<html><body><script>this.Model = ${JSON.stringify(model)};</script></body></html>`;
      const result = await ingest({ type: "page", ticket, status: 200, body });
      expect(result).toMatchObject({ result: "written", changes: 2, rejected: 0 });
    }

    await relay("full", [product(pennyId, 50), product(freeId, 50)]);
    vi.setSystemTime(at + 1000);
    await relay("hot", [product(pennyId, 1), product(freeId, 0)]);

    const response = await call(`/v1/prices/dreamgame?ids=${pennyId},${freeId}&region=us`, { key });
    expect(response.status).toBe(200);
    const { items } = await response.json();
    expect(items).toMatchObject(
      [pennyId, freeId].map((productId) => ({
        productId,
        prices: [{ region: "us", checkedAt: new Date().toISOString() }],
      })),
    );
    [penny, free] = items.map(({ prices }) => prices[0]);
  } finally {
    vi.useRealTimers();
  }
});

it("returns a one-cent DreamGame price for a 99% discount", () => {
  expect(penny).toMatchObject({
    status: "priced",
    price: { currency: "USD", initialMinor: 100, finalMinor: 1, discountPercent: 99 },
  });
});

it("bug 4f93becb: a confirmed 100% DreamGame discount returns a zero-dollar price", () => {
  expect(free).toMatchObject({
    status: "priced",
    price: { currency: "USD", initialMinor: 100, finalMinor: 0, discountPercent: 100 },
  });
});
