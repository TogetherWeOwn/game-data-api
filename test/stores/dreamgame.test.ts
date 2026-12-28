import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { refreshListingEntry } from "../../src/prices/listing";
import { FetchFailure, type PlanEntry } from "../../src/prices/types";
import {
  classifyDreamgame,
  dreamgameAdapter,
  dreamgameCanary,
} from "../../src/stores/dreamgame/adapter";
import { pageModel, parseListingPage } from "../../src/stores/dreamgame/parse";
import { DREAMGAME_REGIONS, entryKind, pageEntry } from "../../src/stores/dreamgame/plan";
import deals from "../fixtures/dreamgame/deals_p1.html?raw";
import games from "../fixtures/dreamgame/games_p2.html?raw";
import { migrate } from "../helpers";

const us = DREAMGAME_REGIONS[0];

describe("dreamgame plan", () => {
  it("starts each sweep at page 1 of its listing, sorted by name", () => {
    expect(dreamgameAdapter.listingPlan(us)).toEqual([
      {
        key: "dreamgame:us:full:p1",
        url: "https://www.dreamgame.com/en/games?orderby=5&pagenumber=1",
      },
    ]);
    expect(dreamgameAdapter.hotListingPlan!(us)).toEqual([
      {
        key: "dreamgame:us:hot:p1",
        url: "https://www.dreamgame.com/en/dream-deals?orderby=5&pagenumber=1",
      },
    ]);
    expect(entryKind("dreamgame:us:hot:p16")).toEqual({ region: "us", sweep: "hot", page: 16 });
    expect(entryKind("dreamgame:us:hot:p1")).toEqual({ region: "us", sweep: "hot", page: 1 });
    expect(() => entryKind("dreamgame:us:hot:p0")).toThrow(
      /^not a dreamgame listing key: dreamgame:us:hot:p0$/,
    );
  });
});

describe("dreamgame parse", () => {
  it("reads exact dollar prices, discounts and catalog hints from the page model", () => {
    const parsed = parseListingPage(deals, us, "hot", 1);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.total).toBe(370);
    const byId = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
    expect(byId.get("69f9e12eb34db7b3e9b5cf9c")).toMatchObject({
      status: "priced",
      currency: "USD",
      initialMinor: 5999,
      finalMinor: 4799,
      discountPercent: 20,
      meta: { kind: "game", title: "STAR WARS: Galactic Racer™", slug: "star-wars-galactic-racer" },
    });
    expect(byId.get("69f9e12eb34db7b3e9b5cf9c")).not.toHaveProperty("saleEndsAt");
    expect(byId.get("6a444d12795823e48d1f75ed")).toMatchObject({ status: "unavailable" });
    expect(byId.get("6aa41578c95cf8a12dcc86f6")!.meta!.kind).toBe("bundle");
    expect(parsed.offers.some((offer) => offer.meta?.steamAppId !== undefined)).toBe(false);
  });

  it("asks for every further page from page 1 only", () => {
    const first = parseListingPage(deals, us, "hot", 1);
    expect(first.next.map((entry) => entry.key)).toEqual(
      Array.from({ length: 15 }, (_, index) => `dreamgame:us:hot:p${index + 2}`),
    );
    const second = parseListingPage(games, us, "full", 2);
    expect(second.next).toEqual([]);
    expect(second.total).toBe(2218);
    expect(
      second.offers.find((offer) => offer.productId === "68f3254a33189b16b1a53fe7"),
    ).toMatchObject({
      status: "priced",
      initialMinor: 2999,
      finalMinor: 2999,
      discountPercent: 0,
      saleEndsAt: null,
    });
  });

  it("rejects prices shown in another currency, and fails on a page without its model", () => {
    const euro = deals.replace('"Price": "$47.99"', '"Price": "47,99 €"');
    expect(parseListingPage(euro, us, "hot", 1).rejected).toEqual([
      { productId: "69f9e12eb34db7b3e9b5cf9c", reason: "currency_mismatch" },
    ]);
    expect(() => parseListingPage("<html><head></head></html>", us, "hot", 1)).toThrow(
      /without its catalog model/,
    );
    expect(() => parseListingPage("<html><head></head></html>", us, "hot", 1)).toThrow(
      FetchFailure,
    );
    expect(() => parseListingPage(deals, us, "hot", 2)).toThrow(
      /^dreamgame page 2 answered as another page$/,
    );
    expect(pageModel(deals)!.Name).toBe("Dream Deals™");
    const emptied = deals.replace(/"Products": \[.*\], "Id"/s, '"Products": [], "Id"');
    expect(() => parseListingPage(emptied, us, "hot", 1)).toThrow(
      /page 1 empty in a listing of 370/,
    );
    const shrunk = emptied
      .replace('"TotalItems": 370', '"TotalItems": 24')
      .replace('"TotalPages": 16', '"TotalPages": 1')
      .replace('"PageNumber": 1', '"PageNumber": 2');
    expect(parseListingPage(shrunk, us, "hot", 2)).toEqual({
      offers: [],
      rejected: [],
      next: [],
      confirmedEmpty: true,
    });
    expect(() =>
      parseListingPage(deals.replace('"TotalPages": 16', '"TotalPages": 0'), us, "hot", 1),
    ).toThrow(/370 items in 0 pages, not pages of 24/);
    expect(() =>
      parseListingPage(deals.replace('"PageSize": 24', '"PageSize": 12'), us, "hot", 1),
    ).toThrow(/^dreamgame paging 370 items in 16 pages, not pages of 24$/);
    for (const size of ['"' + "x".repeat(5000) + '"', '{"a": [1, 2]}', "1e308"]) {
      expect(() =>
        parseListingPage(deals.replace('"PageSize": 24', `"PageSize": ${size}`), us, "hot", 1),
      ).toThrow(/^dreamgame paging 370 items in 16 pages, not pages of 24$/);
    }
  });
});

