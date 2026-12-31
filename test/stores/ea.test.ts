import { describe, expect, it } from "vitest";
import {
  EA_REGIONS,
  createEaAdapter,
  eaAdapter,
  eaCanary,
  eaDetailRequest,
  eaListingPage,
  eaListingPlan,
  eaRecheckPlan,
  parseEaPage,
  parseEaRecheck,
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
const at20 = (region: { code: string; currency: string }) => eaListingPage(region, 20);
const find = (offers: { productId: string }[], id: string) =>
  offers.find((offer) => offer.productId === id) as PricedOffer;

describe("EA plans", () => {
  it("starts at the first page of the game list with the region as override-country-code", () => {
    for (const { region, key, country } of [
      { region: JP, key: "ea:list:jp:0", country: "JP" },
      { region: DE, key: "ea:list:de:0", country: "DE" },
    ]) {
      const plan = eaListingPlan(region);
      expect(plan).toHaveLength(1);
      expect(plan[0].key).toBe(key);

      const url = new URL(plan[0].url);
      expect(url.origin + url.pathname).toBe("https://drop-api.ea.com/game/list");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        locale: "en",
        "override-country-code": country,
        offset: "0",
        limit: "20",
      });
    }
    expect(eaRecheckPlan(JP)[0].key).toBe("ea:recheck:jp:0");
  });

  it("follows the first page with the rest of the list, bounded by the reported total", () => {
    const first = parseEaListing(body({ ...listUs, totalItems: 204 }), US, eaListingPlan(US)[0]);
    expect(first.next?.map((entry) => entry.key)).toEqual(
      Array.from({ length: 10 }, (_, i) => `ea:list:us:${(i + 1) * 20}`),
    );

    const recheck = parseEaListing(body(listUs), US, eaRecheckPlan(US)[0]);
    expect(recheck.next?.[0].key).toBe("ea:recheck:us:20");
    expect(parseEaListing(body(listUs), US, at20(US)).next).toBeUndefined();
  });

  it("treats a page past the total as the end of the list, not an empty page", () => {
    expect(
      parseEaListing(body({ items: [], totalItems: 204 }), US, eaListingPage(US, 220)),
    ).toEqual({ offers: [], rejected: [], confirmedEmpty: true });
    expect(
      parseEaListing(body({ items: [], totalItems: 204 }), US, eaListingPage(US, 40)).total,
    ).toBe(204);
  });

  it("reads product detail and EA Play catalogues from the same API", () => {
    expect(eaDetailRequest("battlefield/battlefield-1", DE)).toEqual({
      key: "ea:game:de:battlefield/battlefield-1",
      url: "https://drop-api.ea.com/game/battlefield-1?locale=en&override-country-code=DE",
    });
    expect(eaDetailRequest("battlefield/battlefield-1:revolution-edition", DE).key).toBe(
      "ea:game:de:battlefield/battlefield-1",
    );
    expect(eaDetailRequest("battlefield/battlefield-1/battlefield-1-battlepack", DE).key).toBe(
      "ea:game:de:battlefield/battlefield-1",
    );
    expect(eaSubscriptionPlan("ea-play")).toHaveLength(6);
    expect(eaSubscriptionPlan("ea-play-pro")).toHaveLength(7);
    expect(
      new URL(eaSubscriptionPlan("ea-play-pro")[0].url).searchParams.get("subscriptionLevel"),
    ).toBe("ea-play-pro");
  });

  it("prices one region per currency, so the currency proves the country override took", () => {
    const currencies = EA_REGIONS.map((region) => region.currency);
    expect(EA_REGIONS).toHaveLength(13);
    expect(new Set(currencies).size).toBe(currencies.length);
  });
});

