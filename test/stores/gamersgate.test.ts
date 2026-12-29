import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry } from "../../src/prices/types";
import {
  classifyGamersgate,
  gamersgateAdapter,
  gamersgateCanary,
} from "../../src/stores/gamersgate/adapter";
import { displayAmount, parseGamersgateListing } from "../../src/stores/gamersgate/parse";
import {
  GAMERSGATE_REGIONS,
  gamersgatePageEntry,
  gamersgatePageOf,
} from "../../src/stores/gamersgate/plan";
import games from "../fixtures/gamersgate/games_p1.json?raw";
import offers from "../fixtures/gamersgate/offers_p1.json?raw";

const us = GAMERSGATE_REGIONS[0];
const full1 = gamersgatePageEntry(us, "full", 1);
const hot1 = gamersgatePageEntry(us, "hot", 1);
const withCatalog = (body: string, edit: (item: Record<string, unknown>[]) => void) => {
  const page = JSON.parse(body) as { catalog: Record<string, unknown>[] };
  edit(page.catalog);
  return JSON.stringify(page);
};

describe("gamersgate plan", () => {
  it("is registered, US only, over the home line, and starts each sweep at page 1", () => {
    expect(adapterFor("gamersgate")).toBe(gamersgateAdapter);
    expect(gamersgateAdapter.fetchStep).toBe("home_proxy");
    expect(gamersgateAdapter.listingPlan(us)).toEqual([
      {
        key: "gamersgate:us:full:p1",
        url: "https://www.gamersgate.com/api/games/?page=1&per_page=90&sort=alphabetically",
      },
    ]);
    expect(gamersgateAdapter.hotListingPlan!(us)).toEqual([
      {
        key: "gamersgate:us:hot:p1",
        url: "https://www.gamersgate.com/api/offers/?page=1&per_page=90&sort=alphabetically",
      },
    ]);
    expect(gamersgatePageOf("gamersgate:us:hot:p23")).toEqual({
      region: "us",
      sweep: "hot",
      page: 23,
    });
    expect(() => gamersgatePageOf("gamersgate:us:full:p0")).toThrow();
    expect(gamersgateAdapter.productUrl("3560727", "us", "1954-alcatraz")).toBe(
      "https://www.gamersgate.com/product/1954-alcatraz/",
    );
  });
});

