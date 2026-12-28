import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { DAY_MS, HOUR_MS, stateKey } from "../../src/prices/engine";
import { BLOCK_BACKOFF_MS, getStoreHealth } from "../../src/prices/health";
import {
  dueListingMessages,
  refreshListingEntry,
  runCanary,
  type EntryFetcher,
} from "../../src/prices/listing";
import { readCurrentPrices } from "../../src/prices/read";
import { runScheduler } from "../../src/prices/scheduler";
import type { PriceGogHotMessage, PriceListingMessage } from "../../src/prices/types";
import { GOG_CANARY_ENTRY, gogAdapter } from "../../src/stores/gog/adapter";
import { planGogPilot, refreshGogHot } from "../../src/stores/gog/pilot";
import { gogListingKey, gogListingUrl } from "../../src/stores/gog/plan";
import usGame from "../fixtures/gog/catalog_us_usd_game.json";
import { migrate } from "../helpers";

const DAY = Date.parse("2026-12-10T00:00:00Z");
const at = (hour: number) => DAY + hour * HOUR_MS + 7 * 60_000;
const US = gogAdapter.regions[0];
const TOTAL = 6684;
const PAGES = Math.ceil(TOTAL / 100);
const PRODUCT_ID = 2_000_000_000;
const game = {
  ...usGame.products[0],
  productType: "game",
  price: {
    final: "$5.00",
    base: "$10.00",
    finalMoney: { amount: "5.00", currency: "USD" },
    baseMoney: { amount: "10.00", currency: "USD" },
  },
};
const catalog = {
  productCount: TOTAL,
  pages: PAGES,
  products: Array.from({ length: 100 }, (_, index) => ({
    ...game,
    id: String(PRODUCT_ID + index),
    slug: `pilot_fixture_${index}`,
  })),
};

const pilotEnv = () => ({ ...env, GOG_US_HOT_PILOT_DAY: "2026-12-10" });
const checkKey = "gog:us:pilot:replacement";
const json = (body: unknown) => Response.json(body);
function officialFeed(variant?: "block" | "mismatch" | "missing" | "currency" | "duplicate") {
  const calls: string[] = [];
  const fetcher: EntryFetcher = async ({ url }) => {
    calls.push(url);
    if (url === GOG_CANARY_ENTRY.url) return json(catalog);
    const request = new URL(url);
    expect(request.origin + request.pathname).toBe("https://api.gog.com/products/prices");
    expect(request.searchParams.get("countryCode")).toBe("US");
    const ids = request.searchParams.get("ids")!.split(",");
    expect(ids.length).toBeLessThanOrEqual(100);
    if (variant === "block") return new Response("blocked", { status: 403 });
    const currency = variant === "currency" ? "CAD" : "USD";
    const items = ids.map((id) => ({
      _embedded: {
        product: { id: Number(id) },
        prices: [
          {
            currency: { code: currency },
            basePrice: `1000 ${currency}`,
            finalPrice: `${variant === "mismatch" ? 400 : 500} ${currency}`,
          },
        ],
      },
    }));
    if (variant === "missing") items.pop();
    if (variant === "duplicate") items.push(items[0]);
    return json({ _embedded: { items } });
  };
  return { calls, fetcher };
}

beforeAll(migrate);
beforeEach(async () => {
  await env.DB.batch([
    ...[
      "store_canary",
      "store_health",
      "job_lease",
      "price_check",
      "price_current",
      "game_price_snapshot",
      "price_refresh_day",
      "listing_dispatch",
      "store_product_slug",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM price_sale_event WHERE store = 'gog'"),
    env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gog', ?1, ?1)",
    ).bind(at(-12)),
  ]);
});

async function warmup(miss?: number) {
  const pilot = pilotEnv();
  const feed = officialFeed();
  for (let hour = -6; hour < 0; hour += 1) {
    const { messages } = await dueListingMessages(pilot, gogAdapter, at(hour));
    const canary = messages.find((message) => message.kind === "price.canary");
    expect(canary).toBeDefined();
    if (canary && hour !== miss) {
      expect(
        await runCanary(pilot, gogAdapter, canary, feed.fetcher, () => at(hour) + 1),
      ).toMatchObject({ passed: true });
    }
  }
  return feed.calls.length;
}