describe("parseEaListing", () => {
  it("reads each game's lowest edition with base, sale price and discount", () => {
    const result = parseEaListing(body(listUs), US, at20(US));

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
    expect(find(result.offers, "jade-empire/jade-empire")).toMatchObject({
      initialMinor: 1499,
      finalMinor: 374,
      discountPercent: 75,
    });
  });

  it("marks games EA lists without an EA app price unavailable", () => {
    const result = parseEaListing(body(listUs), US, at20(US));
    expect(result.offers.find((offer) => offer.productId === "big-money/big-money")?.status).toBe(
      "unavailable",
    );
    expect(result.offers.filter((offer) => offer.status === "unavailable")).toHaveLength(5);
  });

  it("reads decimal-comma, zero-decimal and suffix-symbol display prices", () => {
    expect(
      find(parseEaListing(body(listDe), DE, at20(DE)).offers, "simcity/simcity-4"),
    ).toMatchObject({ initialMinor: 1999, finalMinor: 499 });
    expect(
      find(parseEaListing(body(listJp), JP, at20(JP)).offers, "simcity/simcity-4"),
    ).toMatchObject({ initialMinor: 2000, finalMinor: 500 });
    expect(
      find(parseEaListing(body(listPl), PL, at20(PL)).offers, "simcity/simcity-4"),
    ).toMatchObject({ initialMinor: 6990, finalMinor: 1747 });
  });

  it("fails the page when drop-api answers in another country's currency", () => {
    expect(() => parseEaListing(body(listDe), US, at20(US))).toThrow(
      "ea:currency_mismatch:us/USD/EUR",
    );
  });

  it("fails an implausible total or a broken envelope as broken, not as a block", () => {
    expect(() => parseEaListing(body({ ...listUs, totalItems: 5000 }), US, at20(US))).toThrow(
      "broken_ea:list_total_5000",
    );
    expect(() => parseEaListing(body({ items: "none" }), US, at20(US))).toThrow(
      "broken_ea:list_shape",
    );
    expect(() =>
      parseEaListing(body({ items: [], totalItems: -1 }), US, eaListingPage(US, 0)),
    ).toThrow("broken_ea:list_shape");
  });

  it("rejects prices it cannot trust instead of guessing", () => {
    const price = (
      displayTotal: string,
      displayTotalWithDiscount: string,
      discountPercentage: number,
    ) => ({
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
      { slug: "g", franchiseSlug: "f", price: price("$19.99", "$0.00", 0) },
      {
        slug: "h",
        franchiseSlug: "f",
        price: price("$90071992547409.93", "$90071992547409.93", 0),
      },
      { slug: "i", franchiseSlug: "f" },
      { slug: "j", franchiseSlug: "f", price: "free" },
      { slug: "k", franchiseSlug: "f", price: price("$19.99", "$0.00", 99) },
      { slug: "l", franchiseSlug: "f", price: price("$19.99", "$0.00", 101) },
      { slug: "m", franchiseSlug: "f", price: price("$0.00", "$0.00", 95) },
    ];
    const result = parseEaListing(
      body({ items, totalItems: items.length }),
      US,
      eaListingPage(US, 0),
    );

    expect(result.offers).toEqual([]);
    expect(result.rejected.map((r) => [r.productId, r.reason.split(":")[0]])).toEqual([
      ["f/a", "base_below_final"],
      ["f/b", "discount_mismatch"],
      ["f/c", "bad_price"],
      ["f/d", "bad_price"],
      ["?", "missing_slug"],
      ["f/g", "discount_mismatch"],
      ["f/h", "bad_price"],
      ["f/i", "bad_price_field"],
      ["f/j", "bad_price_field"],
      ["f/k", "discount_mismatch"],
      ["f/l", "discount_mismatch"],
      ["f/m", "discount_mismatch"],
    ]);
  });

  it("keeps a validated 100% promotion as a priced zero, and a free game as no_price", () => {
    const items = [
      {
        slug: "promo",
        franchiseSlug: "f",
        price: {
          displayTotal: "$9.99",
          displayTotalWithDiscount: "$0.00",
          discountPercentage: 100,
          currency: "USD",
        },
      },
      {
        slug: "f2p",
        franchiseSlug: "f",
        isFreeToPlay: true,
        price: {
          displayTotal: "$0.00",
          displayTotalWithDiscount: "$0.00",
          discountPercentage: 0,
          currency: "USD",
        },
      },
    ];
    const result = parseEaListing(body({ items, totalItems: 2 }), US, eaListingPage(US, 0));
    expect(find(result.offers, "f/promo")).toMatchObject({
      status: "priced",
      initialMinor: 999,
      finalMinor: 0,
      discountPercent: 100,
    });
    expect(result.offers.find((offer) => offer.productId === "f/f2p")?.status).toBe("no_price");
  });

  it("treats an HTML body as a block", () => {
    const error = (() => {
      try {
        parseEaListing("<html><title>Access Denied</title></html>", US, at20(US));
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(FetchFailure);
    expect(error).toMatchObject({ signal: "ea:unparseable", blocked: true });
  });
});

const bf1 = (region: { code: string; currency: string }) =>
  eaDetailRequest("battlefield/battlefield-1", region);

describe("parseEaGameDetail", () => {
  it("prices every EA app edition and add-on", () => {
    const result = parseEaGameDetail(body(bf1Us), US, bf1(US));

    expect(result.rejected).toEqual([]);
    expect(find(result.offers, "battlefield/battlefield-1:standard")).toMatchObject({
      initialMinor: 1999,
      finalMinor: 99,
      discountPercent: 95,
      meta: {
        kind: "edition",
        slug: "battlefield-1",
        edition: "Standard Edition",
        title: "Battlefield 1 - Standard Edition",
      },
    });
    expect(find(result.offers, "battlefield/battlefield-1:revolution-edition")).toMatchObject({
      initialMinor: 3999,
      finalMinor: 199,
    });
    expect(
      find(result.offers, "battlefield/battlefield-1/battlefield-1-shortcut-kit-assault-bundle"),
    ).toMatchObject({
      finalMinor: 999,
      meta: { kind: "bundle" },
    });
    expect(find(result.offers, "battlefield/battlefield-1/battlefield-1-battlepack")).toMatchObject(
      { finalMinor: 199, meta: { kind: "dlc" } },
    );
    expect(result.offers).toHaveLength(7);
  });

  it("reads the same game in EUR and JPY", () => {
    expect(
      find(
        parseEaGameDetail(body(bf1De), DE, bf1(DE)).offers,
        "battlefield/battlefield-1:standard",
      ),
    ).toMatchObject({ initialMinor: 1999, finalMinor: 99 });
    expect(
      find(
        parseEaGameDetail(body(bf1Jp), JP, bf1(JP)).offers,
        "battlefield/battlefield-1:standard",
      ),
    ).toMatchObject({ initialMinor: 2000, finalMinor: 100 });
  });

  it("marks a free-to-play game no_price", () => {
    const result = parseEaGameDetail(
      body(apexUs),
      US,
      eaDetailRequest("apex-legends/apex-legends", US),
    );
    expect(result.offers).toEqual([
      {
        productId: "apex-legends/apex-legends:standard",
        status: "no_price",
        meta: expect.objectContaining({ kind: "edition" }),
      },
    ]);
  });

  it("fails a cut-off detail as broken instead of clearing its editions", () => {
    expect(() => parseEaGameDetail(body({ slug: "battlefield-1" }), US, bf1(US))).toThrow(
      "broken_ea:detail_shape",
    );
    expect(() =>
      parseEaGameDetail(
        body({ slug: "battlefield-1", platformDetails: [{ slug: "EA-APP" }] }),
        US,
        bf1(US),
      ),
    ).toThrow("broken_ea:detail_shape");
    expect(() =>
      parseEaGameDetail(
        body({ slug: "battlefield-1", platformDetails: [], addonsInfo: {} }),
        US,
        bf1(US),
      ),
    ).toThrow("broken_ea:detail_shape");
    expect(
      parseEaGameDetail(
        body({
          slug: "battlefield-1",
          platformDetails: [{ slug: "EA-APP", editions: [] }],
          addonsInfo: { items: [] },
        }),
        US,
        bf1(US),
      ),
    ).toEqual({ offers: [], rejected: [] });
    const nulled = structuredClone(bf1Us) as {
      platformDetails: { editions: unknown[] }[];
      addonsInfo: { items: unknown[] };
    };
    nulled.platformDetails[0].editions[1] = null;
    expect(() => parseEaGameDetail(body(nulled), US, bf1(US))).toThrow("broken_ea:detail_shape");
    const nulledAddon = structuredClone(bf1Us) as { addonsInfo: { items: unknown[] } };
    nulledAddon.addonsInfo.items[0] = null;
    expect(() => parseEaGameDetail(body(nulledAddon), US, bf1(US))).toThrow(
      "broken_ea:detail_shape",
    );
    expect(
      parseEaGameDetail(body({ slug: "battlefield-1", platformDetails: [] }), US, bf1(US)),
    ).toEqual({ offers: [], rejected: [] });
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
    expect(play.availability[0]).toEqual({
      productId: "populous/populous-the-beginning",
      plans: ["EA_PLAY"],
    });
    expect(pro.total).toBe(109);
    expect(pro.availability.map((a) => a.productId)).toContain("wing-commander/wing-commander");
    expect(pro.availability.map((a) => a.productId)).toContain(
      "wing-commander/wing-commander-35th-anniversary-edition",
    );
  });
});

describe("createEaAdapter", () => {
  it("is a direct store_api listing adapter", () => {
    const adapter = createEaAdapter();
    expect(adapter).toMatchObject({
      store: "ea",
      route: "store_api",
      fetchStep: "direct",
      apiSellable: true,
      mode: "listing",
    });
    const entry = adapter.detailRequest!("battlefield/battlefield-1", US);
    const offers = adapter.parseDetail!(body(bf1Us), US, entry).offers;
    expect(offers).toHaveLength(7);
    expect(offers.every((offer) => adapter.productIdPattern.test(offer.productId))).toBe(true);
    expect(adapter.productIdPattern.test("../etc")).toBe(false);
    expect(adapter.productUrl("battlefield/battlefield-1:standard", "us")).toBe(
      "https://www.ea.com/games/battlefield/battlefield-1",
    );
    expect(adapter.productUrl("battlefield/battlefield-1/battlefield-1-battlepack", "de")).toBe(
      "https://www.ea.com/games/battlefield/battlefield-1/buy/addon/battlefield-1-battlepack",
    );
  });
});

describe("eaCanary", () => {
  const priceOf = (
    displayTotal: string,
    displayTotalWithDiscount: string,
    discountPercentage: number,
  ) => ({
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
    expect(urls[1]).toBe(
      "https://drop-api.ea.com/game/battlefield-1?locale=en&override-country-code=US",
    );
  });

  it("reports a listing price no edition has, and a collapsed listing", async () => {
    const { read } = reader(
      listing(priceOf("$19.99", "$4.99", 75)).replace('"totalItems":204', '"totalItems":12'),
    );
    const result = await eaCanary(read);

    expect(result.failures).toEqual([
      "listing total 12",
      "battlefield/battlefield-1: listing 1999/499 is not the cheapest edition (1999/99, 3999/199)",
    ]);
  });

  it("fails a listing that matches a pricier edition rather than the cheapest", async () => {
    const { read } = reader(listing(priceOf("$39.99", "$1.99", 95)));
    expect((await eaCanary(read)).failures).toEqual([
      "battlefield/battlefield-1: listing 3999/199 is not the cheapest edition (1999/99, 3999/199)",
    ]);
  });

  it("fails an empty first page that claims a full catalogue, as the sweep would", async () => {
    let calls = 0;
    const read = async (entry: { url: string }) => {
      calls += 1;
      if (!entry.url.includes("/game/list")) return body(bf1Us);
      return calls === 1
        ? body({ totalItems: 204, items: [] })
        : listing(priceOf("$19.99", "$0.99", 95));
    };
    expect((await eaCanary(read)).failures).toEqual(["ea:list:us:0: empty page in range"]);
  });

  it("fails after three listing pages without a priced game", async () => {
    const { read } = reader(
      body({
        totalItems: 204,
        items: [{ slug: "big-money", franchiseSlug: "big-money", price: {} }],
      }),
    );
    const result = await eaCanary(read);
    expect(result).toEqual({
      failures: ["no priced game in the first 3 listing pages"],
      storeCalls: 3,
      productsChecked: 0,
    });
  });

  it("is registered behind the canary gate with a 6 h sweep and a daily detail recheck", () => {
    expect(adapterFor("ea")).toBe(eaAdapter);
    expect(eaAdapter).toMatchObject({
      mode: "listing",
      sweepEveryMs: 6 * 3_600_000,
      hotSweepEveryMs: 24 * 3_600_000,
    });
    expect(typeof eaAdapter.canary).toBe("function");
  });
});

describe("EA recheck", () => {
  it("adds every sold game's detail to the recheck page, and parses those details as details", () => {
    const page = parseEaRecheck(body(listUs), US, eaListingPage(US, 20, "recheck"));
    const details = (page.next ?? []).filter((entry) => entry.key.startsWith("ea:game:"));
    const sold = page.offers.filter((offer) => offer.status !== "unavailable");

    expect(details.map((entry) => entry.key)).toEqual(
      sold.map((offer) => `ea:game:us:${offer.productId}`),
    );
    expect(details.length).toBeGreaterThan(10);

    const entry = eaDetailRequest("battlefield/battlefield-1", US);
    expect(parseEaRecheck(body(bf1Us), US, entry)).toEqual(
      parseEaGameDetail(body(bf1Us), US, entry),
    );
    expect(parseEaPage(body(bf1Us), US, entry).offers).toHaveLength(7);
  });
});
