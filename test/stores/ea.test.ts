import { describe, expect, it } from "vitest";
import {
  EA_REGIONS,
  createEaAdapter,
  eaAdapter,
  eaCanary,
  eaDetailRequest,
  eaListingPlan,
  eaSubscriptionPlan,
  parseEaGameDetail,
  parseEaListing,
  parseEaSubscriptionPage,
} from "../../src/stores/ea";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PricedOffer } from "../../src/prices/types";
import apexUs from "../fixtures/ea/game-apex-legends-us.json";
import bf1De from "../fixtures/ea/game-battlefield-1-de.json";
import bf1Jp from "../fixtures/ea/game-battlefield-1-jp.json";
import bf1Us from "../fixtures/ea/game-battlefield-1-us.json";
import listDe from "../fixtures/ea/list-de-offset20.json";
import listJp from "../fixtures/ea/list-jp-offset20.json";
import listPl from "../fixtures/ea/list-pl-offset20.json";
import listUs from "../fixtures/ea/list-us-offset20.json";
import subPro from "../fixtures/ea/subscription-ea-play-pro-offset100.json";
import subPlay from "../fixtures/ea/subscription-ea-play.json";

const US = { code: "us", currency: "USD" };
const DE = { code: "de", currency: "EUR" };
const JP = { code: "jp", currency: "JPY" };
const PL = { code: "pl", currency: "PLN" };
const body = (fixture: unknown) => JSON.stringify(fixture);
const find = (offers: { productId: string }[], id: string) => offers.find((offer) => offer.productId === id) as PricedOffer;

describe("EA plans", () => {
  it("sweeps the game list 20 at a time with the region as override-country-code", () => {
    const plan = eaListingPlan(JP);
    const last = new URL(plan[plan.length - 1].url);

    expect(plan).toHaveLength(12);
    expect(plan[0].key).toBe("ea:list:jp:0");
    expect(last.origin + last.pathname).toBe("https://drop-api.ea.com/game/list");
    expect(Object.fromEntries(last.searchParams)).toEqual({
      locale: "en",
      "override-country-code": "JP",
      offset: "220",
      limit: "20",
    });
  });

  it("reads product detail and EA Play catalogues from the same API", () => {
    expect(eaDetailRequest("battlefield/battlefield-1", DE)).toEqual({
      key: "ea:game:de:battlefield/battlefield-1",
      url: "https://drop-api.ea.com/game/battlefield-1?locale=en&override-country-code=DE",
    });
    expect(eaDetailRequest("battlefield/battlefield-1:revolution-edition", DE).key).toBe("ea:game:de:battlefield/battlefield-1");
    expect(eaDetailRequest("battlefield/battlefield-1/battlefield-1-battlepack", DE).key).toBe("ea:game:de:battlefield/battlefield-1");
    expect(eaSubscriptionPlan("ea-play")).toHaveLength(6);
    expect(eaSubscriptionPlan("ea-play-pro")).toHaveLength(7);
    expect(new URL(eaSubscriptionPlan("ea-play-pro")[0].url).searchParams.get("subscriptionLevel")).toBe("ea-play-pro");
  });

  it("costs 12 listing requests per region plus 13 EA Play requests per full sweep", () => {
    const listing = EA_REGIONS.flatMap(eaListingPlan).length;
    const subscriptions = eaSubscriptionPlan("ea-play").length + eaSubscriptionPlan("ea-play-pro").length;
    expect(EA_REGIONS).toHaveLength(19);
    expect(listing + subscriptions).toBe(241);
  });
});

