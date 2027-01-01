import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { PriceListingMessage } from "../../src/prices/types";
import { handleQueue } from "../../src/queue";
import { twoGameShardEntry, twoGameShardOf } from "../../src/stores/twogame/plan";
import { ADMIN_TOKEN, migrate } from "../helpers";

const region = { code: "us", currency: "USD" };
const old = { manifest: "a".repeat(64), revision: 1, price: "3.00" };
const newer = { manifest: "b".repeat(64), revision: 2, price: "2.10" };
const queue = {
  send: vi.fn<(body: unknown, options?: unknown) => Promise<void>>().mockResolvedValue(undefined),
  sendBatch: vi.fn(async () => {}),
};
const forbiddenFetch = vi.fn(async (request: unknown) => {
  throw new Error(`Unexpected outbound fetch: ${String(request)}`);
});
let key: string;
let apiRequests = 0;
const background: Promise<void>[] = [];

function runtime(db = env.DB) {
  return {
    ...env,
    DB: db,
    METERING: { writeDataPoint() {} },
    REFRESH_QUEUE: queue as unknown as Queue,
    PRICE_ALERT_QUEUE: queue as unknown as Queue,
    STEAM_NEWS_QUEUE: queue as unknown as Queue,
  };
}

async function request(path: string, init?: RequestInit) {
  const ctx = createExecutionContext();
  // Use a fresh cache key for each read of the price API.
  const response = await worker.fetch(
    new Request(`https://read-${++apiRequests}.test${path}`, init),
    runtime(),
    ctx,
  );
  background.push(waitOnExecutionContext(ctx));
  return response;
}

beforeAll(async () => {
  vi.stubGlobal("fetch", forbiddenFetch);
  await migrate();
  const account = await request("/v1/admin/accounts", {
    method: "POST",
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Synthetic 2Game account" }),
  });
  expect(account.status).toBe(201);
  key = (await account.json<{ key: { secret: string } }>()).key.secret;
  await env.DB.prepare(
    `INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
     VALUES ('2game', ?1, ?1, 6, 6, ?1)`,
  )
    .bind(Date.now() - 60_000)
    .run();
});

afterEach(async () => {
  await Promise.all(background.splice(0));
});

afterAll(() => {
  vi.unstubAllGlobals();
  expect(forbiddenFetch).not.toHaveBeenCalled();
});

it.each([
  { productId: "ztorm-10030", leadMs: 1 },
  { productId: "ztorm-10002", leadMs: 0 },
])(
  "retries a new book read $leadMs ms before the previous book's stored observation",
  async ({ productId, leadMs }) => {
    const shard = twoGameShardOf(productId);
    const at = Date.now();
    const from = Math.floor(at / 1000) - 60;
    const reads: string[] = [];
    const queued = queue.send.mock.calls.length;

    async function deliver(book: typeof old, now: number, db = env.DB, attempts = 1) {
      const entry = twoGameShardEntry(region, book.manifest, shard);
      const body: PriceListingMessage = {
        kind: "price.listing",
        store: "2game",
        region: region.code,
        sweep: "full",
        sweepAt: at,
        first: false,
        entry,
      };
      const message = {
        body,
        attempts,
        ack: vi.fn(),
        retry: vi.fn<(options: { delaySeconds: number }) => void>(),
      };
      await handleQueue({ messages: [message] } as unknown as MessageBatch, runtime(db), {
        now: () => now,
        fetcher: forbiddenFetch,
        fetchEntry: async (requested) => {
          expect(requested.url).toBe(entry.url);
          reads.push(book.manifest);
          return Response.json({
            release: book.manifest,
            prices: {
              status: "ok",
              scope: { store: "US", currency: "USD" },
              release: {
                manifestSha256: book.manifest,
                generatedAt: from,
                revision: book.revision,
                horizonUntil: from + 3600,
              },
              parents: {
                [productId]: {
                  parentId: productId,
                  status: "priced",
                  choices: [
                    {
                      childId: productId,
                      segments: [{ from, until: from + 600, price: book.price, compareAt: "9.99" }],
                    },
                  ],
                },
              },
            },
          });
        },
      });
      return message;
    }

    async function state() {
      const manifest = await env.DB.prepare(
        "SELECT manifest FROM twogame_shard_release WHERE region = 'us' AND shard = ?",
      )
        .bind(shard)
        .first<string>("manifest");
      const response = await request(`/v1/prices/2game/${productId}?region=us`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Read-Cache")).toBe("miss");
      const { prices } = await response.json<{
        prices: { checkedAt: string; price: { finalMinor: number } }[];
      }>();
      const history = await env.DB.prepare(
        "SELECT final_minor FROM game_price_snapshot WHERE store = '2game' AND region = 'us' AND product_id = ? ORDER BY observed_at",
      )
        .bind(productId)
        .raw<number[]>();
      return {
        manifest,
        checkedAt: prices[0].checkedAt,
        price: prices[0].price.finalMinor,
        history: history.flat(),
      };
    }

    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pausedDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch")
          return async (batch: D1PreparedStatement[]) => {
            waiting.resolve();
            await resume.promise;
            return target.batch(batch);
          };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const pending = deliver(newer, at - leadMs, pausedDb);
    try {
      await Promise.race([
        waiting.promise,
        pending.then(() => {
          throw new Error("newer delivery finished before its price batch");
        }),
      ]);
      const previous = await deliver(old, at);
      expect(previous.ack).toHaveBeenCalledOnce();
      expect(previous.retry).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
    }
    const conflicted = await pending;
    expect(await state()).toEqual({
      manifest: old.manifest,
      checkedAt: new Date(at).toISOString(),
      price: 300,
      history: [300],
    });
    expect(conflicted.retry).toHaveBeenCalledOnce();
    expect(conflicted.ack).not.toHaveBeenCalled();

    const [{ delaySeconds }] = conflicted.retry.mock.calls[0];
    expect(delaySeconds).toBeGreaterThan(0);
    const retryAt = at + delaySeconds * 1000;
    const retried = await deliver(newer, retryAt, env.DB, 2);
    expect(retried.ack).toHaveBeenCalledOnce();
    expect(retried.retry).not.toHaveBeenCalled();
    expect(await state()).toEqual({
      manifest: newer.manifest,
      checkedAt: new Date(retryAt).toISOString(),
      price: 210,
      history: [300, 210],
    });

    const delayed = await deliver(old, retryAt + 1);
    expect(delayed.ack).toHaveBeenCalledOnce();
    expect(delayed.retry).not.toHaveBeenCalled();
    const reread = await deliver(newer, retryAt + 2);
    expect(reread.ack).toHaveBeenCalledOnce();
    expect(reread.retry).not.toHaveBeenCalled();
    expect(await state()).toEqual({
      manifest: newer.manifest,
      checkedAt: new Date(retryAt + 2).toISOString(),
      price: 210,
      history: [300, 210],
    });
    expect(reads).toEqual([
      newer.manifest,
      old.manifest,
      newer.manifest,
      old.manifest,
      newer.manifest,
    ]);
    expect(queue.send.mock.calls.slice(queued)).toEqual([
      [{ kind: "price.slugs", store: "2game", productIds: [productId] }, { contentType: "json" }],
    ]);
  },
);
