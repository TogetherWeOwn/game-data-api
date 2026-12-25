import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { smokeOpeningCohort } from "../scripts/smoke-winter-sale";
import { handleQueue } from "../src/queue";
import { bucketOf, HOUR_MS, manifestKey } from "../src/prices/engine";
import { recordBlock } from "../src/prices/health";
import {
  STEAM_OPENING_BUCKET,
  STEAM_OPENING_DEADLINE,
  STEAM_OPENING_SLOT,
  steamOpeningRetryDelay,
} from "../src/prices/heat";
import { refreshBucket, type Fetcher } from "../src/prices/refresh";
import { runScheduler } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import type { PriceRefreshMessage } from "../src/prices/types";
import { call, createAccount, migrate } from "./helpers";

const slot = Date.parse("2026-12-17T18:07:00.000Z");
const appIds = ["1245620", "620"];

function message(
  region: string,
  productIds = appIds,
  bucket = STEAM_OPENING_BUCKET,
  scheduledAt = slot,
): PriceRefreshMessage {
  return { kind: "price.refresh", store: "steam", region, bucket, productIds, scheduledAt };
}

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM job_lease WHERE name = ?").bind(`steam-sale-opening:${slot}`),
    env.DB.prepare("DELETE FROM store_health WHERE store = 'steam'"),
    env.DB.prepare(
      "INSERT OR REPLACE INTO store_canary (store, last_run_at, enabled_at) VALUES ('steam', ?1, ?1)",
    ).bind(slot - HOUR_MS),
  ]);
  const normalApp = Array.from({ length: 128 }, (_, index) => String(10_000 + index)).find(
    (id) => bucketOf(id) % 24 === 18,
  )!;
  await env.DATA.put(
    manifestKey("steam"),
    JSON.stringify({
      store: "steam",
      generatedAt: slot - 2 * HOUR_MS,
      firstGeneratedAt: slot - 2 * HOUR_MS,
      productIds: [...appIds, normalApp],
      sources: [],
    }),
  );
});

function captureQueue(failOpening = false) {
  const sent: PriceRefreshMessage[] = [];
  const sendBatch = async (batch: { body: PriceRefreshMessage }[]) => {
    if (failOpening && batch.some(({ body }) => body.bucket === STEAM_OPENING_BUCKET))
      throw new Error("fixture queue failure");
    sent.push(
      ...batch
        .map(({ body }) => body)
        .filter(({ kind, store }) => kind === "price.refresh" && store === "steam"),
    );
  };
  return { scheduledEnv: { ...env, REFRESH_QUEUE: { sendBatch } as unknown as Queue }, sent };
}

it("adds just four tracked app-market checks at 18:07 UTC even when the cron is delivered concurrently", async () => {
  expect(STEAM_OPENING_SLOT).toBe(slot);
  const { scheduledEnv, sent } = captureQueue();
  const opening = () => sent.filter(({ bucket }) => bucket === STEAM_OPENING_BUCKET);
  await runScheduler(scheduledEnv, slot - 1);
  await runScheduler(scheduledEnv, slot + 1);
  expect(opening()).toEqual([]);
  sent.length = 0;
  await Promise.all([runScheduler(scheduledEnv, slot), runScheduler(scheduledEnv, slot)]);
  expect(opening()).toEqual([message("us"), message("gb")]);
  const normal = sent.filter(({ bucket }) => bucket !== STEAM_OPENING_BUCKET);
  expect(normal).toContainEqual(expect.objectContaining({ region: "us", scheduledAt: slot }));
  expect(normal.flatMap(({ productIds }) => productIds)).not.toEqual(
    expect.arrayContaining(appIds),
  );
});

