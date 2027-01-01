import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { BASE, call, createAccount, migrate } from "./helpers";

const now = Date.parse("2026-12-03T12:00:00Z");
const saleEnd = "2026-12-03T12:30:00.000Z";
const collector = {
  ...env,
  BATTLENET_INGEST: "on",
  INGEST_KEY_BATTLENET: "test-collector-key",
  INGEST_TICKET_SECRET_BATTLENET: "test-ticket-secret",
};

async function ingest(payload) {
  const body = JSON.stringify(payload);
  const signature = await signIngest(collector.INGEST_KEY_BATTLENET, now, "battlenet", body);
  const request = new Request(`${BASE}/v1/ingest/battlenet`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GDA-Timestamp": String(now),
      "X-GDA-Signature": signature,
    },
    body,
  });
  const response = await worker.fetch(request, collector, createExecutionContext());
  expect(response.status).toBe(200);
  return response.json();
}

function relay(ticket, items) {
  const row = `0:${JSON.stringify({ collection: { items } })}\n`;
  const body = `<script>self.__next_f.push([1,${JSON.stringify(row)}])</script>`;
  return ingest({ type: "page", ticket, status: 200, body });
}

function card(id, expiresAtMs) {
  return {
    title: `Test Game ${id}`,
    slug: `test-game-${id}`,
    productIds: [id],
    price: { currency: "USD", raw: 5, fullAmount: "$$10.00", discountPercentage: 50 },
    expiresAtMs,
  };
}

let expiryFirst;
let expiryLast;

beforeAll(async () => {
  await migrate();
  await env.DB.prepare(
    `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at)
     VALUES ('battlenet', ?1, ?2, ?2, 6, 6, ?2)`,
  )
    .bind(now - DAY_MS, now - HOUR_MS)
    .run();

  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    const { pages } = await ingest({ type: "due" });
    const home = pages.find(({ entry }) => entry.url === "https://us.shop.battle.net/en-us");
    const { next } = await relay(home.ticket, [{ destination: "/family/test-games" }]);
    const end = Date.parse(saleEnd);
    const result = await relay(next[0].ticket, [
      card(101, end),
      card(101, null),
      card(102, null),
      card(102, end),
    ]);
    expect(result).toMatchObject({ result: "written", changes: 2, rejected: 0 });
  } finally {
    vi.useRealTimers();
  }

  const { key } = await createAccount({ plan: "business" });
  async function history(id) {
    const response = await call(`/v1/prices/battlenet/${id}/history?region=us`, { key });
    expect(response.status).toBe(200);
    const { changes } = await response.json();
    expect(changes).toMatchObject([
      { status: "priced", price: { currency: "USD", finalMinor: 500, discountPercent: 50 } },
    ]);
    expect(changes[0]).toHaveProperty("saleEndsAt");
    return changes[0];
  }
  expiryFirst = await history(101);
  expiryLast = await history(102);
});

it("reports the Battle.net sale end when the first matching card gives it", () => {
  expect(expiryFirst.saleEndsAt).toBe(saleEnd);
});

it("bug 290fff3f: price history keeps the Battle.net sale end when only the second matching card gives it", () => {
  expect(expiryLast.saleEndsAt).toBe(saleEnd);
});
