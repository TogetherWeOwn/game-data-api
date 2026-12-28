import { describe, expect, it } from "vitest";
import { FetchFailure } from "../../src/prices/types";
import {
  decimalToMinor,
  displayToMinor,
  parseGogCatalogPage,
  parseGogPrices,
  parseGogPromoEnd,
} from "../../src/stores/gog/parse";
import {
  GOG_REGIONS,
  gogFollowUpPages,
  gogListingPlan,
  gogListingUrl,
  gogRequestsPerSweep,
} from "../../src/stores/gog/plan";
import deEurGame from "../fixtures/gog/catalog_de_eur_game.json";
import jpUsdGame from "../fixtures/gog/catalog_jp_usd_game.json";
import ruRubGame from "../fixtures/gog/catalog_ru_rub_game.json";
import usDlc from "../fixtures/gog/catalog_us_usd_dlc.json";
import usFree from "../fixtures/gog/catalog_us_usd_free.json";
import usGame from "../fixtures/gog/catalog_us_usd_game.json";
import usLastPage from "../fixtures/gog/catalog_us_usd_game_lastpage.json";
import usPack from "../fixtures/gog/catalog_us_usd_pack.json";
import pricesDe from "../fixtures/gog/prices_de.json";
import pricesUs from "../fixtures/gog/prices_us.json";
import promoPage from "../fixtures/gog/product_page_promo_snippet.html?raw";

const us = { code: "us", currency: "USD" };
const de = { code: "de", currency: "EUR" };
const body = (fixture: unknown) => JSON.stringify(fixture);

describe("GOG fetch plan", () => {
  it("starts every region with page 1 of each productType partition", () => {
    const plan = gogListingPlan(us);
    expect(plan.map((e) => e.key)).toEqual(["gog:us:game:1", "gog:us:dlc:1", "gog:us:pack:1"]);
    const url = new URL(plan[0].url);
    expect(url.origin + url.pathname).toBe("https://catalog.gog.com/v1/catalog");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      limit: "100",
      productType: "in:game",
      page: "1",
      countryCode: "US",
      currencyCode: "USD",
    });
  });

  it("prices Japan in USD because GOG has no JPY", () => {
    expect(GOG_REGIONS.find((r) => r.code === "jp")?.currency).toBe("USD");
    expect(new URL(gogListingUrl(GOG_REGIONS[3], "dlc", 2)).searchParams.get("currencyCode")).toBe(
      "USD",
    );
  });

  it("derives follow-up pages from the reported total", () => {
    const pages = gogFollowUpPages(us, "game", usGame.productCount);
    expect(pages).toHaveLength(66);
    expect(pages[0].key).toBe("gog:us:game:2");
    expect(pages.at(-1)?.key).toBe("gog:us:game:67");
    expect(gogFollowUpPages(us, "pack", 100)).toEqual([]);
  });

  it("refuses a partition over the 10,000-result query cap instead of losing its tail", () => {
    expect(() => gogFollowUpPages(us, "game", 10_001)).toThrow(/query cap/);
  });

  it("counts requests per full sweep from the measured totals", () => {
    expect(
      gogRequestsPerSweep({
        game: usGame.productCount,
        dlc: usDlc.productCount,
        pack: usPack.productCount,
      }),
    ).toBe(134);
  });
});

describe("decimalToMinor", () => {
  it("scales by the currency exponent, not by the string", () => {
    expect(decimalToMinor("2.49", "USD")).toBe(249);
    expect(decimalToMinor("0.00", "USD")).toBe(0);
    expect(decimalToMinor("84", "RUB")).toBe(8400);
    expect(decimalToMinor("1300", "RUB")).toBe(130000);
    expect(decimalToMinor("2.5", "EUR")).toBe(250);
    expect(decimalToMinor("1400", "JPY")).toBe(1400);
  });

  it("rejects instead of rounding", () => {
    expect(decimalToMinor("2.499", "USD")).toBeNull();
    expect(decimalToMinor("10.5", "JPY")).toBeNull();
    expect(decimalToMinor("2,49", "USD")).toBeNull();
    expect(decimalToMinor("-1.00", "USD")).toBeNull();
    expect(decimalToMinor("1.00", "XXX")).toBeNull();
  });
});

