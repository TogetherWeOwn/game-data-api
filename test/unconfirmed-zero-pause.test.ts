import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HOUR_MS } from "../src/prices/engine";
import { getStoreHealth, recordBlock } from "../src/prices/health";
import { refreshListingEntry } from "../src/prices/listing";
import { refreshBucket } from "../src/prices/refresh";
import type { ListingAdapter } from "../src/prices/types";
import { eaAdapter, eaListingPage } from "../src/stores/ea";
import { eshopAdapter } from "../src/stores/eshop/adapter";
import { algoliaRequests, ESHOP_REGIONS, sliceFilters } from "../src/stores/eshop/plan";
import { fireFlowerAdapter } from "../src/stores/fireflower/adapter";
import { psnAdapter } from "../src/stores/psn/adapter";
import { xboxAdapter } from "../src/stores/xbox/adapter";
import { zapagamesAdapter } from "../src/stores/zapagames/adapter";
import { migrate } from "./helpers";

const MIN = 60_000;
let t0 = Math.ceil(Date.now() / HOUR_MS) * HOUR_MS;

beforeAll(migrate);
beforeEach(async () => {
  t0 += 48 * HOUR_MS;
  await env.DB.batch(
    ["store_health", "price_check", "price_current", "game_price_snapshot", "listing_dispatch"].map(
      (table) => env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

/** A 19.99 game at its price, at a zero the store does not confirm, or at a price that cannot be read. */
type Game = "paid" | "zero" | "unreadable";
const games = (counts: Partial<Record<Game, number>>): Game[] =>
  (["zero", "unreadable", "paid"] as const).flatMap((game) =>
    new Array<Game>(counts[game] ?? 0).fill(game),
  );

const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
const testEnv = { ...env, REFRESH_QUEUE: queue };

interface Store {
  store: string;
  id: (n: number) => string;
  read: (page: Game[], at: number) => Promise<{ result: string; storeCalls: number }>;
}

function listingStore(
  adapter: ListingAdapter,
  id: Store["id"],
  body: (page: Game[], url: string) => string,
): Store {
  const [region] = adapter.regions;
  const [entry] = adapter.listingPlan(region);
  return {
    store: adapter.store,
    id,
    read: (page, at) =>
      refreshListingEntry(
        testEnv,
        adapter,
        {
          kind: "price.listing",
          store: adapter.store,
          region: region.code,
          entry,
          sweep: "full",
          sweepAt: at,
          first: true,
        },
        async () => new Response(body(page, entry.url)),
        () => at,
      ),
  };
}

const xboxId = (n: number) => `9SYNTH${String(n).padStart(6, "0")}`;
const xbox: Store = {
  store: "xbox",
  id: xboxId,
  read: (page, at) =>
    refreshBucket(
      testEnv,
      xboxAdapter,
      {
        kind: "price.refresh",
        store: "xbox",
        region: "us",
        bucket: 1,
        productIds: page.map((_, n) => xboxId(n)),
        scheduledAt: at,
      },
      async () =>
        Response.json({
          Products: page.map((game, n) => ({
            ProductId: xboxId(n),
            ProductKind: "Game",
            LocalizedProperties: [{ ProductTitle: `Game ${n}` }],
            DisplaySkuAvailabilities: [
              {
                Availabilities: [
                  {
                    Actions: ["Browse", "Purchase"],
                    OrderManagementData: {
                      Price: {
                        CurrencyCode: "USD",
                        ListPrice: { paid: 19.99, zero: 0, unreadable: "19.99" }[game],
                        MSRP: 19.99,
                      },
                    },
                  },
                ],
              },
            ],
          })),
        }),
      () => at,
    ),
};

const fireflower = listingStore(
  fireFlowerAdapter,
  (n) => `game-${n}`,
  (page, url) =>
    JSON.stringify({
      data: page.map((game, n) => ({
        type: "product",
        attributes: {
          slug: `game-${n}`,
          name: `Game ${n}`,
          currency: "EUR",
          available: true,
          purchasable: true,
          in_stock: true,
          price: { paid: "19.99", zero: "0.0", unreadable: "soon" }[game],
          compare_at_price: "19.99",
        },
      })),
      meta: { count: page.length, total_count: page.length, total_pages: 1 },
      links: { self: url },
    }),
);

const zapagames = listingStore(
  zapagamesAdapter,
  (n) => String(1000 + n),
  (page, url) =>
    `<link href="${url}" rel="canonical">"currency":"USD"${page
      .map(
        (game, n) => `<div class="product-thumb transition">
          <button onclick="wishlist.add(event,'${1000 + n}');"></button>
          <h4><a href="https://zapagames.com/game-${n}">Game ${n}</a></h4>
          <p class="price"><span class="price">${{ paid: "$19.99", zero: "$0.00", unreadable: "soon" }[game]}</span>
          <span class="price-old">$19.99</span></p></div>`,
      )
      .join("")}</html>`,
);

const psnId = (n: number) => `UP0000-PPSA00000_00-${String(n).padStart(16, "0")}`;
const psn = listingStore(psnAdapter, psnId, (page) =>
  JSON.stringify({
    data: {
      categoryGridRetrieve: {
        pageInfo: { offset: 0, size: 500, totalCount: page.length, isLast: true },
        products: page.map((game, n) => ({
          id: psnId(n),
          name: `Game ${n}`,
          storeDisplayClassification: "FULL_GAME",
          price: {
            basePrice: "$19.99",
            discountedPrice: { paid: "$19.99", zero: "$0.00", unreadable: "€19,99" }[game],
            discountText: null,
            isFree: false,
            upsellServiceBranding: ["NONE"],
          },
        })),
      },
    },
  }),
);

const PAGES: [store: string, zeros: number, total: number, Store][] = [
  ["Xbox catalog", 1, 4, xbox],
  ["FireFlower", 1, 4, fireflower],
  ["ZapaGames", 4, 15, zapagames],
  ["PlayStation deals", 25, 120, psn],
];
const BLOCKED = { state: "blocked", consecutive_blocks: 1 };

const health = ({ store }: Store) => getStoreHealth(env.DB, store);
const stored = async ({ store, id }: Store, n: number) =>
  (
    await env.DB.prepare(
      "SELECT final_minor FROM game_price_snapshot WHERE store = ? AND product_id = ? ORDER BY observed_at",
    )
      .bind(store, id(n))
      .all<{ final_minor: number }>()
  ).results.map((row) => row.final_minor);
const check = async ({ store }: Store) => {
  const row = await env.DB.prepare(
    "SELECT last_success_at, confirmed FROM price_check WHERE store = ?",
  )
    .bind(store)
    .first<{ last_success_at: number; confirmed: string }>();
  return row && { at: row.last_success_at, confirmed: JSON.parse(row.confirmed) };
};
const lastError = ({ store }: Store) =>
  env.DB.prepare("SELECT last_error FROM price_check WHERE store = ?")
    .bind(store)
    .first<string | null>("last_error");

function errors() {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  return () => log.mock.calls.map(([line]) => line);
}

describe.each(PAGES)("unconfirmed zeros on one %s page, %i of %i", (_, zeros, total, store) => {
  it("do not pause the store", async () => {
    const logged = errors();
    const page = games({ zero: zeros, paid: total - zeros });
    expect(await store.read(page, t0)).toMatchObject({ rejected: zeros, productsChecked: total });
    expect(await health(store)).toBeNull();
    expect(await store.read(page, t0 + MIN)).toMatchObject({ storeCalls: 1 });
    expect(logged()).toEqual([]);
  });

  it("do not excuse prices that cannot be read", async () => {
    expect(await store.read(games({ unreadable: zeros, paid: total - zeros }), t0)).toMatchObject({
      result: "blocked",
    });
    expect(await health(store)).toMatchObject({ ...BLOCKED, blocked_until: t0 + 15 * MIN });
    expect(await store.read(games({ paid: total }), t0 + MIN)).toMatchObject({ storeCalls: 0 });
  });

  it("do not hide other faults on a page of zeros", async () => {
    await store.read(games({ unreadable: 1, zero: total - 1 }), t0);
    expect(await health(store)).toMatchObject(BLOCKED);
  });

  it("are logged as an error once they are most of the page", async () => {
    const logged = errors();
    const half = Math.floor(total / 2);
    await store.read(games({ zero: half, paid: total - half }), t0);
    expect(logged()).toEqual([]);
    await store.read(games({ zero: total - 1, paid: 1 }), t0 + MIN);
    expect(logged()).toEqual([
      expect.objectContaining({
        event: "price_page_mostly_zero",
        store: store.store,
        unconfirmed: total - 1,
        count: total,
      }),
    ]);
    expect(await health(store)).toBeNull();
  });

  it("neither end nor extend a pause on their own, and one readable price ends it", async () => {
    await recordBlock(env.DB, store.store, "http_503", t0);
    const retry = t0 + 15 * MIN;
    await store.read(games({ zero: total }), retry);
    expect(await health(store)).toMatchObject({ ...BLOCKED, blocked_until: retry });
    expect(await check(store)).toBeNull();
    await store.read(games({ zero: total - 1, paid: 1 }), retry + MIN);
    expect(await health(store)).toMatchObject({ state: "ok", blocked_until: null });
  });
});

// ZapaGames stores prices from product pages, not from its lists.
describe.each(PAGES.filter(([, , , { store }]) => store !== "zapagames"))(
  "prices stored from one %s page, %i of %i at an unconfirmed zero",
  (_, zeros, total, store) => {
    it("keep the refused games' last price and confirm the others", async () => {
      await store.read(games({ paid: total }), t0);
      await store.read(games({ zero: zeros, paid: total - zeros }), t0 + HOUR_MS);
      expect(await stored(store, 0)).toEqual([1999]);
      expect(await check(store)).toMatchObject({
        at: t0 + HOUR_MS,
        confirmed: { [store.id(0)]: t0, [store.id(total - 1)]: t0 + HOUR_MS },
      });
    });

    it("store no price for a game that never had one", async () => {
      await store.read(games({ zero: zeros, paid: total - zeros }), t0);
      expect(await stored(store, 0)).toEqual([]);
      expect(await stored(store, total - 1)).toEqual([1999]);
    });
  },
);

describe("price_page_mostly_zero leaves games without a price out of the count", () => {
  const xboxProduct = (n: number, listPrice: number) => ({
    ProductId: xboxId(n),
    ProductKind: "Game",
    LocalizedProperties: [{ ProductTitle: `Game ${n}` }],
    DisplaySkuAvailabilities: [
      {
        Availabilities: [
          {
            Actions: ["Browse", "Purchase"],
            OrderManagementData: {
              Price: { CurrencyCode: "USD", ListPrice: listPrice, MSRP: 19.99 },
            },
          },
        ],
      },
    ],
  });

  it("logs when an Xbox bucket has 30 unconfirmed zeros, 10 paid games and 60 delisted games", async () => {
    const logged = errors();
    const productIds = Array.from({ length: 100 }, (_, n) => xboxId(n));
    const returned = Array.from({ length: 40 }, (_, n) => xboxProduct(n, n < 30 ? 0 : 19.99));
    await refreshBucket(
      testEnv,
      xboxAdapter,
      {
        kind: "price.refresh",
        store: "xbox",
        region: "us",
        bucket: 1,
        productIds,
        scheduledAt: t0,
      },
      async () => Response.json({ Products: returned }),
      () => t0,
    );
    expect(await health(xbox)).toBeNull();
    expect(logged()).toEqual([
      expect.objectContaining({
        event: "price_page_mostly_zero",
        store: "xbox",
        unconfirmed: 30,
        count: 40,
      }),
    ]);
  });

  it("does not log when an Xbox bucket has 1 unconfirmed zero and 60 delisted games", async () => {
    const logged = errors();
    const productIds = Array.from({ length: 61 }, (_, n) => xboxId(n));
    await refreshBucket(
      testEnv,
      xboxAdapter,
      {
        kind: "price.refresh",
        store: "xbox",
        region: "us",
        bucket: 1,
        productIds,
        scheduledAt: t0,
      },
      async () => Response.json({ Products: [xboxProduct(0, 0)] }),
      () => t0,
    );
    expect(await health(xbox)).toBeNull();
    expect(logged()).toEqual([]);
  });

  it("logs when a FireFlower page has 3 unconfirmed zeros, 1 paid game and 6 unavailable games", async () => {
    const logged = errors();
    const [region] = fireFlowerAdapter.regions;
    const [entry] = fireFlowerAdapter.listingPlan(region);
    const items = Array.from({ length: 10 }, (_, n) => {
      const available = n < 4;
      return {
        type: "product",
        attributes: {
          slug: `game-${n}`,
          name: `Game ${n}`,
          currency: "EUR",
          available,
          purchasable: available,
          in_stock: available,
          price: n < 3 ? "0.0" : "19.99",
          compare_at_price: "19.99",
        },
      };
    });
    await refreshListingEntry(
      testEnv,
      fireFlowerAdapter,
      {
        kind: "price.listing",
        store: "fireflower",
        region: region.code,
        entry,
        sweep: "full",
        sweepAt: t0,
        first: true,
      },
      async () =>
        new Response(
          JSON.stringify({
            data: items,
            meta: { count: items.length, total_count: items.length, total_pages: 1 },
            links: { self: entry.url },
          }),
        ),
      () => t0,
    );
    expect(await health(fireflower)).toBeNull();
    expect(logged()).toEqual([
      expect.objectContaining({
        event: "price_page_mostly_zero",
        store: "fireflower",
        unconfirmed: 3,
        count: 4,
      }),
    ]);
  });
});

describe.each<[string, Store]>([
  ["Xbox catalog", xbox],
  ["PlayStation deals", psn],
])("mostly-zero page that also fails parse rate on %s", (_, store) => {
  it("logs price_page_mostly_zero once, pauses the store, and keeps prior prices on 3 refused zeros and 1 unreadable price", async () => {
    await store.read(games({ paid: 4 }), t0);
    expect(await stored(store, 0)).toEqual([1999]);
    expect(await stored(store, 3)).toEqual([1999]);

    const logged = errors();
    const outcome = await store.read(games({ zero: 3, unreadable: 1 }), t0 + HOUR_MS);
    expect(outcome).toMatchObject({ result: "blocked", productsChecked: 4 });
    expect(logged()).toEqual([
      expect.objectContaining({
        event: "price_page_mostly_zero",
        store: store.store,
        unconfirmed: 3,
        count: 4,
      }),
    ]);
    expect(await health(store)).toMatchObject({
      ...BLOCKED,
      last_signal: "parse_rate_0_of_1",
      blocked_until: t0 + HOUR_MS + 15 * MIN,
    });
    expect(await lastError(store)).toBe("parse_rate_0_of_1");
    expect(await stored(store, 0)).toEqual([1999]);
    expect(await stored(store, 3)).toEqual([1999]);
    expect(await check(store)).toMatchObject({
      at: t0,
      confirmed: { [store.id(0)]: t0, [store.id(3)]: t0 },
    });
  });

  it("reports the judged denominator in parse_rate_2_of_3 while keeping full productsChecked on 2 paid, 1 unreadable, and 1 refused zero", async () => {
    const outcome = await store.read(games({ paid: 2, unreadable: 1, zero: 1 }), t0);
    expect(outcome).toMatchObject({ result: "blocked", productsChecked: 4, rejected: 2 });
    expect(await health(store)).toMatchObject({
      ...BLOCKED,
      last_signal: "parse_rate_2_of_3",
      blocked_until: t0 + 15 * MIN,
    });
    expect(await lastError(store)).toBe("parse_rate_2_of_3");
  });
});

describe.each<[string, Store]>([
  ["Xbox catalog", xbox],
  ["PlayStation deals", psn],
])("lone refused zero on a single-entry %s page", (_, store) => {
  it("does not log price_page_mostly_zero, pause the store, or record a check when count is 1", async () => {
    const logged = errors();
    expect(await store.read(games({ zero: 1 }), t0)).toMatchObject({
      rejected: 1,
      productsChecked: 1,
    });
    expect(logged()).toEqual([]);
    expect(await health(store)).toBeNull();
    expect(await check(store)).toBeNull();
  });
});

describe("EA listing pages with multiple refused zeros", () => {
  type EaKind = "paid" | "zero" | "nonzeroMismatch";
  const us = { code: "us", currency: "USD" };
  const entry = eaListingPage(us, 0);
  const eaPrices: Record<EaKind, object> = {
    paid: {
      displayTotal: "$19.99",
      displayTotalWithDiscount: "$19.99",
      discountPercentage: 0,
      currency: "USD",
    },
    zero: {
      displayTotal: "$19.99",
      displayTotalWithDiscount: "$0.00",
      discountPercentage: 0,
      currency: "USD",
    },
    nonzeroMismatch: {
      displayTotal: "$19.99",
      displayTotalWithDiscount: "$4.99",
      discountPercentage: 10,
      currency: "USD",
    },
  };
  const eaStore: Store = {
    store: "ea",
    id: (n) => `f/game-${n}`,
    read: () => {
      throw new Error("use eaRead");
    },
  };
  const eaRead = (kinds: EaKind[], at: number) =>
    refreshListingEntry(
      testEnv,
      eaAdapter,
      {
        kind: "price.listing",
        store: "ea",
        region: us.code,
        entry,
        sweep: "full",
        sweepAt: at,
        first: true,
      },
      async () =>
        new Response(
          JSON.stringify({
            totalItems: kinds.length,
            items: kinds.map((kind, n) => ({
              slug: `game-${n}`,
              franchiseSlug: "f",
              price: eaPrices[kind],
            })),
          }),
        ),
      () => at,
    );

  it("emits price_page_mostly_zero once, still pauses EA, and keeps previous prices on 2 refused zeros and 1 paid game", async () => {
    await eaRead(["paid", "paid", "paid"], t0);
    expect(await stored(eaStore, 0)).toEqual([1999]);
    expect(await stored(eaStore, 1)).toEqual([1999]);
    expect(await stored(eaStore, 2)).toEqual([1999]);

    const logged = errors();
    const outcome = await eaRead(["zero", "zero", "paid"], t0 + HOUR_MS);
    expect(outcome).toMatchObject({ result: "blocked", productsChecked: 3, rejected: 2 });
    expect(logged()).toEqual([
      expect.objectContaining({
        event: "price_page_mostly_zero",
        store: "ea",
        unconfirmed: 2,
        count: 3,
      }),
    ]);
    expect(await health(eaStore)).toMatchObject({
      ...BLOCKED,
      last_signal: "parse_rate_1_of_3",
      blocked_until: t0 + HOUR_MS + 15 * MIN,
    });
    expect(await lastError(eaStore)).toBe("parse_rate_1_of_3");
    expect(await stored(eaStore, 0)).toEqual([1999]);
    expect(await stored(eaStore, 1)).toEqual([1999]);
    expect(await stored(eaStore, 2)).toEqual([1999]);
    expect(await check(eaStore)).toMatchObject({
      at: t0,
      confirmed: { "f/game-0": t0, "f/game-1": t0, "f/game-2": t0 },
    });
  });

  it("does not emit price_page_mostly_zero on 2 nonzero discount mismatches and 1 paid game", async () => {
    const logged = errors();
    const outcome = await eaRead(["nonzeroMismatch", "nonzeroMismatch", "paid"], t0);
    expect(outcome).toMatchObject({ result: "blocked", productsChecked: 3, rejected: 2 });
    expect(await health(eaStore)).toMatchObject({
      ...BLOCKED,
      last_signal: "parse_rate_1_of_3",
    });
    expect(logged()).toEqual([]);
  });

  it("does not count a nonzero discount mismatch alongside 1 refused zero", async () => {
    const logged = errors();
    const outcome = await eaRead(["zero", "nonzeroMismatch", "paid"], t0);
    expect(outcome).toMatchObject({ result: "blocked", productsChecked: 3, rejected: 2 });
    expect(await health(eaStore)).toMatchObject({
      ...BLOCKED,
      last_signal: "parse_rate_1_of_2",
    });
    expect(logged()).toEqual([]);
  });
});

describe("eShop prices below zero", () => {
  const id = (n: number) => `7001990000${String(n).padStart(4, "0")}`;
  const read = (prices: [regular: number, sale: number | null][], at: number) => {
    const [us] = ESHOP_REGIONS;
    const slice = { scope: "all" as const, lo: 0, hi: 3000, facets: [] };
    const [entry] = algoliaRequests(us, [slice]);
    const hits = prices.map(([regularPrice, discountPrice], n) => ({
      nsuid: id(n),
      title: `Game ${n}`,
      dlcType: null,
      eshopDetails: { isPurchasable: true, regularPrice, discountPrice, currency: "USD" },
    }));
    const params = new URLSearchParams({ filters: sliceFilters(slice) }).toString();
    return refreshListingEntry(
      testEnv,
      eshopAdapter,
      {
        kind: "price.listing",
        store: "eshop",
        region: "us",
        entry,
        sweep: "full",
        sweepAt: at,
        first: true,
      },
      async () => Response.json({ results: [{ hits, nbHits: hits.length, params }] }),
      () => at,
    );
  };
  const eshop: Store = { store: "eshop", id, read: () => Promise.reject(new Error("unused")) };
  const paid: [number, null] = [19.99, null];

  it.each<[string, boolean, [number, number | null]]>([
    ["a negative sale price", true, [19.99, -5]],
    ["a negative price", true, [-19.99, null]],
    ["a negative part of a cent", true, [19.99, -0.001]],
    ["an unconfirmed zero", false, [19.99, 0]],
  ])("%s on three of four games pauses the store: %s", async (_, pauses, refused) => {
    const logged = errors();
    await read([paid, paid, paid, paid], t0);
    await read([paid, refused, refused, refused], t0 + HOUR_MS);
    expect((await health(eshop))?.state).toBe(pauses ? "blocked" : undefined);
    expect(await lastError(eshop)).toBe(pauses ? "parse_rate_1_of_4" : null);
    expect(logged().some(({ event }) => event === "price_page_mostly_zero")).toBe(!pauses);
    expect(await stored(eshop, 1)).toEqual([1999]);
  });
});
