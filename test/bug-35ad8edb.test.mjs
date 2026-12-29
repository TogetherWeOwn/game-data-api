import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { dueListingMessages } from "../src/prices/listing";
import { eshopAdapter } from "../src/stores/eshop/adapter";
import { migrate } from "./helpers";

const start = Date.parse("2026-12-10T00:07:00Z");
const ninetyNine = "0.99 TO 0.99";
const dollars = "1.00 TO 1.98";
const halves = ["1.00 TO 1.49", "1.50 TO 1.98"];

function range(params) {
  const filters = new URLSearchParams(params).get("filters");
  return filters.match(/regularPrice:([\d.]+ TO [\d.]+)/)[1];
}

function ranges(job) {
  return JSON.parse(job.entry.init.body).requests.map(({ params }) => range(params));
}

function algoliaPage(requests, dollarCount) {
  return Response.json({
    results: requests.map(({ params }) => {
      const price = range(params);
      if (price !== ninetyNine && price !== dollars) return { params, nbHits: 0, hits: [] };
      const cents = price === ninetyNine ? 99 : 149;
      const nbHits = price === ninetyNine ? 1001 : dollarCount;
      const hits = Array.from({ length: Math.min(nbHits, 1000) }, (_, i) => ({
        nsuid: String(70010000000000 + cents * 1000 + i),
        title: `Game ${cents}-${i}`,
        eshopDetails: { regularPrice: cents / 100, currency: "USD", isPurchasable: true },
      }));
      return { params, nbHits, hits };
    }),
  });
}

async function replay(at, dollarCountOnRetry) {
  const { messages } = await dueListingMessages(env, eshopAdapter, at);
  const body = messages.find(
    (job) => job.region === "us" && job.sweep === "full" && ranges(job).includes(dollars),
  );
  expect(body).toBeDefined();
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  const fetch = vi.spyOn(globalThis, "fetch");
  const ack = vi.fn();
  const retry = vi.fn();
  const sendBatch = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error("refresh queue unavailable"));
  const queued = () =>
    sendBatch.mock.calls.flatMap(([batch]) => batch.flatMap((message) => ranges(message.body)));
  const deliver = (attempts, dollarCount) => {
    fetch.mockImplementation(async (_, init) =>
      algoliaPage(JSON.parse(init.body).requests, dollarCount),
    );
    return worker.queue(
      { queue: "test-refresh", messages: [{ id: "listing", body, attempts, ack, retry }] },
      { ...env, REFRESH_QUEUE: { sendBatch } },
    );
  };
  try {
    await deliver(1, 1001);
    expect(retry).toHaveBeenCalledOnce();
    expect(ack).not.toHaveBeenCalled();
    expect(queued().sort()).toEqual([...Array(4).fill(ninetyNine), ...halves]);

    sendBatch.mockClear();
    clock.mockReturnValue(at + retry.mock.calls[0][0].delaySeconds * 1000);
    await deliver(2, dollarCountOnRetry);
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
    const sent = queued();
    expect(sent.filter((price) => price === ninetyNine)).toHaveLength(4);
    return sent.filter((price) => price !== ninetyNine).sort();
  } finally {
    fetch.mockRestore();
    clock.mockRestore();
  }
}

// Keep delivery and setup checks outside the expected failure.
let unchanged;
let narrowed;
beforeAll(async () => {
  await migrate();
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('eshop', ?1, ?1)",
  )
    .bind(start - 1)
    .run();
  unchanged = await replay(start, 1001);
  narrowed = await replay(start + eshopAdapter.sweepEveryMs, 1000);
});

it("retries both halves of the eShop price range when both queries still overflow", () => {
  expect(unchanged).toEqual(halves);
});

it("bug 35ad8edb: retries both pending eShop price ranges when only the 99-cent query still overflows", () => {
  expect(narrowed).toEqual(halves);
});
