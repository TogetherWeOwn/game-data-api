import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { runScheduled } from "../src/index";
import {
  ADAPTERS,
  bucketOf,
  DAY_MS,
  HOUR_MS,
  manifestKey,
  type ProductManifest,
  utcDay,
} from "../src/prices/engine";
import { runScheduler } from "../src/prices/scheduler";
import * as overview from "../src/prices/overview";
import type {
  PriceArchiveMessage,
  PriceCanaryMessage,
  PriceListingMessage,
  PriceRefreshMessage,
  PriceSeedMessage,
} from "../src/prices/types";
import { migrate } from "./helpers";

const at = Date.parse("2026-12-03T20:07:00Z");
const freshnessKey = "store-health/price-freshness-v2.json";
type PriceWork =
  | PriceArchiveMessage
  | PriceCanaryMessage
  | PriceSeedMessage
  | PriceListingMessage
  | PriceRefreshMessage;

beforeAll(async () => {
  await migrate();
  // Keep the Steam seed due alongside daily refreshes and both EA sweeps.
  const manifest: ProductManifest = {
    store: "steam",
    generatedAt: at - DAY_MS,
    firstGeneratedAt: at - DAY_MS,
    productIds: ["9000880", "9000930", "9000630"],
    sources: [],
  };
  expect(manifest.productIds.map(bucketOf)).toEqual([20, 44, 21]);
  await env.DATA.put(manifestKey("steam"), JSON.stringify(manifest));
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('ea', ?1, ?1), ('steam', ?1, ?1)",
  )
    .bind(at - DAY_MS)
    .run();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function expectDueWork(sent: PriceWork[]) {
  // At 20:07 UTC, buckets 20 and 44 are due. Bucket 21 must wait until the next hour.
  const refreshes = sent.filter((body) => body.kind === "price.refresh");
  expect(refreshes).toHaveLength(12);
  for (const region of ["us", "gb", "de", "jp", "br", "ca"]) {
    const base = { kind: "price.refresh", store: "steam", region, scheduledAt: at };
    expect(refreshes).toContainEqual({ ...base, bucket: 20, productIds: ["9000880"] });
    expect(refreshes).toContainEqual({ ...base, bucket: 44, productIds: ["9000930"] });
  }

  const actual = sent
    .filter((body) => body.kind !== "price.refresh")
    .map((body) => {
      const key = `${body.kind}:${body.store}`;
      if (body.kind === "price.archive") return `${key}:${body.day}`;
      if (body.kind === "price.listing") return `${key}:${body.sweep}:${body.region}`;
      return key;
    });
  const expected = Object.values(ADAPTERS).flatMap(({ store, mode, fetchStep, canary }) => {
    const work = Array.from(
      { length: 7 },
      (_, i) => `price.archive:${store}:${utcDay(at - (i + 1) * DAY_MS)}`,
    );
    if (mode === "batch") work.push(`price.seed:${store}`);
    if (fetchStep === "direct" && canary) work.push(`price.canary:${store}`);
    return work;
  });
  for (const { code } of ADAPTERS.ea.regions) {
    expected.push(`price.listing:ea:full:${code}`, `price.listing:ea:hot:${code}`);
  }
  expect(expected.length).toBeGreaterThan(0);
  expect(actual).toHaveLength(expected.length);
  expect(new Set(actual).size).toBe(actual.length);
  expect(actual.sort()).toEqual(expected.sort());
}

async function priceQueue() {
  await env.DB.prepare("DELETE FROM job_lease").run();
  await env.DATA.delete(freshnessKey);
  const sent: PriceWork[] = [];
  const firstPrice = Promise.withResolvers<void>();
  const send = async (body: PriceWork) => {
    if (body.kind.startsWith("price.")) {
      sent.push(body);
      firstPrice.resolve();
    }
  };
  const queue = {
    send,
    async sendBatch(batch: MessageSendRequest<PriceWork>[]) {
      for (const { body } of batch) await send(body);
    },
  } as unknown as Queue;
  return { queue, sent, firstPrice };
}

it("queues all due price work once with a missing snapshot", async () => {
  const { queue, sent } = await priceQueue();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await runScheduler({ ...env, REFRESH_QUEUE: queue }, at, null);
  expectDueWork(sent);
});

it.each(["read", "conditional put"] as const)(
  "starts no further freshness I/O when a write times out during its %s",
  async (blocked) => {
    const { queue, sent, firstPrice } = await priceQueue();
    const legacyKey = "store-health/price-freshness.json";
    const otherSnapshot = { at: at - HOUR_MS, stores: ["ea"] };
    if (blocked === "conditional put") {
      await env.DATA.put(freshnessKey, JSON.stringify({ at: at - 2 * HOUR_MS, stores: [] }));
    }
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const write = vi.spyOn(overview, "writePriceFreshness");
    const get = env.DATA.get.bind(env.DATA);
    const put = env.DATA.put.bind(env.DATA);
    let reads = 0;
    let puts = 0;
    vi.spyOn(env.DATA, "get").mockImplementation(async (key, options) => {
      if (key === freshnessKey && ++reads === 1 && blocked === "read") {
        started.resolve();
        await release.promise;
      }
      return get(key, options);
    });
    vi.spyOn(env.DATA, "put").mockImplementation(async (key, value, options) => {
      if (key === freshnessKey && ++puts === 1 && blocked === "conditional put") {
        started.resolve();
        await release.promise;
      }
      return put(key, value, options);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = runScheduled(
      { ...env, REFRESH_QUEUE: queue, PRICE_ALERT_QUEUE: queue, STEAM_NEWS_QUEUE: queue },
      at,
    ).catch((error: unknown) => error);
    try {
      await Promise.all([started.promise, firstPrice.promise]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await run).toEqual(
        expect.objectContaining({ message: "scheduled jobs failed: price_freshness" }),
      );
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "cron_summary",
          jobs: expect.arrayContaining([
            expect.objectContaining({ name: "prices", outcome: "fulfilled" }),
            expect.objectContaining({ name: "price_freshness", error_class: "timeout" }),
          ]),
        }),
      );
      expectDueWork(sent);
      // The old deployment can still publish to the legacy key. In the CAS
      // case, another new invocation also replaces the ETag we originally read.
      await put(legacyKey, JSON.stringify(otherSnapshot));
      if (blocked === "conditional put") await put(freshnessKey, JSON.stringify(otherSnapshot));
    } finally {
      release.resolve();
      await run;
      await write.mock.results[0]?.value.catch(() => undefined);
    }
    try {
      const current = await get(freshnessKey);
      if (blocked === "read") expect(current).toBeNull();
      else expect(await current?.json()).toEqual(otherSnapshot);
      expect({ reads, puts }).toEqual({ reads: 1, puts: blocked === "read" ? 0 : 1 });
      expect((await overview.cachedPriceHealth(env, at)).ea.price_freshness).toBe("fresh");
    } finally {
      await env.DATA.delete([legacyKey, freshnessKey]);
    }
  },
);

