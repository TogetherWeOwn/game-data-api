import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { DAY_MS } from "../src/prices/engine";
import { BASE, migrate } from "./helpers";

const bindings = {
  ...env,
  INGEST_KEY_HUMBLE: "test-collector-key",
  INGEST_TICKET_SECRET: "test-ticket-secret",
};

async function ingest(message) {
  const body = JSON.stringify(message);
  const now = Date.now();
  const request = new Request(`${BASE}/v1/ingest/humble`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GDA-Timestamp": String(now),
      "X-GDA-Signature": await signIngest(bindings.INGEST_KEY_HUMBLE, now, "humble", body),
    },
    body,
  });
  const response = await worker.fetch(request, bindings, createExecutionContext());
  expect(response.status).toBe(200);
  return response.json();
}

async function search(card) {
  const { pages } = await ingest({ type: "due" });
  const { ticket } = pages.find(({ entry }) => entry.key === "humble:us:full:bestselling:1");
  const reply = await ingest({
    type: "page",
    ticket,
    status: 200,
    body: `<html><body><p>1 of 1 products viewed</p>
      <div data-testid="product-card">${card}</div></body></html>`,
  });
  expect(reply.result).toBe("unchanged");
  expect(reply.next).toHaveLength(1);
  return reply.next.map(({ entry }) => entry);
}

const product = '<a data-testid="product-link" href="/store/alpha">Alpha</a>';
const related = '<a href="/store/beta">Also available in the Beta bundle</a>';
const expected = [
  { key: "humble:us:product:alpha", url: "https://www.humblebundle.com/store/alpha" },
];
let productFirst;
let relatedFirst;

beforeAll(async () => {
  await migrate();
  const now = Date.parse("2026-12-05T12:00:00Z");
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('humble', ?1, ?1)",
  )
    .bind(now - DAY_MS)
    .run();

  // Use separate daily sweeps so each card gets a fresh search ticket.
  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    productFirst = await search(product + related);
    vi.setSystemTime(now + DAY_MS);
    relatedFirst = await search(related + product);
  } finally {
    vi.useRealTimers();
  }
});

it("queues the Humble card's product when its marked link comes first", () => {
  expect(productFirst).toEqual(expected);
});

it("bug 1ad3120f: queues the marked Humble product despite an earlier bundle link", () => {
  expect(relatedFirst).toEqual(expected);
});