async function plan(hour: number, day: string | undefined = pilotEnv().GOG_US_HOT_PILOT_DAY) {
  const pilot = { ...env, GOG_US_HOT_PILOT_DAY: day };
  const { messages, leases } = await dueListingMessages(pilot, gogAdapter, at(hour));
  return planGogPilot(pilot, at(hour), messages, leases);
}

async function loadSweep() {
  const message: PriceListingMessage = {
    kind: "price.listing",
    store: "gog",
    region: "us",
    sweep: "full",
    first: true,
    sweepAt: at(7),
    entry: { key: gogListingKey(US, "game", 1), url: gogListingUrl(US, "game", 1) },
  };
  const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
  await refreshListingEntry(
    { ...env, REFRESH_QUEUE: queue },
    gogAdapter,
    message,
    async () => json(catalog),
    () => at(7),
  );
  const saleEndsAt = at(25);
  await env.DB.prepare(
    "UPDATE price_current SET sale_ends_at = ?1, state_key = ?2 WHERE store = 'gog' AND product_id = ?3",
  )
    .bind(
      saleEndsAt,
      stateKey({
        productId: String(PRODUCT_ID),
        status: "priced",
        currency: "USD",
        initialMinor: 1000,
        finalMinor: 500,
        discountPercent: 50,
        saleEndsAt,
      }),
      String(PRODUCT_ID),
    )
    .run();
  await env.DB.batch(
    Array.from({ length: PAGES - 1 }, (_, index) => {
      const page = index + 2;
      const first = (page - 1) * 100;
      const count = Math.min(100, TOTAL - first);
      const confirmed = Object.fromEntries(
        Array.from({ length: count }, (_, offset) => [PRODUCT_ID + first + offset, at(7)]),
      );
      return env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
      VALUES ('gog', 'us', ?1, ?2, ?2, ?3, ?4)`).bind(
        gogListingKey(US, "game", page),
        at(7),
        JSON.stringify(confirmed),
        count,
      );
    }),
  );
}

async function proveMorningCoverage() {
  await loadSweep();
  const morning = (await plan(8)).find((message) => message.kind === "price.gog-hot")!;
  expect(
    await refreshGogHot(pilotEnv(), morning, officialFeed().fetcher, () => at(8) + 1),
  ).toMatchObject({ result: "confirmed" });
}

async function replacement(): Promise<PriceGogHotMessage> {
  await warmup();
  await proveMorningCoverage();
  const job = (await plan(12)).find((message) => message.kind === "price.gog-hot");
  expect(job).toMatchObject({ replacesSweep: true });
  return job!;
}

it("keeps four normal sweeps until six consecutive, same-hour warm-up passes", async () => {
  await warmup(-1);
  const canary = (await plan(0)).find((message) => message.kind === "price.canary")!;
  await runCanary(pilotEnv(), gogAdapter, canary, officialFeed().fetcher, () => at(0) + 1);
  const messages = await plan(12);
  expect(messages).not.toContainEqual(expect.objectContaining({ kind: "price.gog-hot" }));
  expect(messages).toContainEqual(
    expect.objectContaining({ entry: { key: "gog:us:game:1", url: gogListingUrl(US, "game", 1) } }),
  );
});

it("replaces only the noon US game sweep and budgets at least 15% fewer fixture calls", async () => {
  const warmupCalls = await warmup();
  const fullHours: number[] = [];
  const hotHours: number[] = [];
  let canaryCalls = 0;
  for (let hour = 0; hour < 24; hour += 1) {
    const messages = await plan(hour);
    const listings = messages.filter((message) => message.kind === "price.listing");
    const hot = messages.find((message) => message.kind === "price.gog-hot");
    if (hot) hotHours.push(hour);
    const gameListing = listings.find(({ entry }) => entry.key === "gog:us:game:1");
    if (gameListing) fullHours.push(Math.floor((gameListing.sweepAt - DAY) / HOUR_MS));
    if (hour % 6 === 0) {
      expect(listings.filter(({ entry }) => /^gog:us:(dlc|pack):1$/.test(entry.key))).toHaveLength(
        2,
      );
      expect(listings.filter(({ region }) => region !== "us")).toHaveLength(15);
    }
    canaryCalls += 2 * messages.filter((message) => message.kind === "price.canary").length;
    if (hour === 7) await loadSweep();
    if (hot && (hour === 8 || hot.replacesSweep)) {
      expect(
        await refreshGogHot(pilotEnv(), hot, officialFeed().fetcher, () => at(hour) + 1),
      ).toMatchObject({ result: "confirmed" });
    }
  }
  expect(fullHours).toEqual([0, 7, 18]);
  expect(hotHours).toEqual([0, 4, 8, 12, 16, 20]);
  expect(
    Math.max(fullHours[1] - fullHours[0], fullHours[2] - fullHours[1], 24 - fullHours[2]),
  ).toBe(11);
  const baseline = 4 * PAGES + 8;
  const boundedPilot =
    fullHours.length * PAGES + canaryCalls + hotHours.length * 2 + warmupCalls - 2;
  expect((baseline - boundedPilot) / baseline).toBeGreaterThanOrEqual(0.15);
});

it("delays only the eligible morning US game message at the queue boundary", async () => {
  await warmup();
  const sent: { body: PriceListingMessage; delaySeconds?: number }[] = [];
  const queue = {
    sendBatch: async (batch: typeof sent) => {
      sent.push(
        ...batch.filter(({ body }) => body.kind === "price.listing" && body.store === "gog"),
      );
    },
  } as unknown as Queue;
  await runScheduler({ ...pilotEnv(), REFRESH_QUEUE: queue }, at(6));
  expect(sent).toHaveLength(18);
  expect(sent.filter(({ delaySeconds }) => delaySeconds !== undefined)).toEqual([
    expect.objectContaining({
      body: expect.objectContaining({
        entry: expect.objectContaining({ key: "gog:us:game:1" }),
        sweepAt: at(7),
      }),
      delaySeconds: 3600,
    }),
  ]);
});

it("releases the noon replacement on queue send failure so the slot can be retried", async () => {
  await warmup();
  await proveMorningCoverage();
  const queue = {
    sendBatch: async (batch: { body: { kind: string } }[]) => {
      if (batch.some(({ body }) => body.kind === "price.gog-hot")) throw new Error("queue down");
    },
  } as unknown as Queue;
  await expect(runScheduler({ ...pilotEnv(), REFRESH_QUEUE: queue }, at(12))).rejects.toThrow(
    /gog/,
  );
  expect(
    await env.DB.prepare("SELECT name FROM job_lease WHERE name = ?")
      .bind(`gog:pilot:replaced:${DAY}`)
      .first(),
  ).toBeNull();
  expect(await plan(12)).toContainEqual(
    expect.objectContaining({ kind: "price.gog-hot", replacesSweep: true }),
  );
});

it("keeps the normal noon sweep if the 08:07 read found a missing morning page", async () => {
  await warmup();
  await loadSweep();
  await env.DB.prepare("DELETE FROM price_check WHERE check_key = 'gog:us:game:2'").run();
  const morning = (await plan(8)).find((message) => message.kind === "price.gog-hot")!;
  expect(
    await refreshGogHot(pilotEnv(), morning, officialFeed().fetcher, () => at(8) + 1),
  ).toMatchObject({ signal: "gog pilot: incomplete preceding sweep", storeCalls: 1 });
  const noon = await plan(12);
  expect(noon).toContainEqual(
    expect.objectContaining({
      kind: "price.listing",
      entry: expect.objectContaining({ key: "gog:us:game:1" }),
    }),
  );
  expect(noon.some(({ kind }) => kind === "price.gog-hot")).toBe(false);
});

it("leaves a late warm-up pass unrecorded and keeps the normal sweep", async () => {
  await warmup(-1);
  const before = await env.DB.prepare("SELECT * FROM store_canary WHERE store = 'gog'").first();
  const official = officialFeed();
  let now = at(-1);
  const result = await runCanary(
    pilotEnv(),
    gogAdapter,
    { kind: "price.canary", store: "gog", scheduledAt: now },
    async (entry) => {
      const response = await official.fetcher(entry);
      if (official.calls.length === 2) now = DAY;
      return response;
    },
    () => now,
  );
  expect(result).toMatchObject({ passed: false, failures: ["stale_slot"], storeCalls: 2 });
  expect(await env.DB.prepare("SELECT * FROM store_canary WHERE store = 'gog'").first()).toEqual(
    before,
  );
  expect(await plan(12)).toContainEqual(
    expect.objectContaining({
      kind: "price.listing",
      entry: expect.objectContaining({ key: "gog:us:game:1" }),
    }),
  );
});

it("confirms unchanged tracked quotes without changing prices, sale ends, snapshots, or provenance", async () => {
  const job = await replacement();
  const before = await env.DB.prepare("SELECT * FROM price_current ORDER BY product_id").all();
  const feed = officialFeed();
  const result = await refreshGogHot(pilotEnv(), job, feed.fetcher, () => at(12) + 1);
  expect(result).toEqual({
    result: "confirmed",
    storeCalls: 2,
    productsChecked: 100,
    checkRowsWritten: 1,
  });
  expect(feed.calls).toHaveLength(2);
  expect(
    (await env.DB.prepare("SELECT * FROM price_current ORDER BY product_id").all()).results,
  ).toEqual(before.results);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM game_price_snapshot").first("n")).toBe(
    100,
  );
  expect(
    await env.DB.prepare(
      "SELECT confirmed_count, last_success_at FROM price_check WHERE check_key = ?",
    )
      .bind(checkKey)
      .first(),
  ).toMatchObject({ confirmed_count: 100, last_success_at: at(12) + 1 });
  const prices = await readCurrentPrices(
    env,
    gogAdapter,
    [String(PRODUCT_ID)],
    ["us"],
    at(12) + 2,
    "omit",
  );
  expect(prices.get(String(PRODUCT_ID))?.[0]).toMatchObject({
    checkedAt: new Date(at(12) + 1).toISOString(),
    status: "priced",
    price: { currency: "USD", finalMinor: 500, discountPercent: 50 },
    provenance: { route: "store_api", fetchStep: "direct", apiSellable: true },
  });
  expect((await refreshGogHot(pilotEnv(), job, feed.fetcher, () => at(12) + 2)).storeCalls).toBe(0);
  expect(await plan(13)).toEqual([]);
});

it.each(["mismatch", "missing", "currency", "duplicate", "block"] as const)(
  "recovers the regular sweep after %s",
  async (variant) => {
    const job = await replacement();
    const result = await refreshGogHot(
      pilotEnv(),
      job,
      officialFeed(variant).fetcher,
      () => at(12) + 1,
    );
    expect(result.result).toBe(variant === "block" ? "blocked" : "full_sweep_required");
    expect(
      await env.DB.prepare("SELECT last_success_at FROM price_check WHERE check_key = ?")
        .bind(checkKey)
        .first("last_success_at"),
    ).toBeNull();
    if (variant === "block") {
      expect(
        await env.DB.prepare("SELECT blocked_until FROM store_health WHERE store = 'gog'").first(
          "blocked_until",
        ),
      ).toBeGreaterThan(at(12));
    }
    expect(await plan(13)).toContainEqual(
      expect.objectContaining({
        kind: "price.listing",
        entry: expect.objectContaining({ key: "gog:us:game:1" }),
      }),
    );
  },
);

const answer =
  (status: number): EntryFetcher =>
  async () =>
    new Response("", { status });

/** The pilot stops for the day after its own failure, so the other block comes from a sweep read. */
function blockSweepRead(now: number) {
  const entry = { key: gogListingKey(US, "dlc", 1), url: gogListingUrl(US, "dlc", 1) };
  return refreshListingEntry(
    pilotEnv(),
    gogAdapter,
    {
      kind: "price.listing",
      store: "gog",
      region: "us",
      sweep: "full",
      first: true,
      sweepAt: now,
      entry,
    },
    answer(429),
    () => now,
  );
}

it("counts an outage shared with a sweep read once", async () => {
  const job = await replacement();
  const sweepAt = at(12) + 1;
  const result = await refreshGogHot(
    pilotEnv(),
    job,
    async (entry) => {
      expect((await blockSweepRead(sweepAt)).result).toBe("blocked");
      return answer(503)(entry);
    },
    () => at(12) + 1_000,
  );
  expect(result.result).toBe("blocked");
  expect(await getStoreHealth(env.DB, "gog")).toMatchObject({
    consecutive_blocks: 1,
    blocked_until: sweepAt + BLOCK_BACKOFF_MS[0],
    last_signal: "http_429",
  });
});

it("backs off for an hour when the read fails after an earlier back-off ended", async () => {
  const job = await replacement();
  await blockSweepRead(at(12) - BLOCK_BACKOFF_MS[0]);
  const result = await refreshGogHot(pilotEnv(), job, answer(503), () => at(12));
  expect(result.result).toBe("blocked");
  expect(await getStoreHealth(env.DB, "gog")).toMatchObject({
    consecutive_blocks: 2,
    blocked_until: at(12) + BLOCK_BACKOFF_MS[1],
    last_signal: "http_503",
  });
});

it("keeps full coverage when an official sale overlaps the day", async () => {
  await warmup();
  await proveMorningCoverage();
  await env.DB.prepare(
    "INSERT INTO price_sale_event (id, store, starts_at, ends_at) VALUES ('gog-event-fixture', 'gog', ?1, ?2)",
  )
    .bind(at(13), DAY + DAY_MS)
    .run();
  expect(await plan(12)).toContainEqual(
    expect.objectContaining({
      kind: "price.listing",
      entry: expect.objectContaining({ key: "gog:us:game:1" }),
    }),
  );
});

it("keeps the US pilot eligible during cancelled and other-region events", async () => {
  await warmup();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO price_sale_event (id, store, region, starts_at, ends_at) VALUES ('gog-de', 'gog', 'de', ?1, ?2)",
    ).bind(at(13), DAY + DAY_MS),
    env.DB.prepare(
      "INSERT INTO price_sale_event (id, store, starts_at, ends_at, cancelled_at) VALUES ('gog-cancelled', 'gog', ?1, ?2, ?3)",
    ).bind(at(13), DAY + DAY_MS, at(7)),
  ]);
  await proveMorningCoverage();
  expect(await plan(12)).toContainEqual(
    expect.objectContaining({ kind: "price.gog-hot", replacesSweep: true }),
  );
});

it("recovers after incomplete coverage", async () => {
  const job = await replacement();
  await env.DB.prepare("DELETE FROM price_check WHERE check_key = 'gog:us:game:2'").run();
  expect(
    await refreshGogHot(pilotEnv(), job, officialFeed().fetcher, () => at(12) + 1),
  ).toMatchObject({ signal: "gog pilot: incomplete preceding sweep", storeCalls: 1 });
  expect(await plan(13)).toContainEqual(
    expect.objectContaining({
      kind: "price.listing",
      entry: expect.objectContaining({ key: "gog:us:game:1" }),
    }),
  );
});

it("recovers when the replacement job is lost or a different build consumes it", async () => {
  const job = await replacement();
  const feed = officialFeed();
  const nextBuild = { ...pilotEnv(), BUILD_COMMIT: "new-build" };
  expect(await refreshGogHot(nextBuild, job, feed.fetcher, () => at(12) + 1)).toMatchObject({
    storeCalls: 0,
  });
  expect(await plan(13)).toContainEqual(
    expect.objectContaining({
      kind: "price.listing",
      entry: expect.objectContaining({ key: "gog:us:game:1" }),
    }),
  );
});

it("commits no confirmation when a full page updates a price during the batch read", async () => {
  const job = await replacement();
  const official = officialFeed();
  const fetcher: EntryFetcher = async (entry) => {
    if (entry.url !== GOG_CANARY_ENTRY.url) {
      await env.DB.prepare(
        "UPDATE price_current SET state_key = 'newer-state', final_minor = 400, changed_at = ? WHERE product_id = ?",
      )
        .bind(at(12) + 1, String(PRODUCT_ID))
        .run();
    }
    return official.fetcher(entry);
  };
  expect(await refreshGogHot(pilotEnv(), job, fetcher, () => at(12) + 1)).toMatchObject({
    result: "full_sweep_required",
  });
  expect(
    await env.DB.prepare("SELECT last_success_at FROM price_check WHERE check_key = ?")
      .bind(checkKey)
      .first("last_success_at"),
  ).toBeNull();
});
