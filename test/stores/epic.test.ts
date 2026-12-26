import { epicAdapter } from "../../src/stores/epic/adapter";
import { describe, expect, it } from "vitest";
import { FetchFailure } from "../../src/prices/types";
import {
  epicAmountToMinor,
  parseEpicFreeGames,
  parseEpicSearchPage,
  unwrapEpicBody,
} from "../../src/stores/epic/parse";
import {
  EPIC_REGIONS,
  epicFollowUpPages,
  epicFreeGamesUrl,
  epicListingPlan,
  epicRequestsPerSweep,
} from "../../src/stores/epic/plan";
import challenge from "../fixtures/epic/cloudflare_challenge_403.html?raw";
import freeGamesUs from "../fixtures/epic/free_games_us.json";
import timeoutError from "../fixtures/epic/graphql_timeout_error.json";
import brOnSale from "../fixtures/epic/search_br_onsale.json";
import jpOnSale from "../fixtures/epic/search_jp_onsale.json";
import jpOnSaleViaPageRead from "../fixtures/epic/search_jp_onsale_pageread.html?raw";
import usNewest from "../fixtures/epic/search_us_newest.json";
import usOnSale from "../fixtures/epic/search_us_onsale.json";

const us = { code: "us", currency: "USD" };
const jp = { code: "jp", currency: "JPY" };
const br = { code: "br", currency: "BRL" };
const now = Date.parse("2026-12-02T20:00:00Z");
const body = (fixture: unknown) => JSON.stringify(fixture);

describe("Epic fetch plan", () => {
  it("pages one category partition at a time through the store GraphQL GET", () => {
    const plan = epicListingPlan(us);
    expect(plan.map((e) => e.key)).toEqual([
      "epic:us:full:editions:0",
      "epic:us:full:addons:0",
      "epic:us:full:other:0",
    ]);
    const url = new URL(plan[1].url);
    expect(url.origin + url.pathname).toBe("https://store.epicgames.com/graphql");
    expect(url.searchParams.get("query")).toContain("searchStore(");
    expect(url.searchParams.get("query")).not.toContain("offerMappings");
    expect(JSON.parse(url.searchParams.get("variables")!)).toEqual({
      country: "US",
      locale: "en-US",
      count: 40,
      start: 0,
      category: "addons",
      sortBy: "releaseDate",
      sortDir: "DESC",
    });
  });

  it("adds onSale only to the HOT sweep", () => {
    const [entry] = epicListingPlan(EPIC_REGIONS[3], "on_sale");
    expect(entry.key).toBe("epic:jp:on_sale:editions:0");
    expect(JSON.parse(new URL(entry.url).searchParams.get("variables")!)).toMatchObject({
      country: "JP",
      onSale: true,
    });
  });

  it("derives follow-up pages in steps of 40 and refuses to page past 10k", () => {
    const pages = epicFollowUpPages(us, "addons", 6542, "full");
    expect(pages).toHaveLength(163);
    expect(pages[0].key).toBe("epic:us:full:addons:40");
    expect(pages.at(-1)?.key).toBe("epic:us:full:addons:6520");

    const salePages = epicFollowUpPages(jp, "editions", 149, "on_sale");
    expect(
      salePages.map(({ key, url }) => ({
        key,
        start: JSON.parse(new URL(url).searchParams.get("variables")!).start,
      })),
    ).toEqual([
      { key: "epic:jp:on_sale:editions:40", start: 40 },
      { key: "epic:jp:on_sale:editions:80", start: 80 },
      { key: "epic:jp:on_sale:editions:120", start: 120 },
    ]);

    expect(() => epicFollowUpPages(us, "editions", 10_001, "full")).toThrow(/split/);
  });

  it("counts requests per sweep from the measured 2026-12-02 totals", () => {
    expect(epicRequestsPerSweep({ editions: 8558, addons: 6542, other: 167 })).toBe(383);
    expect(epicRequestsPerSweep({ editions: 149, addons: 55, other: 7 })).toBe(7);
  });

  it("builds the free-games feed URL per country", () => {
    expect(epicFreeGamesUrl(EPIC_REGIONS[3])).toBe(
      "https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=JP&allowCountries=JP",
    );
  });
});