it("queues through a back-off for the consumer to wait out, honors a closed canary, releases a failed queue lease, and uses tracked IDs only", async () => {
  const { scheduledEnv, sent } = captureQueue();
  await recordBlock(env.DB, "steam", "fixture back-off", slot - 1);
  await runScheduler(scheduledEnv, slot);
  expect(sent).toEqual([message("us"), message("gb")]);
  const fetcher = vi.fn<Fetcher>();
  const waiting = await consume(message("us"), fetcher);
  expect(fetcher).not.toHaveBeenCalled();
  expect(waiting.ack).not.toHaveBeenCalled();
  const { delaySeconds } = waiting.retry.mock.calls[0][0] as { delaySeconds: number };
  expect(delaySeconds).toBeGreaterThanOrEqual(15 * 60 - 1);
  expect(delaySeconds).toBeLessThanOrEqual(15 * 60 + 30);
  sent.length = 0;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM store_health WHERE store = 'steam'"),
    env.DB.prepare("DELETE FROM job_lease WHERE name = ?").bind(`steam-sale-opening:${slot}`),
  ]);
  await env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'steam'").run();
  await runScheduler(scheduledEnv, slot);
  expect(sent).toEqual([]);
  await env.DB.prepare("UPDATE store_canary SET enabled_at = ? WHERE store = 'steam'")
    .bind(slot - 1)
    .run();
  await expect(runScheduler(captureQueue(true).scheduledEnv, slot)).rejects.toThrow(
    "price scheduling failed for: steam",
  );
  await env.DATA.put(
    manifestKey("steam"),
    JSON.stringify({
      store: "steam",
      generatedAt: slot - 2 * HOUR_MS,
      productIds: ["620"],
      sources: [],
    }),
  );
  await runScheduler(scheduledEnv, slot);
  expect(sent).toEqual([message("us", ["620"]), message("gb", ["620"])]);
});

function steamBody(region: string, ids: string[], discount = 0) {
  const us = region === "us";
  return Object.fromEntries(
    ids.map((id) => [
      id,
      {
        success: true,
        data: {
          price_overview: {
            currency: us ? "USD" : "GBP",
            initial: 1000,
            final: 1000 - 10 * discount,
            discount_percent: discount,
            final_formatted: `${us ? "$" : "£"}${10 - discount / 10}.00`,
          },
        },
      },
    ]),
  );
}

async function consume(body: PriceRefreshMessage, fetcher: Fetcher, at = slot) {
  const ack = vi.fn();
  const retry = vi.fn();
  await handleQueue(
    {
      queue: "refresh",
      messages: [{ body, ack, retry, attempts: 1 }],
    } as unknown as MessageBatch<unknown>,
    env,
    { fetcher, now: () => at },
  );
  return { ack, retry };
}