describe("dreamgame stored prices", () => {
  beforeAll(migrate);

  const at = Date.parse("2026-12-19T12:00:00Z");
  const id = (value: number) => value.toString(16).padStart(24, "0");
  // Four healthy neighbours keep one rejected product above the sweep's minimum parse rate.
  const neighbours = [1, 2, 3, 4].map((value) => ({
    Id: id(value),
    ProductPrice: { DisableBuyButton: true },
  }));

  // Page, Price, PriceValue, OldPrice, OldPriceValue, then the stored row or null.
  it.each([
    [1, "$37.99", 37.99, null, 0, { initial: 3799, final: 3799, percent: 0 }],
    [2, "$3,799.00", 3799, null, 0, { initial: 379900, final: 379900, percent: 0 }],
    [3, "$3799.00", 3799, null, 0, { initial: 379900, final: 379900, percent: 0 }],
    [4, "$37.99", 37.99, "$59.99", 59.99, { initial: 5999, final: 3799, percent: 37 }],
    [5, "$37.99", 37.99, "$3,799.00", 3799, { initial: 379900, final: 3799, percent: 99 }],
    [6, "$37,99", 3799, null, 0, null],
    [7, "$37,99", 37.99, null, 0, null],
    [8, "$0,037.99", 37.99, null, 0, null],
    [9, "$37.99", 47.99, null, 0, null],
    [10, "$37.99", 37.99, "$37,99", 3799, null],
    [11, "$37.99", 37.99, "$59,99", 59.99, null],
    [12, "$37.99", 37.99, "$59.99", 69.99, null],
  ])(
    "page %i stores %s (%d), was %s (%d), as %o",
    async (page, Price, PriceValue, OldPrice, OldPriceValue, row) => {
      const productId = id(100 + page);
      const model = {
        PagingFilteringContext: { PageNumber: page, PageSize: 24, TotalItems: 288, TotalPages: 12 },
        Products: [
          { Id: productId, ProductPrice: { Price, PriceValue, OldPrice, OldPriceValue } },
          ...neighbours,
        ],
      };
      const outcome = await refreshListingEntry(
        env,
        dreamgameAdapter,
        {
          kind: "price.listing",
          store: "dreamgame",
          region: us.code,
          sweep: "full",
          sweepAt: at,
          first: false,
          entry: pageEntry(us, "full", page),
        },
        async () => new Response(`<html><script>this.Model = ${JSON.stringify(model)};</script>`),
        () => at,
      );
      const stored = await env.DB.prepare(
        `SELECT initial_minor AS initial, final_minor AS final, discount_percent AS percent
       FROM price_current WHERE store = 'dreamgame' AND product_id = ?1`,
      )
        .bind(productId)
        .first();
      expect(stored).toEqual(row);
      expect(outcome).toMatchObject({ productsChecked: 5, rejected: row === null ? 1 : 0 });
    },
  );
});

describe("dreamgame registration and canary", () => {
  it("is registered as a home-line scrape that links games by title", () => {
    expect(adapterFor("dreamgame")).toBe(dreamgameAdapter);
    expect(dreamgameAdapter).toMatchObject({
      route: "scrape",
      fetchStep: "home_proxy",
      apiSellable: true,
    });
    expect(dreamgameAdapter.productUrl("x", "us", "rounds-4")).toBe(
      "https://www.dreamgame.com/en/rounds-4",
    );
    expect(
      dreamgameAdapter.catalogHint!(
        "a",
        { kind: "game", title: "ROUNDS", steamAppId: "1557740" },
        null,
      ),
    ).toEqual({ productId: "a", title: "ROUNDS", exactTitle: true });
    expect(
      dreamgameAdapter.catalogHint!("a", { kind: "dlc", title: "X Soundtrack" }, null),
    ).toEqual({ productId: "a" });
  });

  it("classifies Cloudflare pages as blocks", () => {
    expect(classifyDreamgame({ status: 200, location: null, body: deals })).toBe("ok");
    expect(
      classifyDreamgame({
        status: 403,
        location: null,
        body: "<title>Attention Required! | Cloudflare</title>",
      }),
    ).toBe("blocked");
    expect(
      classifyDreamgame({
        status: 200,
        location: null,
        body: "<html><title>Just a moment...</title>",
      }),
    ).toBe("blocked");
    expect(classifyDreamgame({ status: 500, location: null, body: "<html>" })).toBe("broken");
  });

  const reader = (dealsPage: string, gamesPage: string) => async (entry: PlanEntry) =>
    entry.key.includes(":hot:") ? dealsPage : gamesPage;
  const gamesPage1 = games.replace('"PageNumber": 2', '"PageNumber": 1');

  it("passes on both listings' first pages", async () => {
    expect(await dreamgameCanary(reader(deals, gamesPage1))).toEqual({
      failures: [],
      storeCalls: 2,
      productsChecked: 31,
    });
  });

  it("fails on a thin listing or a currency change", async () => {
    const thin = gamesPage1
      .replace('"TotalItems": 2218', '"TotalItems": 12')
      .replace('"TotalPages": 93', '"TotalPages": 1');
    const euro = deals.replace(/"Price": "\$/g, '"Price": "€');
    const result = await dreamgameCanary(reader(euro, thin));
    expect(result.failures).toEqual([
      "only 12 games",
      "only 0 discounted prices on deals page 1",
      "7 rejected: currency_mismatch",
    ]);
  });
});