describe("parseEaListing", () => {
  it("reads each game's lowest edition with base, sale price and discount", () => {
    const result = parseEaListing(body(listUs), US);

    expect(result.total).toBe(204);
    expect(result.rejected).toEqual([]);
    expect(find(result.offers, "simcity/simcity-4")).toEqual({
      productId: "simcity/simcity-4",
      status: "priced",
      currency: "USD",
      initialMinor: 1999,
      finalMinor: 499,
      discountPercent: 75,
      saleEndsAt: null,
      meta: { kind: "game", slug: "simcity-4", title: expect.any(String) },
    });
    expect(find(result.offers, "jade-empire/jade-empire")).toMatchObject({ initialMinor: 1499, finalMinor: 374, discountPercent: 75 });
  });

  it("marks games EA lists without an EA app price unavailable", () => {
    const result = parseEaListing(body(listUs), US);
    expect(result.offers.find((offer) => offer.productId === "big-money/big-money")?.status).toBe("unavailable");
    expect(result.offers.filter((offer) => offer.status === "unavailable")).toHaveLength(5);
  });

  it("reads decimal-comma, zero-decimal and suffix-symbol display prices", () => {
    expect(find(parseEaListing(body(listDe), DE).offers, "simcity/simcity-4")).toMatchObject({ initialMinor: 1999, finalMinor: 499 });
    expect(find(parseEaListing(body(listJp), JP).offers, "simcity/simcity-4")).toMatchObject({ initialMinor: 2000, finalMinor: 500 });
    expect(find(parseEaListing(body(listPl), PL).offers, "simcity/simcity-4")).toMatchObject({ initialMinor: 6990, finalMinor: 1747 });
  });

  it("fails the page when drop-api answers in another country's currency", () => {
    expect(() => parseEaListing(body(listDe), US)).toThrow("ea:currency_mismatch:us/USD/EUR");
  });

  it("flags a catalogue larger than the planned sweep", () => {
    const result = parseEaListing(body({ ...listUs, totalItems: 300 }), US);
    expect(result.rejected).toContainEqual({ productId: "*", reason: "listing_truncated:240/300" });
  });

  it("rejects prices it cannot trust instead of guessing", () => {
    const price = (displayTotal: string, displayTotalWithDiscount: string, discountPercentage: number) => ({
      displayTotal,
      displayTotalWithDiscount,
      discountPercentage,
      currency: "USD",
    });
    const items = [
      { slug: "a", franchiseSlug: "f", price: price("$9.99", "$19.99", 0) },
      { slug: "b", franchiseSlug: "f", price: price("$19.99", "$9.99", 20) },
      { slug: "c", franchiseSlug: "f", price: price("Free", "Free", 0) },
      { slug: "d", franchiseSlug: "f", price: price("$19", "$19", 0) },
      { slug: "../e", franchiseSlug: "f", price: price("$1.00", "$1.00", 0) },
    ];
    const result = parseEaListing(body({ items, totalItems: 3 }), US);

    expect(result.offers).toEqual([]);
    expect(result.rejected.map((r) => [r.productId, r.reason.split(":")[0]])).toEqual([
      ["f/a", "base_below_final"],
      ["f/b", "discount_mismatch"],
      ["f/c", "bad_price"],
      ["f/d", "bad_price"],
      ["?", "missing_slug"],
    ]);
  });

  it("treats an HTML body as a block", () => {
    const error = (() => {
      try {
        parseEaListing("<html><title>Access Denied</title></html>", US);
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(FetchFailure);
    expect(error).toMatchObject({ signal: "ea:unparseable", blocked: true });
  });
});

const bf1 = (region: { code: string; currency: string }) => eaDetailRequest("battlefield/battlefield-1", region);

describe("parseEaGameDetail", () => {
  it("prices every EA app edition and add-on", () => {
    const result = parseEaGameDetail(body(bf1Us), US, bf1(US));

    expect(result.rejected).toEqual([]);
    expect(find(result.offers, "battlefield/battlefield-1:standard")).toMatchObject({
      initialMinor: 1999,
      finalMinor: 99,
      discountPercent: 95,
      meta: { kind: "edition", slug: "battlefield-1", edition: "Standard Edition", title: "Battlefield 1 - Standard Edition" },
    });
    expect(find(result.offers, "battlefield/battlefield-1:revolution-edition")).toMatchObject({ initialMinor: 3999, finalMinor: 199 });
    expect(find(result.offers, "battlefield/battlefield-1/battlefield-1-shortcut-kit-assault-bundle")).toMatchObject({
      finalMinor: 999,
      meta: { kind: "bundle" },
    });
    expect(find(result.offers, "battlefield/battlefield-1/battlefield-1-battlepack")).toMatchObject({ finalMinor: 199, meta: { kind: "dlc" } });
    expect(result.offers).toHaveLength(7);
  });

  it("reads the same game in EUR and JPY", () => {
    expect(find(parseEaGameDetail(body(bf1De), DE, bf1(DE)).offers, "battlefield/battlefield-1:standard")).toMatchObject({ initialMinor: 1999, finalMinor: 99 });
    expect(find(parseEaGameDetail(body(bf1Jp), JP, bf1(JP)).offers, "battlefield/battlefield-1:standard")).toMatchObject({ initialMinor: 2000, finalMinor: 100 });
  });

  it("marks a free-to-play game no_price", () => {
    const result = parseEaGameDetail(body(apexUs), US, eaDetailRequest("apex-legends/apex-legends", US));
    expect(result.offers).toEqual([
      { productId: "apex-legends/apex-legends:standard", status: "no_price", meta: expect.objectContaining({ kind: "edition" }) },
    ]);
  });

  it("fails a detail body for a different game than the entry asked for", () => {
    expect(() => parseEaGameDetail(body(apexUs), US, bf1(US))).toThrow("ea:detail_mismatch");
  });
});

describe("parseEaSubscriptionPage", () => {
  it("lists EA Play games by store slug and by the game they belong to", () => {
    const play = parseEaSubscriptionPage(body(subPlay), "ea-play");
    const pro = parseEaSubscriptionPage(body(subPro), "ea-play-pro");

    expect(play.total).toBe(83);
    expect(play.availability[0]).toEqual({ productId: "populous/populous-the-beginning", plans: ["EA_PLAY"] });
    expect(pro.total).toBe(109);
    expect(pro.availability.map((a) => a.productId)).toContain("wing-commander/wing-commander");
    expect(pro.availability.map((a) => a.productId)).toContain("wing-commander/wing-commander-35th-anniversary-edition");
  });
});

describe("createEaAdapter", () => {
  it("is a direct store_api listing adapter", () => {
    const adapter = createEaAdapter();
    expect(adapter).toMatchObject({ store: "ea", route: "store_api", fetchStep: "direct", apiSellable: true, mode: "listing" });
    const entry = adapter.detailRequest!("battlefield/battlefield-1", US);
    const offers = adapter.parseDetail!(body(bf1Us), US, entry).offers;
    expect(offers).toHaveLength(7);
    expect(offers.every((offer) => adapter.productIdPattern.test(offer.productId))).toBe(true);
    expect(adapter.productIdPattern.test("../etc")).toBe(false);
    expect(adapter.productUrl("battlefield/battlefield-1:standard", "us")).toBe("https://www.ea.com/games/battlefield/battlefield-1");
    expect(adapter.productUrl("battlefield/battlefield-1/battlefield-1-battlepack", "de")).toBe(
      "https://www.ea.com/games/battlefield/battlefield-1/buy/addon/battlefield-1-battlepack",
    );
  });
});

describe("eaCanary", () => {
  const priceOf = (displayTotal: string, displayTotalWithDiscount: string, discountPercentage: number) => ({
    displayTotal,
    displayTotalWithDiscount,
    discountPercentage,
    currency: "USD",
  });
  const listing = (price: object) =>
    body({
      totalItems: 204,
      items: [
        { slug: "big-money", franchiseSlug: "big-money", price: {} },
        { slug: "battlefield-1", franchiseSlug: "battlefield", price },
      ],
    });
  const reader = (listingBody: string) => {
    const urls: string[] = [];
    const read = async (entry: { url: string }) => {
      urls.push(entry.url);
      return entry.url.includes("/game/list") ? listingBody : body(bf1Us);
    };
    return { urls, read };
  };

  it("passes when the listing's lowest edition matches an edition on the product detail", async () => {
    const { urls, read } = reader(listing(priceOf("$19.99", "$0.99", 95)));
    const result = await eaCanary(read);

    expect(result).toEqual({ failures: [], storeCalls: 2, productsChecked: 3 });
    expect(urls[1]).toBe("https://drop-api.ea.com/game/battlefield-1?locale=en&override-country-code=US");
  });

  it("reports a listing price no edition has, and a collapsed listing", async () => {
    const { read } = reader(listing(priceOf("$19.99", "$4.99", 75)).replace('"totalItems":204', '"totalItems":12'));
    const result = await eaCanary(read);

    expect(result.failures).toEqual([
      "listing total 12",
      "battlefield/battlefield-1: listing 1999/499 matches no edition (1999/99, 3999/199)",
    ]);
  });

  it("fails after three listing pages without a priced game", async () => {
    const { read } = reader(body({ totalItems: 204, items: [{ slug: "big-money", franchiseSlug: "big-money", price: {} }] }));
    const result = await eaCanary(read);
    expect(result).toEqual({ failures: ["no priced game in the first 3 listing pages"], storeCalls: 3, productsChecked: 0 });
  });

  it("is registered behind the canary gate with a 6 h sweep", () => {
    expect(adapterFor("ea")).toBe(eaAdapter);
    expect(eaAdapter).toMatchObject({ mode: "listing", sweepEveryMs: 6 * 3_600_000 });
    expect(typeof eaAdapter.canary).toBe("function");
  });
});