describe("parseGogCatalogPage", () => {
  it("parses a discounted game and a full-price preorder", () => {
    const result = parseGogCatalogPage(body(usGame), us);
    expect(result.total).toBe(6669);
    expect(result.rejected).toEqual([]);
    expect(result.offers).toEqual([
      {
        productId: "1207658787",
        status: "priced",
        currency: "USD",
        initialMinor: 999,
        finalMinor: 249,
        discountPercent: 75,
        saleEndsAt: undefined,
        meta: {
          title: "Heroes of Might and Magic® 3: Complete",
          slug: "heroes_of_might_and_magic_3_complete_edition",
          kind: "game",
        },
      },
      expect.objectContaining({
        productId: "1477689565",
        initialMinor: 2999,
        finalMinor: 2999,
        discountPercent: 0,
        saleEndsAt: null,
      }),
    ]);
  });

  it("reads EUR display strings with decimal commas", () => {
    const [offer] = parseGogCatalogPage(body(deEurGame), de).offers;
    expect(offer).toMatchObject({
      currency: "EUR",
      initialMinor: 909,
      finalMinor: 225,
      discountPercent: 75,
    });
  });

  it("scales whole-unit RUB amounts into ISO minor units", () => {
    const result = parseGogCatalogPage(body(ruRubGame), { code: "ru", currency: "RUB" });
    expect(
      result.offers.map((o) => o.status === "priced" && [o.initialMinor, o.finalMinor]),
    ).toEqual([
      [49900, 8400],
      [130000, 130000],
    ]);
  });

  it("maps dlc and packs to offer kinds", () => {
    expect(parseGogCatalogPage(body(usDlc), us).offers[0]).toMatchObject({
      finalMinor: 1799,
      meta: { kind: "dlc" },
    });
    expect(parseGogCatalogPage(body(usPack), us).offers[0]).toMatchObject({
      finalMinor: 3199,
      meta: { kind: "bundle" },
    });
  });

  it("keeps free games as a zero price and coming-soon games as no_price", () => {
    expect(parseGogCatalogPage(body(usFree), us).offers[0]).toMatchObject({
      status: "priced",
      finalMinor: 0,
      initialMinor: 0,
      discountPercent: 0,
    });
    const last = parseGogCatalogPage(body(usLastPage), us).offers;
    expect(last.map((o) => o.status)).toEqual(["priced", "priced", "priced", "no_price"]);
  });

  it("rejects a product whose currency is not the region's", () => {
    const result = parseGogCatalogPage(body(jpUsdGame), { code: "jp", currency: "JPY" });
    expect(result.offers).toEqual([]);
    expect(result.rejected[0].reason).toBe("currency_mismatch");
  });

  it("rejects a product whose display string disagrees with its numeric amount", () => {
    const broken = structuredClone(usGame);
    broken.products[0].price.final = "$2.94";
    const result = parseGogCatalogPage(body(broken), us);
    expect(result.rejected).toEqual([{ productId: "1207658787", reason: "display_mismatch" }]);
    expect(result.offers).toMatchObject([{ productId: "1477689565", finalMinor: 2999 }]);

    const brokenPreorder = structuredClone(usGame);
    brokenPreorder.products[1].price.final = "$29.49";
    const other = parseGogCatalogPage(body(brokenPreorder), us);
    expect(other.rejected).toEqual([{ productId: "1477689565", reason: "display_mismatch" }]);
    expect(other.offers).toMatchObject([{ productId: "1207658787", finalMinor: 249 }]);
  });

  it("drops duplicate ids within a page", () => {
    const dup = structuredClone(usGame);
    dup.products.push(dup.products[0]);
    expect(parseGogCatalogPage(body(dup), us).offers).toHaveLength(2);
  });

  it("treats GOG's error array and non-JSON as a failed fetch, not an empty page", () => {
    expect(() => parseGogCatalogPage('["Invalid request parameters. Error Id is x"]', us)).toThrow(
      FetchFailure,
    );
    expect(() => parseGogCatalogPage("<html>", us)).toThrow(FetchFailure);
  });
});

