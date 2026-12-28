import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import catalogUs from "../fixtures/xbox/displaycatalog-browse-us.json";
import saleUs from "../fixtures/xbox/emerald-browse-onsale-us.json";
import { createAccount, migrate } from "../helpers";
import { router } from "../../src/index";
import { ADAPTERS, bucketCheckKey, bucketOf, HOUR_MS } from "../../src/prices/engine";
import { applyOffers } from "../../src/prices/refresh";
import type { Offer } from "../../src/prices/types";
import { xboxAdapter } from "../../src/stores/xbox/adapter";
import { emeraldBrowseEntry, xboxMarket } from "../../src/stores/xbox/plan";

const US = xboxMarket({ code: "us" });
const T = Date.UTC(2026, 11, 2, 20);

beforeAll(async () => {
  await migrate();
});

describe("Xbox on the engine", () => {
  it("is registered with real cadences (no import-order NaN)", () => {
    const registered = ADAPTERS.xbox;
    expect(registered).toBe(xboxAdapter);
    expect(registered.hotSweepEveryMs).toBe(3 * HOUR_MS);
    expect(registered.canary).toBeTypeOf("function");
  });

  it("writes a product with no public offer once, however often the two readers check it", async () => {
    const productId = "9XBCLAIM0001";
    const market = xboxMarket({ code: "gb" });
    const claim = {
      Actions: ["Details", "Fulfill", "Purchase"],
      OrderManagementData: { Price: { ListPrice: 0, MSRP: 0, CurrencyCode: market.currency } },
    };
    const catalog = {
      ProductId: productId,
      DisplaySkuAvailabilities: [{ Availabilities: [claim] }],
    };
    const card = { productId, specificPrices: { purchaseable: [] } };
    const entry = emeraldBrowseEntry("gamepass", market);
    const hot = xboxAdapter.parseHotListing(
      JSON.stringify({ ...saleUs, productSummaries: [card] }),
      market,
      entry,
    );
    const batch = xboxAdapter.parseBatch(
      JSON.stringify({ Products: [catalog] }),
      [productId],
      market,
    );
    const bucket = { checkKey: bucketCheckKey(bucketOf(productId)), offers: batch.offers };
    const listing = { checkKey: entry.key, offers: hot.offers };
    const changes: number[] = [];
    for (const [read, reader] of [listing, bucket, listing, bucket].entries()) {
      const fetchedAt = T + read * HOUR_MS;
      const applied = await applyOffers(env, xboxAdapter, {
        ...reader,
        region: market.code,
        rawResponses: [],
        bodyHash: `${reader.checkKey}:${fetchedAt}`,
        fetchedAt,
        unconfirmedIds: [],
      });
      changes.push(applied.changes);
    }
    expect(changes).toEqual([1, 0, 0, 0]);
  });

  it.each([
    {
      name: "paid",
      listPrice: 12.5,
      msrp: 25,
      expected: {
        status: "priced",
        currency: "GBP",
        initialMinor: 2500,
        finalMinor: 1250,
        discountPercent: 50,
      },
    },
    { name: "free", listPrice: 0, msrp: 0, expected: { status: "no_price" } },
  ])("finds a $name public offer after claim-only SKUs", ({ listPrice, msrp, expected }) => {
    const productId = "9XBCLAIM0002";
    const market = xboxMarket({ code: "gb" });
    const claimSkus = [
      ["Details", "Purchase", "Curate"],
      ["Details", "Fulfill", "Purchase"],
    ].map((Actions) => ({
      Availabilities: [
        {
          Actions,
          OrderManagementData: { Price: { ListPrice: 0, MSRP: 0, CurrencyCode: "GBP" } },
        },
      ],
    }));
    const result = xboxAdapter.parseBatch(
      JSON.stringify({
        Products: [
          {
            ProductId: productId,
            DisplaySkuAvailabilities: [
              ...claimSkus,
              {
                Availabilities: [
                  {
                    Actions: ["Details", "Purchase", "Browse"],
                    OrderManagementData: {
                      Price: { ListPrice: listPrice, MSRP: msrp, CurrencyCode: "GBP" },
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
      [productId],
      market,
    );
    expect(result).toEqual({
      offers: [{ productId, ...expected, meta: { title: "", kind: "game" } }],
      rejected: [],
    });
  });

  it("hides an expired HOT discount on keyed current reads, even after an unchanged batch refresh", async () => {
    const productId = "9NJ6F163VF8C";
    const gameId = "00000000-0000-4000-8000-000000000001";
    const hotKey = "xbox:sale:us:p0";
    const batchKey = bucketCheckKey(bucketOf(productId));
    const { key } = await createAccount({ plan: "internal" });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, 'xbox-fixture', 'Xbox Fixture', 'xbox fixture', 'igdb')",
      ).bind(gameId),
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('xbox', ?1, ?2)",
      ).bind(productId, gameId),
    ]);

    const apply = (offers: readonly Offer[], checkKey: string, fetchedAt: number) =>
      applyOffers(env, xboxAdapter, {
        region: "us",
        checkKey,
        offers: offers.filter((o) => o.productId === productId),
        rawResponses: [],
        bodyHash: `${checkKey}:${fetchedAt}`,
        fetchedAt,
        unconfirmedIds: [],
      });
    const hot = xboxAdapter.parseHotListing(
      JSON.stringify(saleUs),
      US,
      emeraldBrowseEntry("sale", US),
    );
    const batch = xboxAdapter.parseBatch(JSON.stringify(catalogUs), [productId], US);
    const [discount] = batch.offers;
    if (discount?.status !== "priced") throw new Error("Missing priced Xbox batch fixture");
    const end = Date.UTC(2026, 11, 3, 9, 59, 59);

    expect((await apply(hot.offers, hotKey, T)).changes).toBe(1);
    expect((await apply(hot.offers, hotKey, T + HOUR_MS)).changes).toBe(0);
    expect((await apply(batch.offers, batchKey, T + 2 * HOUR_MS)).changes).toBe(0);
    const storedEnd = () =>
      env.DB.prepare(
        "SELECT sale_ends_at FROM price_current WHERE store = 'xbox' AND product_id = ?",
      )
        .bind(productId)
        .first("sale_ends_at");
    expect(await storedEnd()).toBe(end);

    const gamePrices = (offer: object, lowest: object | null) => ({
      offers: [offer],
      summary: [{ lowest, historicalLow: { finalMinor: 3499 } }],
    });
    const productPath = `/v1/prices/xbox/${productId}?region=us`;
    const routes = [
      { path: productPath, expected: (offer: object) => ({ prices: [offer] }) },
      {
        path: `/v1/prices/xbox?ids=${productId}&region=us`,
        expected: (offer: object) => ({ items: [{ productId, prices: [offer] }] }),
      },
      {
        path: "/v1/prices/xbox?region=us",
        expected: (offer: object) => ({ items: [{ productId, ...offer }] }),
      },
      {
        path: `/v1/games/${gameId}/prices?region=us`,
        expected: (offer: object, lowest: object | null) => ({ data: gamePrices(offer, lowest) }),
      },
      {
        path: "/v1/games/prices",
        init: { method: "POST", body: JSON.stringify({ ids: [gameId], region: "us" }) },
        expected: (offer: object, lowest: object | null) => ({
          items: [{ id: gameId, prices: gamePrices(offer, lowest) }],
        }),
      },
    ];
    const otherIsolate = {
      ...env,
      DB: new Proxy(env.DB, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    const origin = `https://${crypto.randomUUID()}.test`;
    const read = async (target: typeof env, path: string, init?: RequestInit) => {
      const ctx = createExecutionContext();
      const waitUntil = ctx.waitUntil.bind(ctx);
      let background: Promise<unknown> | undefined;
      ctx.waitUntil = (work) => {
        background = work;
        waitUntil(work);
      };
      const response = await router.handle(
        new Request(origin + path, {
          ...init,
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        }),
        target,
        ctx,
      );
      expect(response.status).toBe(200);
      if (response.headers.get("X-Read-Cache") === "miss" && Date.now() <= end - 1_000)
        await background;
      return response;
    };
    const expectReads = async (target: typeof env, cache: string, finalMinor: number | null) => {
      const price = finalMinor === null ? null : { finalMinor };
      const offer = { status: price === null ? "stale" : "priced", price };
      for (const { path, init, expected } of routes) {
        const response = await read(target, path, init);
        expect(response.headers.get("X-Read-Cache"), path).toBe(cache);
        expect(await response.json(), path).toMatchObject(expected(offer, price));
      }
    };

    const clock = vi.spyOn(Date, "now").mockReturnValue(end - 30_000);
    try {
      await expectReads(env, "miss", 3499);
      await expectReads(otherIsolate, "edge", 3499);
      clock.mockReturnValue(end - 1);
      await expectReads(env, "isolate", 3499);

      clock.mockReturnValue(end);
      await expectReads(env, "miss", null);
      await expectReads(otherIsolate, "miss", null);
      expect((await apply(batch.offers, batchKey, end)).changes).toBe(0);
      expect(await storedEnd()).toBe(end);
      await expectReads(env, "miss", null);
      expect(
        await (await read(env, `/v1/prices/xbox/${productId}/history?region=us`)).json(),
      ).toMatchObject({ changes: [{ status: "priced", price: { finalMinor: 3499 } }] });

      const regular = {
        ...discount,
        finalMinor: discount.initialMinor,
        discountPercent: 0,
        saleEndsAt: null,
      };
      clock.mockReturnValue(end + 1);
      expect((await apply([regular], batchKey, end + 1)).changes).toBe(1);
      expect(await storedEnd()).toBeNull();
      await expectReads(env, "miss", 6999);
    } finally {
      clock.mockRestore();
    }
  });
});
