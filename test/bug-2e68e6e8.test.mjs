import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { twoGameShardEntry } from "../src/stores/twogame/plan";
import { call, createAccount, migrate } from "./helpers";

const gameId = "2e68e6e8-1000-4000-8000-000000000001";
const oneCent = "ztorm-10030";
const zero = "ztorm-10045";
const now = Date.parse("2026-12-02T12:00:00Z");
const from = now / 1000 - 60;
const until = now / 1000 + 3600;
const release = "a".repeat(64);
const observations = new Map();

function parent(parentId, price) {
  const childId = parentId.replace("-", ":");
  return {
    parentId,
    status: "priced",
    choices: [{ childId, segments: [{ from, until, price, compareAt: null }] }],
  };
}

beforeAll(async () => {
  vi.setSystemTime(now);
  await migrate();
  const { key } = await createAccount({ plan: "starter" });
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES (?1, 'sample', 'Sample', 'sample', 'igdb')`).bind(gameId),
    env.DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('2game', ?1, ?3), ('2game', ?2, ?3)`).bind(oneCent, zero, gameId),
    env.DB.prepare(`INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
      VALUES ('2game', ?1, ?1, 6, 6, ?1)`).bind(now),
  ]);

  // Both products belong to shard zero of the same US price book.
  const entry = twoGameShardEntry({ code: "us", currency: "USD" }, release, 0);
  const body = {
    kind: "price.listing",
    store: "2game",
    region: "us",
    entry,
    sweep: "full",
    sweepAt: now,
    first: false,
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (url !== entry.url) throw new Error(`Unexpected request to ${url}`);
    return Response.json({
      release,
      prices: {
        status: "ok",
        scope: { store: "US", currency: "USD" },
        release: { manifestSha256: release, generatedAt: from, horizonUntil: until },
        parents: { [oneCent]: parent(oneCent, "0.01"), [zero]: parent(zero, "0.00") },
      },
    });
  });
  const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await worker.queue({ messages: [message] }, { ...env, REFRESH_QUEUE: { send: vi.fn() } });
  expect(message.ack).toHaveBeenCalledOnce();

  const prices = await call(`/v1/games/${gameId}/prices?region=us`, { key });
  const availability = await call("/v1/games/availability", {
    key,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [gameId], market: "us" }),
  });
  expect(prices.status).toBe(200);
  expect(availability.status).toBe(200);
  const { data } = await prices.json();
  const { items } = await availability.json();
  for (const id of [oneCent, zero]) {
    const offer = data.offers.find((row) => row.productId === id);
    const purchase = items[0].availability.find((row) => row.product_id === id);
    expect(offer).toMatchObject({ store: "2game", region: "us" });
    expect(purchase).toMatchObject({
      store: "2game",
      last_observed_at: new Date(now).toISOString(),
    });
    observations.set(id, {
      status: offer.status,
      price: offer.price,
      availability: purchase.status,
    });
  }
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("reports a regular one-cent 2Game offer as available", () => {
  expect(observations.get(oneCent)).toMatchObject({
    status: "priced",
    price: { currency: "USD", initialMinor: 1, finalMinor: 1, discountPercent: 0 },
    availability: "available",
  });
});

it("bug 2e68e6e8: a confirmed regular 2Game price of zero stays priced and available", () => {
  expect(observations.get(zero)).toMatchObject({
    status: "priced",
    price: { currency: "USD", initialMinor: 0, finalMinor: 0, discountPercent: 0 },
    availability: "available",
  });
});