describe("epicAmountToMinor", () => {
  it("rescales from the response's decimals to the ISO exponent", () => {
    expect(epicAmountToMinor(4949, 2, "USD")).toBe(4949);
    expect(epicAmountToMinor(8082, 0, "JPY")).toBe(8082);
    expect(epicAmountToMinor(808200, 2, "JPY")).toBe(8082);
    expect(epicAmountToMinor(49, 0, "USD")).toBe(4900);
  });

  it("rejects instead of rounding", () => {
    expect(epicAmountToMinor(808250, 2, "JPY")).toBeNull();
    expect(epicAmountToMinor(-1, 2, "USD")).toBeNull();
    expect(epicAmountToMinor(1.5, 2, "USD")).toBeNull();
    expect(epicAmountToMinor(100, 2, "XXX")).toBeNull();
  });
});

describe("parseEpicSearchPage", () => {
  it("parses a discounted base game, its edition and an add-on with their sale ends", () => {
    const result = parseEpicSearchPage(body(usOnSale), us, now);
    expect(result.total).toBe(211);
    expect(result.rejected).toEqual([]);
    expect(result.offers).toEqual([
      {
        productId: "57237655472c422082c06251e5e48b1e",
        status: "priced",
        currency: "USD",
        initialMinor: 5499,
        finalMinor: 4949,
        discountPercent: 10,
        saleEndsAt: Date.parse("2027-01-28T14:00:00.000Z"),
        meta: { title: "Tropico 7", slug: "tropico-7-eed6e3", kind: "game" },
      },
      expect.objectContaining({
        productId: "41dfe83a196c41c6b603e79ed4267b7c",
        initialMinor: 6999,
        finalMinor: 6299,
        meta: expect.objectContaining({ kind: "edition", title: "Tropico 7 - Deluxe Edition" }),
      }),
      expect.objectContaining({
        finalMinor: 899,
        saleEndsAt: Date.parse("2026-12-10T16:00:00.000Z"),
        meta: expect.objectContaining({ kind: "dlc" }),
      }),
    ]);
  });

  it("keeps JPY at zero decimals and BRL at two", () => {
    expect(parseEpicSearchPage(body(jpOnSale), jp, now).offers[0]).toMatchObject({
      currency: "JPY",
      initialMinor: 8980,
      finalMinor: 8082,
      discountPercent: 10,
    });
    expect(parseEpicSearchPage(body(brOnSale), br, now).offers[0]).toMatchObject({
      initialMinor: 23900,
      finalMinor: 21510,
    });
  });

  it("reads the same page through page-read's plaintext viewer wrapper", () => {
    expect(parseEpicSearchPage(jpOnSaleViaPageRead, jp, now)).toEqual(
      parseEpicSearchPage(body(jpOnSale), jp, now),
    );
  });

  it("marks 2099-dated placeholders as no_price and de-duplicates repeated offers", () => {
    const result = parseEpicSearchPage(body(usNewest), us, now);
    expect(result.offers.map((o) => [o.productId, o.status])).toEqual([
      ["b3c31de27f6943e5a5021cb295355059", "no_price"],
      ["b0ef951be8004c219632bdab0481c498", "no_price"],
    ]);
  });

  it("marks expired offers unavailable", () => {
    const expired = structuredClone(usOnSale);
    (expired.data.Catalog.searchStore.elements[0] as { expiryDate: string | null }).expiryDate =
      "2026-12-01T00:00:00.000Z";
    expect(parseEpicSearchPage(body(expired), us, now).offers[0].status).toBe("unavailable");
  });

  it("rejects a currency the region does not charge and a display string that disagrees", () => {
    expect(parseEpicSearchPage(body(jpOnSale), us, now).rejected[0].reason).toBe(
      "currency_mismatch",
    );
    const broken = structuredClone(usOnSale);
    broken.data.Catalog.searchStore.elements[0].price.totalPrice.fmtPrice.discountPrice = "$44.94";
    expect(parseEpicSearchPage(body(broken), us, now).rejected).toEqual([
      { productId: "57237655472c422082c06251e5e48b1e", reason: "display_mismatch" },
    ]);
  });

  it("leaves the sale end unknown when a discount has no rule end date", () => {
    const noRule = structuredClone(usOnSale);
    noRule.data.Catalog.searchStore.elements[0].price.lineOffers = [{ appliedRules: [] }];
    expect(parseEpicSearchPage(body(noRule), us, now).offers[0]).toMatchObject({
      discountPercent: 10,
      saleEndsAt: undefined,
    });
  });

  it("turns a GraphQL error with no data into a retryable failure", () => {
    const failure = (() => {
      try {
        parseEpicSearchPage(body(timeoutError), us, now);
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(FetchFailure);
    expect(failure).toMatchObject({ blocked: false, signal: "epic search: graphql_timeout" });
  });
});

describe("unwrapEpicBody", () => {
  it("flags the Cloudflare managed challenge as a block", () => {
    expect(() => unwrapEpicBody(challenge)).toThrow(
      expect.objectContaining({ blocked: true, signal: "epic: cloudflare challenge" }),
    );
  });

  it("unescapes HTML entities inside the viewer", () => {
    expect(unwrapEpicBody('<html><body><pre>{"t":"A &amp; B &lt;3"}</pre></body></html>')).toBe(
      '{"t":"A & B <3"}',
    );
  });
});

describe("parseEpicFreeGames", () => {
  it("prices the current free game at zero until its promotion ends", () => {
    const offers = parseEpicFreeGames(body(freeGamesUs), us, now).offers;
    const byTitle = new Map(offers.map((o) => [o.meta?.title, o]));
    expect(byTitle.get("Bread and Fred")).toMatchObject({
      status: "priced",
      initialMinor: 1499,
      finalMinor: 0,
      discountPercent: 100,
      saleEndsAt: Date.parse("2026-12-03T16:00:00.000Z"),
    });
    expect(byTitle.get("TerraScape")).toMatchObject({
      finalMinor: 1189,
      discountPercent: 30,
      saleEndsAt: Date.parse("2026-12-21T16:00:00.000Z"),
    });
    expect(byTitle.get("Ghostrunner 2")).toMatchObject({ finalMinor: 3999, saleEndsAt: null });
    expect(byTitle.get("Firestone – Idle Clicker Online RPG")).toMatchObject({
      finalMinor: 0,
      initialMinor: 0,
      saleEndsAt: null,
    });
  });

  it("does not report a sale end once the promotion window has passed", () => {
    const later = Date.parse("2026-12-04T00:00:00Z");
    const bread = parseEpicFreeGames(body(freeGamesUs), us, later).offers.find(
      (o) => o.meta?.title === "Bread and Fred",
    );
    expect(bread).toMatchObject({ finalMinor: 0, saleEndsAt: undefined });
  });
});

describe("Epic display scale", () => {
  it("rejects a raw amount whose display says a different number of minor units", () => {
    const abbreviated = structuredClone(usOnSale);
    const total = abbreviated.data.Catalog.searchStore.elements[0].price.totalPrice;
    total.discountPrice = 1;
    total.fmtPrice.discountPrice = "$1";
    expect(parseEpicSearchPage(body(abbreviated), us, now).rejected).toEqual([
      { productId: "57237655472c422082c06251e5e48b1e", reason: "display_mismatch" },
    ]);
  });
});

describe("Epic chained paging", () => {
  it("ends the partition when it shrank below the page, instead of reporting a block", () => {
    const shrunk = structuredClone(usOnSale);
    shrunk.data.Catalog.searchStore.paging = { count: 40, total: 35 };
    shrunk.data.Catalog.searchStore.elements = [];
    const entry = {
      key: "epic:us:on_sale:editions:40",
      url: "https://store.epicgames.com/graphql?x",
    };
    expect(epicAdapter.parseListing(body(shrunk), us, entry)).toMatchObject({
      offers: [],
      total: 0,
      next: [],
    });
  });
});
