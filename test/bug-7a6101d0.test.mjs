import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { HOUR_MS } from "../src/prices/engine";
import { BASE, call, createAccount, migrate } from "./helpers";

const bindings = {
  ...env,
  INGEST_KEY_GAMESPORIUM: "test-collector-key",
  INGEST_TICKET_SECRET: "test-ticket-secret",
};

async function ingest(message) {
  const body = JSON.stringify(message);
  const at = Date.now();
  const request = new Request(`${BASE}/v1/ingest/gamesporium`, {
    method: "POST",
    headers: {
      "X-GDA-Timestamp": String(at),
      "X-GDA-Signature": await signIngest(bindings.INGEST_KEY_GAMESPORIUM, at, "gamesporium", body),
    },
    body,
  });
  const response = await worker.fetch(request, bindings, createExecutionContext());
  expect(response.status).toBe(200);
  return response.json();
}

async function sweep(key, reverse) {
  const { pages } = await ingest({ type: "due" });
  function product(id, handle, otherCountry) {
    const variants = [
      { id: 2 * id - 1, option1: "DE", option2: "Steam", price: "10.00", available: true },
      { id: 2 * id, option1: otherCountry, option2: "GOG", price: "20.00", available: true },
    ];
    return { id, handle, title: handle, variants: reverse ? variants.reverse() : variants };
  }
  // Keep the first page large enough for the store's 100-product canary.
  const products = Array.from({ length: 100 }, (_, i) => product(i + 1, `game-${i}`, "FR"));
  products.push(product(101, "dual", "DE"));
  const outcome = await ingest({
    type: "page",
    ticket: pages[0].ticket,
    status: 200,
    body: JSON.stringify({ products }),
  });
  expect(["written", "unchanged"]).toContain(outcome.result);

  const response = await call("/v1/prices/gamesporium?region=de&limit=101", { key });
  expect(response.status).toBe(200);
  const { items } = await response.json();
  return Object.fromEntries(items.map(({ productId, price }) => [productId, price?.finalMinor]));
}

let original, reversed;
beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "internal" });
  const start = Date.parse("2026-12-20T00:00:00Z");
  await env.DB.prepare(
    `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at)
     VALUES ('gamesporium', ?1, ?2, ?2, 6, 6, ?2)`,
  )
    .bind(start - 6 * HOUR_MS, start - HOUR_MS)
    .run();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    original = await sweep(key, false);
    vi.setSystemTime(start + 12 * HOUR_MS);
    reversed = await sweep(key, true);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the German price when the French and German variants swap places", () => {
  expect([original["game-0"], reversed["game-0"]]).toEqual([1000, 1000]);
});

it("bug 7a6101d0: swapping two German variants must not change the published price", () => {
  expect(reversed.dual).toBe(original.dual);
});