describe("gamersgate parse", () => {
  it("reads exact prices, kinds and slugs, and chains its pages", () => {
    const parsed = parseGamersgateListing(games, us, full1);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(11);
    expect(parsed.next).toEqual([gamersgatePageEntry(us, "full", 2)]);
    expect(parsed.total).toBe(119 * 90);
    const byId = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
    expect(byId.get("3560727")).toEqual({
      productId: "3560727",
      status: "priced",
      currency: "USD",
      initialMinor: 999,
      finalMinor: 100,
      discountPercent: 90,
      meta: { title: "1954 Alcatraz", kind: "game", slug: "1954-alcatraz" },
    });
    expect(byId.get("24852700")).toMatchObject({
      initialMinor: 1999,
      finalMinor: 1999,
      discountPercent: 0,
      saleEndsAt: null,
    });
    expect(byId.get("4129182")!.meta!.kind).toBe("dlc");
    const asPage = (page: number) =>
      JSON.stringify({ ...JSON.parse(games), page_number: String(page) });
    const page2 = parseGamersgateListing(asPage(2), us, gamersgatePageEntry(us, "full", 2));
    expect(page2.next).toEqual([gamersgatePageEntry(us, "full", 3)]);
    expect(
      parseGamersgateListing(asPage(119), us, gamersgatePageEntry(us, "full", 119)).next,
    ).toEqual([]);
    expect(page2.total).toBeUndefined();
    expect(() => parseGamersgateListing(games, us, gamersgatePageEntry(us, "full", 2))).toThrow(
      "broken_gamersgate:wrong_page",
    );
    expect(parseGamersgateListing(asPage(119), us, gamersgatePageEntry(us, "full", 120))).toEqual({
      offers: [],
      rejected: [],
      next: [],
      confirmedEmpty: true,
    });
  });

  it("records unavailable products and rejects other currencies or mismatched prices", () => {
    const edited = withCatalog(games, (items) => {
      items[0].is_available = false;
      items[1].currency_code = "EUR";
      items[2].price = "$ 1.00";
      items[3].baseprice = "€ 9.99";
    });
    const parsed = parseGamersgateListing(edited, us, full1);
    expect(parsed.offers.find((offer) => offer.productId === "24852700")).toMatchObject({
      status: "unavailable",
    });
    expect(parsed.rejected.map((entry) => entry.reason)).toEqual([
      "currency_EUR",
      "price_mismatch",
      'bad_baseprice_"€ 9.99"',
    ]);
  });

  it("reads display amounts", () => {
    expect(displayAmount("$ 9.99", "$")).toBe(9.99);
    expect(displayAmount("&#36; 1,299.00", "$")).toBe(1299);
    expect(displayAmount("&#8364; 9.99", "$")).toBeNull();
    expect(displayAmount("$ 9.999", "$")).toBeNull();
    expect(displayAmount("$37.99", "$")).toBe(37.99);
    expect(displayAmount("$3,799.00", "$")).toBe(3799);
    expect(displayAmount("$123,456.78", "$")).toBe(123456.78);
    expect(displayAmount("$0.00", "$")).toBe(0);
    for (const malformed of [
      "$37,99",
      "$3,79",
      "$1,23.45",
      "$12,34,567.00",
      "$1,,299.00",
      "$,299.00",
      "$0,299.00",
      "$1299,000.00",
      "$1,299,",
      "$1.299,00",
      "$",
      "$NaN",
      "$Infinity",
      "$-9.99",
    ])
      expect(displayAmount(malformed, "$"), malformed).toBeNull();
  });

  it("rejects missing or malformed listing amounts without treating them as zero", () => {
    const cases = [
      {
        name: "missing raw price",
        amounts: { raw_price: undefined },
        reason: "bad_price_undefined",
      },
      { name: "malformed raw price", amounts: { raw_price: "0,00" }, reason: 'bad_price_"0,00"' },
      {
        name: "missing regular price",
        amounts: { baseprice: undefined },
        reason: "bad_baseprice_undefined",
      },
      {
        name: "malformed regular price",
        amounts: { baseprice: "$0,00" },
        reason: 'bad_baseprice_"$0,00"',
      },
      { name: "missing display price", amounts: { price: undefined }, reason: "price_mismatch" },
      { name: "malformed display price", amounts: { price: "$0,00" }, reason: "price_mismatch" },
      {
        name: "free sale",
        amounts: { discount_percent: 100 },
        reason: null,
        initialMinor: 999,
        discountPercent: 100,
      },
      {
        name: "zero price without a full discount",
        amounts: { discount_percent: 90 },
        reason: "unconfirmed_free_price",
      },
      {
        name: "zero regular price",
        amounts: { baseprice: "$0.00", discount_percent: 100 },
        reason: "unconfirmed_free_price",
      },
    ];
    for (const { name, amounts, reason, initialMinor, discountPercent } of cases) {
      const body = withCatalog(games, (items) => {
        items.splice(1);
        Object.assign(items[0], {
          raw_price: "0.00",
          price: "$0.00",
          baseprice: "$9.99",
          ...amounts,
        });
      });
      const parsed = parseGamersgateListing(body, us, full1);
      expect({ offers: parsed.offers, rejected: parsed.rejected }, name).toEqual(
        reason === null
          ? {
              offers: [
                {
                  productId: "24852700",
                  status: "priced",
                  currency: "USD",
                  initialMinor,
                  finalMinor: 0,
                  discountPercent,
                  meta: { title: "#DRIVE Rally", kind: "game", slug: "drive-rally" },
                },
              ],
              rejected: [],
            }
          : { offers: [], rejected: [{ productId: "24852700", reason }] },
      );
    }
  });

  it("throws on a body that is not a catalog page, or an absurd page count", () => {
    expect(() => parseGamersgateListing("<html>Just a moment...</html>", us, full1)).toThrow(
      FetchFailure,
    );
    const absurd = JSON.stringify({ ...JSON.parse(games), number_of_pages: 5000 });
    expect(() => parseGamersgateListing(absurd, us, full1)).toThrow("broken_gamersgate:page_count");
  });
});

describe("gamersgate classify and canary", () => {
  const response = (status: number, body = "") => ({ status, body, location: null });
  it("accepts catalog JSON only", () => {
    expect(classifyGamersgate(response(200, games))).toBe("ok");
    expect(classifyGamersgate(response(200, "<html><title>Just a moment...</title></html>"))).toBe(
      "blocked",
    );
    expect(classifyGamersgate(response(429))).toBe("blocked");
    expect(classifyGamersgate(response(404))).toBe("broken");
  });

  const reader = (pages: Record<string, string>) => async (entry: PlanEntry) => {
    const body = pages[entry.key];
    if (body === undefined) throw new Error(`unexpected read ${entry.key}`);
    return body;
  };

  it("checks both listings' size, prices and currency", async () => {
    const result = await gamersgateCanary(reader({ [hot1.key]: offers, [full1.key]: games }));
    // The fixtures are cut to 8 and 11 entries; live pages hold 90.
    expect(result.failures).toEqual([
      "only 8 discounted prices on offers page 1",
      "only 11 priced products on catalog page 1",
    ]);
    const euro = withCatalog(offers, (items) =>
      items.forEach((item) => (item.currency_code = "EUR")),
    );
    const failed = await gamersgateCanary(reader({ [hot1.key]: euro, [full1.key]: games }));
    expect(failed.failures.at(-1)).toBe("8 rejected: currency_EUR");
  });
});
