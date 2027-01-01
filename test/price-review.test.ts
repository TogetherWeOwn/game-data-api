import { env } from "cloudflare:workers";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { refreshListingEntry } from "../src/prices/listing";
import type { PriceListingMessage, PricedOffer } from "../src/prices/types";
import { nuuvemAdapter } from "../src/stores/nuuvem/adapter";
import { call, createAccount, migrate } from "./helpers";

let key: string;

beforeAll(async () => {
  await migrate();
  ({ key } = await createAccount());
});

function snapshot(productId: string, at: number, final: number, discount: number) {
  return env.DB.prepare(
    `INSERT INTO game_price_snapshot
       (store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
        discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
     VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', 2000, ?3, ?4, 'test', 'store_api', 'direct', 1, 'test')`,
  ).bind(productId, at, final, discount);
}

function current(productId: string, at: number, low: number, lowSince = at) {
  return env.DB.prepare(
    `INSERT INTO price_current
       (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
        state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
        low_currency, low_minor, low_since)
     SELECT store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
            state_key, observed_at, source_route, fetch_step, api_sellable, source_ref, ?3,
            currency, ?4, ?3
     FROM game_price_snapshot WHERE store = 'steam' AND product_id = ?1 AND region = 'us' AND observed_at = ?2`,
  ).bind(productId, at, lowSince, low);
}

async function get<T>(path: string) {
  const response = await call(`/v1/prices/steam/${path}?region=us`, { key });
  expect(response.status).toBe(200);
  return response.json<T>();
}

it.each([
  { id: "91005941", final: 1900, discount: 90, valid: false },
  { id: "91005942", final: 1899, discount: 5, valid: true },
  { id: "91005943", final: 1889, discount: 6, valid: true },
  { id: "91005944", final: 0, discount: 100, valid: true },
])(
  "validates current and history prices with $final minor units at $discount% off",
  async ({ id, final, discount, valid }) => {
    const at = Date.now();
    await env.DB.batch([snapshot(id, at, final, discount), current(id, at, final)]);
    const expected = valid
      ? { status: "priced", price: { finalMinor: final, discountPercent: discount } }
      : { status: "no_price", price: null };
    const { prices } = await get<{ prices: unknown[] }>(id);
    const { changes } = await get<{ changes: unknown[] }>(`${id}/history`);
    expect.soft(prices).toMatchObject([expected]);
    expect.soft(changes).toMatchObject([expected]);
  },
);

it.each([
  { id: "91005945", final: 0, discount: 99, valid: false },
  { id: "91005946", final: 1900, discount: 90, valid: false },
  { id: "91005947", final: 0, discount: 100, valid: true },
])(
  "validates the low's own observation with $final minor units at $discount% off",
  async ({ id, final, discount, valid }) => {
    const at = Date.now();
    const lowAt = at - 60_000;
    await env.DB.batch([
      snapshot(id, lowAt, final, discount),
      snapshot(id, at, 2000, 0),
      current(id, at, final, lowAt),
    ]);
    const { prices } = await get<{ prices: unknown[] }>(id);
    const fallback = { finalMinor: 2000, since: new Date(at).toISOString() };
    const low = { finalMinor: final, since: new Date(lowAt).toISOString() };
    expect(prices).toMatchObject([
      {
        status: "priced",
        price: { finalMinor: 2000 },
        lows: {
          // Both snapshots survive, so replay can prove the replacement and its start.
          allTime: { ...(valid ? low : fallback), sinceExact: true },
          months3: valid ? low : fallback,
          months12: valid ? low : fallback,
        },
      },
    ]);
  },
);

it("reports storage and parser rejections for a listing without confirming either offer", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => void warn.mockRestore());
  const queue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };
  const bindings = {
    ...env,
    REFRESH_QUEUE: queue as unknown as Queue,
    PRICE_ALERT_QUEUE: queue as unknown as Queue,
    STEAM_NEWS_QUEUE: queue as unknown as Queue,
  };
  const at = Date.now();
  const makeOffer = (productId: string, discountPercent: number): PricedOffer => ({
    productId,
    status: "priced",
    currency: "BRL",
    initialMinor: 2000,
    finalMinor: 1900,
    discountPercent,
  });
  const adapter = {
    ...nuuvemAdapter,
    parseListing: () => ({
      offers: [
        makeOffer("valid-1", 5),
        makeOffer("valid-2", 5),
        makeOffer("valid-3", 5),
        makeOffer("invalid-discount", 90),
      ],
      rejected: [{ productId: "parser-rejection", reason: "missing" }],
    }),
  };
  const message: PriceListingMessage = {
    kind: "price.listing",
    store: "nuuvem",
    region: "br",
    entry: { key: "pr594", url: "https://listing.invalid/pr594" },
    sweep: "hot",
    sweepAt: at,
    first: true,
  };
  const fetchEntry = vi.fn(async () => new Response("synthetic listing"));
  const outcome = await refreshListingEntry(bindings, adapter, message, fetchEntry, () => at);
  const day = await env.DB.prepare(
    "SELECT store_calls, products_checked, changes, rejected FROM price_refresh_day WHERE store = 'nuuvem' AND region = 'br'",
  ).first();
  const check = await env.DB.prepare(
    "SELECT confirmed FROM price_check WHERE store = 'nuuvem' AND region = 'br' AND check_key = 'pr594'",
  ).first<string>("confirmed");
  const { results } = await env.DB.prepare(
    "SELECT product_id FROM price_current WHERE store = 'nuuvem' AND region = 'br' ORDER BY product_id",
  ).all<{ product_id: string }>();

  expect(fetchEntry).toHaveBeenCalledTimes(1);
  expect(queue.send).not.toHaveBeenCalled();
  expect(queue.sendBatch).not.toHaveBeenCalled();
  expect.soft(outcome).toMatchObject({
    result: "written",
    storeCalls: 1,
    productsChecked: 5,
    changes: 3,
    rejected: 2,
  });
  expect.soft(day).toEqual({ store_calls: 1, products_checked: 5, changes: 3, rejected: 2 });
  const rejectionEvents = warn.mock.calls
    .map(([event]) => event as { event: string; count: number; rejected: Record<string, number> })
    .filter((event) => event.event === "price_rejected");
  expect.soft(rejectionEvents.reduce((total, event) => total + event.count, 0)).toBe(2);
  expect
    .soft(rejectionEvents)
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rejected: expect.objectContaining({ price: 1 }) }),
      ]),
    );
  expect(Object.keys(JSON.parse(check ?? "{}")).sort()).toEqual(["valid-1", "valid-2", "valid-3"]);
  expect(results.map(({ product_id }) => product_id)).toEqual(["valid-1", "valid-2", "valid-3"]);
});
