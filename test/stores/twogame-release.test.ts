import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { LISTING_DISPATCH } from "../../src/prices/listing-dispatch";
import type { PriceListingMessage } from "../../src/prices/types";
import {
  twoGameManifestEntry,
  twoGameShardEntry,
  twoGameShardOf,
} from "../../src/stores/twogame/plan";
import { call, createAccount, migrate } from "../helpers";

const us = { code: "us", currency: "USD" };
const t = Date.parse("2026-12-02T12:00:00Z");
const from = t / 1000 - 600;
const until = t / 1000 + 600;
const free = { from, until, price: "0.00", compareAt: "9.99", off: "100.000" };
const paid = { ...free, price: "2.10", off: "79" };
const invalid = { ...free, off: "99.999999999999999999" };
const old = { release: "f".repeat(64), generatedAt: from, revision: 1 };
const current = { release: "a".repeat(64), generatedAt: from + 60, revision: 2 };
const pages: PriceListingMessage[] = [];
const queue = {
  send: vi.fn(),
  sendBatch: async (batch: { body: PriceListingMessage }[]) => {
    pages.push(...batch.map(({ body }) => body));
  },
} as unknown as Queue;
let key: string;

async function deliver(body: PriceListingMessage | { kind: typeof LISTING_DISPATCH }) {
  const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await worker.queue({ messages: [message] } as unknown as MessageBatch, {
    ...env,
    REFRESH_QUEUE: queue,
  });
  expect(message.retry).not.toHaveBeenCalled();
  expect(message.ack).toHaveBeenCalledOnce();
}

const replies = new Map<string, () => Promise<Response>>();
beforeAll(async () => {
  vi.setSystemTime(t - 240_000);
  await migrate();
  key = (await createAccount()).key;
  await env.DB.prepare(`INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
    VALUES ('2game', ?1, ?1, 6, 6, ?1)`)
    .bind(Date.now())
    .run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const reply = replies.get(String(url));
    if (!reply) throw new Error(`Unexpected request to ${url}`);
    return reply();
  });
  const entry = twoGameManifestEntry(us);
  replies.set(entry.url, async () => Response.json({ status: "ok", ...old }));
  await deliver({
    kind: "price.listing",
    store: "2game",
    region: "us",
    sweep: "full",
    sweepAt: Date.now(),
    first: true,
    entry,
  });
  for (let i = 0; i < 3; i++) {
    vi.setSystemTime(Date.now() + 60_000);
    await deliver({ kind: LISTING_DISPATCH });
  }
  expect(pages.map((page) => page.entry)).toEqual(
    Array.from({ length: 64 }, (_, n) => twoGameShardEntry(us, old.release, n)),
  );
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function read(
  id: string,
  book: typeof old,
  segments: (typeof free)[],
  hold?: { started: () => void; wait: Promise<void> },
) {
  const shard = twoGameShardOf(id);
  const entry = twoGameShardEntry(us, book.release, shard);
  replies.set(entry.url, async () => {
    hold?.started();
    await hold?.wait;
    return Response.json({
      release: book.release,
      prices: {
        status: "ok",
        scope: { store: "US", currency: "USD" },
        release: { ...book, manifestSha256: book.release, horizonUntil: until + 600 },
        parents: { [id]: { parentId: id, status: "priced", choices: [{ childId: id, segments }] } },
      },
    });
  });
  const scheduled = pages[shard];
  return deliver(
    scheduled.entry.url === entry.url ? scheduled : { ...scheduled, entry, sweepAt: t },
  );
}

async function price(id: string) {
  const response = await call(`/v1/prices/2game/${id}?region=us`, { key });
  expect(response.status).toBe(200);
  const { prices } = await response.json<{ prices: unknown[] }>();
  return prices[0];
}

async function history(id: string) {
  const result = await env.DB.prepare(
    "SELECT final_minor FROM game_price_snapshot WHERE store = '2game' AND region = 'us' AND product_id = ? ORDER BY observed_at",
  )
    .bind(id)
    .raw<number[]>();
  return result.flat();
}