it("preserves good confirmations on a partial response, retries transient HTTP errors, and orders a concurrent normal read", async () => {
  const before = slot - 8 * 60_000;
  for (const region of ["us", "gb"]) {
    for (const id of appIds) {
      await refreshBucket(
        env,
        steamAdapter,
        message(region, [id], bucketOf(id), before),
        async () => Response.json(steamBody(region, [id])),
        () => before,
      );
    }
  }
  const { key } = await createAccount({ plan: "free" });
  const smoke = () => smokeOpeningCohort(key, (path, secret) => call(path, { key: secret }));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(slot - 1);
    expect((await smoke()).map(({ outcome }) => outcome)).toEqual(
      Array(4).fill("outside_opening_slot"),
    );

    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const [elden, portal] = appIds;
    const normal = refreshBucket(
      env,
      steamAdapter,
      message("us", [elden], bucketOf(elden), slot - HOUR_MS),
      async () => {
        started.resolve();
        await resume.promise;
        return Response.json(steamBody("us", [elden], 50));
      },
      () => slot - 1,
    );
    await started.promise;
    try {
      vi.setSystemTime(slot);
      const warn = vi.spyOn(console, "warn");
      const { ack, retry } = await consume(message("us"), async (url) => {
        const request = new URL(url);
        expect(request.origin).toBe("https://store.steampowered.com");
        expect(request.searchParams.get("cc")).toBe("us");
        expect(request.searchParams.get("appids")).toBe(appIds.join(","));
        return Response.json(steamBody("us", [elden]));
      });
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith({
        event: "steam_sale_opening_partial",
        region: "us",
        rejected: { availability: 1 },
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(portal);
    } finally {
      resume.resolve();
      // Recorded at its read time and followed by the opening read, which stays current.
      expect((await normal).changes).toBe(2);
    }

    const failure = await consume(message("gb"), async () => new Response(null, { status: 503 }));
    expect(failure.ack).not.toHaveBeenCalled();
    expect(failure.retry).toHaveBeenCalledOnce();
    const { delaySeconds } = failure.retry.mock.calls[0][0] as { delaySeconds: number };
    expect(delaySeconds).toBeGreaterThanOrEqual(15 * 60);
    expect(delaySeconds).toBeLessThanOrEqual(15 * 60 + 30);
    const retriedAt = slot + delaySeconds * 1000;
    vi.setSystemTime(retriedAt);
    const success = await consume(
      message("gb"),
      async () => Response.json(steamBody("gb", appIds, 50)),
      retriedAt,
    );
    expect(success.ack).toHaveBeenCalledOnce();
    expect(success.retry).not.toHaveBeenCalled();

    const evidence = await smoke();
    expect(evidence).toMatchObject([
      {
        ok: true,
        productId: elden,
        market: "us",
        currency: "USD",
        checkedAt: new Date(slot).toISOString(),
        finalMinor: 1000,
        source: `https://store.steampowered.com/app/${elden}/?cc=us`,
      },
      {
        ok: false,
        productId: portal,
        market: "us",
        outcome: "outside_opening_slot",
        checkedAt: new Date(before).toISOString(),
      },
      ...appIds.map((id) => ({
        ok: true,
        productId: id,
        market: "gb",
        currency: "GBP",
        finalMinor: 500,
        checkedAt: new Date(retriedAt).toISOString(),
        source: `https://store.steampowered.com/app/${id}/?cc=gb`,
      })),
    ]);
    expect(evidence.every(({ requestId }) => requestId)).toBe(true);
    const snapshots = await env.DB.prepare(
      "SELECT region, COUNT(*) AS changes FROM game_price_snapshot WHERE store = 'steam' AND observed_at >= ? GROUP BY region",
    )
      .bind(before + 1)
      .all();
    expect(snapshots.results).toEqual([
      { region: "gb", changes: 2 },
      { region: "us", changes: 2 },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps consumer guards on for opening jobs and leaves a completely failed Steam response blocked", async () => {
  const fetcher = vi.fn<Fetcher>(async () => Response.json({}));
  const malformed = await consume(message("us", [...appIds, "730"]), fetcher);
  expect(malformed.ack).toHaveBeenCalledOnce();
  expect(malformed.retry).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  await env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'steam'").run();
  await consume(message("us"), fetcher);
  expect(fetcher).not.toHaveBeenCalled();
  await env.DB.prepare("UPDATE store_canary SET enabled_at = ? WHERE store = 'steam'")
    .bind(slot - 1)
    .run();
  await consume(message("us"), fetcher);
  expect(fetcher).toHaveBeenCalledOnce();
  const signal = await env.DB.prepare(
    "SELECT last_signal FROM store_health WHERE store = 'steam'",
  ).first("last_signal");
  expect(signal).toBe("parse_rate_0_of_2");
  const backedOff = await consume(message("gb"), fetcher);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(backedOff.retry).toHaveBeenCalledOnce();
  await recordBlock(env.DB, "steam", "fixture second block", slot);
  const late = await consume(message("gb"), fetcher);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(late.ack).toHaveBeenCalledOnce();
  expect(late.retry).not.toHaveBeenCalled();
});

it("only schedules an opening retry that can finish before 18:30 UTC", () => {
  expect(STEAM_OPENING_DEADLINE).toBe(Date.parse("2026-12-17T18:30:00.000Z"));
  expect(steamOpeningRetryDelay(slot + 15 * 60_000, slot, 0)).toBe(900);
  expect(steamOpeningRetryDelay(null, slot, 5_000)).toBe(5);
  expect(steamOpeningRetryDelay(STEAM_OPENING_DEADLINE - 3 * 60_000, slot, 1)).toBeNull();
  expect(steamOpeningRetryDelay(null, STEAM_OPENING_DEADLINE, 0)).toBeNull();
});

it("still blocks an opening read with no priced app, even when one entry parses as unavailable", async () => {
  const fetcher = vi.fn<Fetcher>(async () => Response.json({ [appIds[0]]: { success: false } }));
  const { ack } = await consume(message("us"), fetcher);
  expect(fetcher).toHaveBeenCalledOnce();
  const health = await env.DB.prepare(
    "SELECT state, last_signal FROM store_health WHERE store = 'steam'",
  ).first();
  expect(health).toEqual({ state: "blocked", last_signal: "parse_rate_1_of_2" });
  expect(ack).not.toHaveBeenCalled();
});