it.each([
  ["resolved", null],
  ["early read", null],
  ["released but unfinished read", "timeout"],
  ["rejected", "d1_error"],
  ["pending", "timeout"],
  ["late read", "timeout"],
  ["late write", "timeout"],
] as const)("queues all due price work once (%s)", async (mode, errorClass) => {
  const { queue, sent, firstPrice } = await priceQueue();
  const release = Promise.withResolvers<void>();
  const read = vi.fn(async (statement: D1PreparedStatement) => {
    if (mode === "rejected") throw new Error("D1_ERROR: synthetic snapshot failure");
    if (mode !== "resolved" && mode !== "late write") await release.promise;
    return statement.all();
  });
  const prepare = env.DB.prepare.bind(env.DB);
  vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (!sql.includes("AS earliest_success_at")) return statement;
    return {
      bind: (...args: unknown[]) => ({ all: () => read(statement.bind(...args)) }),
    } as unknown as D1PreparedStatement;
  });
  const write = vi.spyOn(overview, "writePriceFreshness");
  const putting = Promise.withResolvers<void>();
  if (mode === "late write") {
    const put = env.DATA.put.bind(env.DATA);
    vi.spyOn(env.DATA, "put").mockImplementation(async (key, value, options) => {
      if (key === freshnessKey) {
        putting.resolve();
        await release.promise;
      }
      return put(key, value, options);
    });
  }
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const run = runScheduled({ ...env, REFRESH_QUEUE: queue }, at);
  if (errorClass === null) {
    // Let the entire operation finish with ample simulated budget remaining.
    if (mode === "early read") {
      await vi.advanceTimersByTimeAsync(1_000);
      release.resolve();
    }
    await run;
  } else {
    const failed = expect(run).rejects.toThrow(/^scheduled jobs failed: price_freshness$/);
    if (mode === "late write") {
      // The write has its own budget. Observe a real queue send while R2 is blocked.
      await Promise.all([putting.promise, firstPrice.promise]);
      expect(sent.length).toBeGreaterThan(0);
    }
    if (errorClass === "timeout") {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(warn).not.toHaveBeenCalledWith(
        expect.objectContaining({
          event: "price_schedule_input_unavailable",
          input: "price_freshness",
        }),
      );
      if (mode === "released but unfinished read") release.resolve();
      // Cross the deadline before the released read can resume. Release alone
      // does not imply completion, or measure how long D1 takes in production.
      vi.advanceTimersByTime(1);
    }
    await failed;
  }
  expect(read).toHaveBeenCalledOnce();
  const summary = log.mock.calls.find(([entry]) => entry?.event === "cron_summary")?.[0];
  expect(summary?.jobs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "prices", outcome: "fulfilled" }),
      expect.objectContaining({
        name: "price_freshness",
        ...(errorClass === null
          ? { outcome: "fulfilled" }
          : { outcome: "rejected", error_class: errorClass }),
      }),
    ]),
  );
  expectDueWork(sent);
  if (mode === "late read" || mode === "late write") {
    expect(await env.DATA.get(freshnessKey)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    release.resolve();
  }
  if (mode === "late read" || mode === "released but unfinished read") {
    await read.mock.results[0].value;
    await vi.advanceTimersByTimeAsync(0);
  }
  if (errorClass === null || mode === "late write") {
    expect(write).toHaveBeenCalledOnce();
    await expect(write.mock.results[0].value).resolves.toMatchObject({ r2_puts: 1 });
    expect(await (await env.DATA.get(freshnessKey))?.json()).toMatchObject({ at });
  } else {
    expect(write).not.toHaveBeenCalled();
    expect(await env.DATA.get(freshnessKey)).toBeNull();
  }
  expectDueWork(sent);
});