it.each([
  ["paid", "ztorm-10030", paid],
  ["rejected", "ztorm-10002", invalid],
] as const)("ignores a delayed giveaway after a newer %s book", async (_, id, segment) => {
  vi.setSystemTime(t - 1);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = read(id, old, [free], { started: started.resolve, wait: release.promise });
  await started.promise;
  const expected = segment === paid ? [210] : [];
  try {
    vi.setSystemTime(t);
    await read(id, current, [segment]);
    expect(await history(id)).toEqual(expected);
  } finally {
    vi.setSystemTime(t + 1);
    release.resolve();
    await pending;
  }
  expect.soft(await history(id)).toEqual(expected);
  if (segment === paid) {
    expect(await price(id)).toMatchObject({
      status: "priced",
      checkedAt: new Date(t).toISOString(),
      price: { finalMinor: 210 },
    });
  } else {
    const response = await call(`/v1/prices/2game/${id}?region=us`, { key });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_tracked" } });
  }
});

it("allows a new giveaway after paid and a retry of the same book", async () => {
  const id = "ztorm-10025";
  vi.setSystemTime(t);
  await read(id, old, [paid]);
  vi.setSystemTime(t + 1);
  await read(id, current, [free]);
  vi.setSystemTime(t + 2);
  await read(id, current, [free]);
  expect(await price(id)).toMatchObject({
    checkedAt: new Date(t + 2).toISOString(),
    price: { finalMinor: 0, discountPercent: 100 },
  });
  expect(await history(id)).toEqual([210, 0]);
});

it("still reads an untouched shard of the old book and moves past its expired zero", async () => {
  vi.setSystemTime(t);
  await read("ztorm-10004", current, [paid]);
  const id = "ztorm-10008";
  const segments = [
    { ...free, until: t / 1000 + 1 },
    { ...paid, from: t / 1000 + 1 },
  ];
  await read(id, old, segments);
  vi.setSystemTime(t + 1000);
  await read(id, old, segments);
  expect(await price(id)).toMatchObject({ status: "priced", price: { finalMinor: 210 } });
  expect(await history(id)).toEqual([0, 210]);
});

it("keeps the previous paid confirmation when a higher revision rejects the zero", async () => {
  const id = "ztorm-10005";
  vi.setSystemTime(t - 1);
  await read(id, old, [paid]);
  vi.setSystemTime(t);
  await read(id, current, [invalid]);
  vi.setSystemTime(t + 1);
  // Same generation second and sweep as current, but an earlier revision.
  await read(id, { ...current, release: "b".repeat(64), revision: 1 }, [free]);
  expect(await price(id)).toMatchObject({
    checkedAt: new Date(t - 1).toISOString(),
    price: { finalMinor: 210 },
  });
  expect(await history(id)).toEqual([210]);
});

it("leaves an expired giveaway stale until another observation", async () => {
  const id = "ztorm-10006";
  vi.setSystemTime(t);
  await read(id, current, [free]);
  vi.setSystemTime(until * 1000);
  expect(await price(id)).toMatchObject({ status: "stale", price: null });
  expect(await history(id)).toEqual([0]);
});

it("orders paid books by generation even with the same revision and sweep", async () => {
  const id = "ztorm-10007";
  const earlier = { ...current, release: "c".repeat(64), generatedAt: from };
  const regular = { ...paid, price: "3.00", off: "70" };
  vi.setSystemTime(t);
  await read(id, earlier, [regular]);
  vi.setSystemTime(t + 1);
  await read(id, current, [paid]);
  vi.setSystemTime(t + 2);
  await read(id, earlier, [regular]);
  expect(await price(id)).toMatchObject({
    checkedAt: new Date(t + 1).toISOString(),
    price: { finalMinor: 210 },
  });
  expect(await history(id)).toEqual([300, 210]);
});

it("protects a paid price written before release tracking until a fresh book arrives", async () => {
  const id = "ztorm-12009";
  vi.setSystemTime(t);
  await read(id, current, [paid]);
  // The previous Worker stored the price and its check, without recording a release.
  await env.DB.prepare("DELETE FROM twogame_shard_release WHERE region = 'us' AND shard = ?")
    .bind(twoGameShardOf(id))
    .run();
  vi.setSystemTime(t + 1000);
  await read(id, old, [free]);
  expect(await history(id)).toEqual([210]);
  vi.setSystemTime(t + 2000);
  await read(id, { ...current, generatedAt: t / 1000 + 1, release: "d".repeat(64) }, [free]);
  expect(await history(id)).toEqual([210, 0]);
});
