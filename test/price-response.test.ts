import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { bucketCheckKey, bucketOf, HOUR_MS } from "../src/prices/engine";
import { BLOCK_BACKOFF_MS, getStoreHealth } from "../src/prices/health";
import { readEntry, refreshListingEntry } from "../src/prices/listing";
import { readSlugRedirects } from "../src/prices/slugs";
import { handleQueue } from "../src/queue";
import { indieGalaAdapter } from "../src/stores/indiegala/adapter";
import { twoGameAdapter } from "../src/stores/twogame/adapter";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const start = Date.parse("2026-12-02T12:00:00Z");
const entry = indieGalaAdapter.listingPlan(indieGalaAdapter.regions[0])[0];

function refused(cancel: () => Promise<void>) {
  return new Response(new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 }), {
    status: 429,
  });
}

it("acks a 2Game 429 and pauses slug reads for an hour even when cancellation rejects", async () => {
  const body = { kind: "price.slugs" as const, store: "2game", productIds: ["ztorm-1", "ztorm-2"] };
  const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  const warn = vi.spyOn(console, "warn");
  onTestFinished(() => warn.mockRestore());
  const cancel = vi.fn(async () => {
    throw new Error("cleanup failed");
  });
  const fetchSlug = vi.fn(async () => refused(cancel));
  await handleQueue({ queue: "refresh", messages: [message] } as unknown as MessageBatch, env, {
    fetcher: vi.fn(),
    fetchSlug,
    now: () => start,
  });
  expect(message.retry).not.toHaveBeenCalled();
  expect(message.ack).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith({
    event: "slug_reads_stopped",
    store: "2game",
    signal: "http_429",
  });
  const until = start + HOUR_MS;
  expect(await readSlugRedirects(env, twoGameAdapter, body, fetchSlug, () => until - 1)).toEqual({
    read: 0,
    slugs: 0,
    stopped: "cooldown",
  });
  expect(fetchSlug).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();

  const redirect = async () =>
    new Response(new ReadableStream<Uint8Array>({ cancel }), {
      status: 308,
      headers: { Location: "/en-us/product/example-steam-key" },
    });
  expect(await readSlugRedirects(env, twoGameAdapter, body, redirect, () => until)).toEqual({
    read: 2,
    slugs: 2,
    stopped: null,
  });
  expect(cancel).toHaveBeenCalledTimes(3);
});

it("records repeated IndieGala 429s and respects backoff even when cancellation rejects", async () => {
  const cancel = vi.fn(async () => {
    throw new Error("cleanup failed");
  });
  const fetcher = vi.fn(async () => refused(cancel));
  const refresh = (at: number) =>
    refreshListingEntry(
      env,
      indieGalaAdapter,
      {
        kind: "price.listing",
        store: "indiegala",
        region: "us",
        entry,
        sweep: "full",
        sweepAt: at,
        first: true,
      },
      fetcher,
      () => at,
    );

  let at = start;
  for (const [index, delay] of BLOCK_BACKOFF_MS.entries()) {
    expect(await refresh(at)).toMatchObject({
      result: "blocked",
      storeCalls: 1,
      priceRowsWritten: 0,
    });
    expect(await getStoreHealth(env.DB, "indiegala")).toMatchObject({
      last_signal: "classified_blocked_429",
      consecutive_blocks: index + 1,
      blocked_until: at + delay,
    });
    at += delay;
    expect((await refresh(at - 1)).result).toBe("skipped_backoff");
    expect(fetcher).toHaveBeenCalledTimes(index + 1);
    expect(cancel).toHaveBeenCalledTimes(index + 1);
  }
});

it("keeps the Steam sample's HTTP diagnostic after slow, rejected cleanup", async () => {
  const bucket = bucketOf("1091500");
  const productIds = ["1091500"];
  const sample = { everyHours: 12, regions: ["us"], products: { steam: productIds } };
  await env.DB.prepare(`INSERT INTO store_canary
    (store, last_run_at, last_pass_at, runs, passes, enabled_at)
    VALUES ('steam', ?1, ?1, 6, 6, ?1)`)
    .bind(start)
    .run();
  const body = {
    kind: "price.refresh",
    store: "steam",
    region: "us",
    bucket,
    productIds,
    scheduledAt: start,
  };
  const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  let now = start;
  const cancel = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    now += 500;
    throw new Error("cleanup failed");
  });
  await handleQueue(
    { queue: "refresh", messages: [message] } as unknown as MessageBatch,
    { ...env, STAGING_PRICE_SAMPLE: sample },
    { fetcher: async () => refused(cancel), now: () => now },
  );
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(message.retry).not.toHaveBeenCalled();
  expect(message.ack).toHaveBeenCalledOnce();
  expect(
    await env.DB.prepare(
      "SELECT last_error, checked_at FROM price_check WHERE store = 'steam' AND region = 'us' AND check_key = ?",
    )
      .bind(bucketCheckKey(bucket))
      .first(),
  ).toEqual({ last_error: "http_429", checked_at: start + 500 });
  expect(await getStoreHealth(env.DB, "steam")).toMatchObject({
    last_signal: "http_429",
    blocked_until: start + 500 + BLOCK_BACKOFF_MS[0],
  });
});

it("reads a successful IndieGala stream without cancelling it", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("<rss></rss>"));
      controller.close();
    },
    cancel,
  });
  expect(await readEntry(indieGalaAdapter, async () => new Response(body), entry)).toBe(
    "<rss></rss>",
  );
  expect(cancel).not.toHaveBeenCalled();
});