describe("parseGogPromoEnd", () => {
  it("reads the product page countdown with its offset", () => {
    expect(parseGogPromoEnd(promoPage)).toBe(Date.parse("2026-12-03T07:59:59Z"));
  });

  it("returns null when no promotion is running", () => {
    expect(parseGogPromoEnd("window.productcardData.cardProductPromoEndDate = null;")).toBeNull();
    expect(parseGogPromoEnd("<html></html>")).toBeNull();
  });
});

describe("parseGogPrices (canary cross-check)", () => {
  it("reads the region currency from the batch price API", () => {
    expect(parseGogPrices(body(pricesUs), us).get("1207658787")).toEqual({
      initialMinor: 999,
      finalMinor: 249,
    });
    expect(parseGogPrices(body(pricesDe), de).get("1207658787")).toEqual({
      initialMinor: 909,
      finalMinor: 225,
    });
  });

  it("agrees with the catalog listing for every fixture product", () => {
    const listed = parseGogCatalogPage(body(usGame), us).offers;
    const api = parseGogPrices(body(pricesUs), us);
    for (const offer of listed) {
      if (offer.status !== "priced") continue;
      expect(api.get(offer.productId)).toEqual({
        initialMinor: offer.initialMinor,
        finalMinor: offer.finalMinor,
      });
    }
  });
});

describe("GOG parser bounds", () => {
  it("reads display prices in minor units, including decimal commas and whole units", () => {
    expect(displayToMinor("$2.49", "USD")).toBe(249);
    expect(displayToMinor("2,25 €", "EUR")).toBe(225);
    expect(displayToMinor("$1,299.99", "USD")).toBe(129999);
    expect(displayToMinor("1 300 ₽", "RUB")).toBe(130000);
    expect(displayToMinor("free", "USD")).toBeNull();
  });

  it("rejects a numeric field off by a factor that the display string contradicts", () => {
    const scaled = structuredClone(usGame);
    scaled.products[0].price.finalMoney.amount = "249";
    scaled.products[0].price.baseMoney.amount = "999";
    expect(parseGogCatalogPage(body(scaled), us).rejected).toEqual([
      { productId: "1207658787", reason: "display_mismatch" },
    ]);
  });

  it("counts malformed ids and missing prices as rejections", () => {
    const odd = structuredClone(usGame);
    (odd.products[0] as { id: string }).id = "../1";
    (odd.products[1] as { price: unknown }).price = null;
    expect(parseGogCatalogPage(body(odd), us).rejected.map((r) => r.reason)).toEqual([
      "malformed_id",
      "price_missing",
    ]);
  });

  it("refuses oversized pages and malformed totals", () => {
    const huge = { ...usGame, products: Array.from({ length: 151 }, () => usGame.products[0]) };
    expect(() => parseGogCatalogPage(body(huge), us)).toThrow(FetchFailure);
    expect(() => parseGogCatalogPage(body({ ...usGame, productCount: -1 }), us)).toThrow(
      FetchFailure,
    );
  });

  it("turns a malformed price API answer into a failed read, not a crash", () => {
    expect(() => parseGogPrices("not json", us)).toThrow(FetchFailure);
    expect(() => parseGogPrices("{}", us)).toThrow(FetchFailure);
  });
});

describe("GOG amount length bounds", () => {
  it("refuses amounts and display strings longer than any price", () => {
    expect(decimalToMinor(`1.${"0".repeat(5000)}1`, "USD")).toBeNull();
    expect(displayToMinor(`$${"1".repeat(100)}`, "USD")).toBeNull();
  });
});
