import { describe, expect, it } from "vitest";
import { isValidPricedOffer } from "../../src/prices/money";
import { FetchFailure, type Offer, type PlanEntry, type PricedOffer } from "../../src/prices/types";
import { GMG_CANARY_ENTRY, gmgAdapter, gmgCanary } from "../../src/stores/gmg/adapter";
import {
  gmgProductPageData,
  parseGmgProductPage,
  parseGmgSearchConfig,
  parseGmgSlice,
} from "../../src/stores/gmg/parse";
import {
  GMG_ALGOLIA,
  GMG_REGIONS,
  gmgDetailEntry,
  gmgListingPlan,
  gmgSliceEntry,
  gmgSliceOfKey,
} from "../../src/stores/gmg/plan";
import overCap from "../fixtures/gmg/algolia-us-over-cap.json";
import us from "../fixtures/gmg/algolia-us-58000-60000.json";
import castlevaniaPage from "../fixtures/gmg/pdp-castlevania-belmonts-curse-pc.html?raw";
import dawnwalkerPage from "../fixtures/gmg/pdp-the-blood-of-dawnwalker-pc.html?raw";

const region = (code: string) => GMG_REGIONS.find((candidate) => candidate.code === code)!;

function slice(body: unknown, code: string, from = 58_000, until = 60_000) {
  return parseGmgSlice(
    JSON.stringify(body),
    region(code),
    gmgSliceEntry(region(code), from, until),
  );
}

function offer(result: { offers: Offer[] }, productId: string): Offer | undefined {
  return result.offers.find((candidate) => candidate.productId === productId);
}

describe("gmg plan", () => {
  it("covers every GameVariantId in 2,000-id slices plus an open tail", () => {
    const plan = gmgListingPlan(region("us"));
    expect(plan).toHaveLength(33);
    expect(plan[0].key).toBe("gmg:us:ids:0-2000");
    expect(plan[32].key).toBe("gmg:us:ids:64000-100000000");
    expect(gmgSliceOfKey(plan[32].key)).toEqual({ from: 64_000, until: 100_000_000 });
    expect(gmgSliceOfKey("gmg:us:ids:5-5")).toBeNull();
    const url = new URL(plan[29].url);
    expect(url.host).toBe("sczizsp09z-dsn.algolia.net");
    expect(url.pathname).toBe("/1/indexes/prod_ProductSearch_US");
    expect(url.searchParams.get("numericFilters")).toBe("GameVariantId>=58000,GameVariantId<60000");
    expect(url.searchParams.get("x-algolia-api-key")).toBe(GMG_ALGOLIA.searchKey);
    expect(url.searchParams.get("attributesToRetrieve")).toContain("Regions.US.Drp");
    // The key answers only requests that carry the store's Referer.
    expect(plan[0].init?.headers?.Referer).toBe("https://www.greenmangaming.com/");
    expect(GMG_REGIONS.map((entry) => entry.code)).toEqual(["us"]);
    expect(gmgAdapter.mode === "listing" && gmgAdapter.listingIsSignalOnly).toBe(true);
  });

  it("links and reads product pages by the store's own slug", () => {
    expect(gmgAdapter.productUrl("castlevania-belmonts-curse-pc", "us")).toBe(
      "https://www.greenmangaming.com/games/castlevania-belmonts-curse-pc/",
    );
    expect(gmgDetailEntry("dune-awakening-pc", region("us"))).toEqual({
      key: "gmg:us:product:dune-awakening-pc",
      url: "https://www.greenmangaming.com/games/dune-awakening-pc/",
    });
    expect(gmgAdapter.productIdPattern.test("mind-zero-fd09a0b6-en.aspx")).toBe(true);
    expect(gmgAdapter.productIdPattern.test("../etc")).toBe(false);
  });
});

describe("gmg index slices", () => {
  it("reads public price, was-price and status of every hit", () => {
    const result = slice(us, "us");
    expect(result.rejected).toEqual([]);
    expect(result.total).toBe(24);
    expect(result.offers).toHaveLength(24);
    expect(offer(result, "castlevania-belmonts-curse-pc")).toEqual({
      productId: "castlevania-belmonts-curse-pc",
      status: "priced",
      currency: "USD",
      initialMinor: 2999,
      finalMinor: 2249,
      discountPercent: 25,
      saleEndsAt: undefined,
      meta: { kind: "game", title: "Castlevania: Belmont’s Curse", steamAppId: "4231820" },
    });
    expect(offer(result, "final-fantasy-resonance-pc")).toMatchObject({
      initialMinor: 4999,
      finalMinor: 4999,
      discountPercent: 0,
      saleEndsAt: null,
    });
    expect(offer(result, "warhammer-40000-dawn-of-war-iv-pc")).toMatchObject({ status: "priced" });
    expect(offer(result, "cronos-lazarus-pc")).toMatchObject({ status: "no_price" });
    expect(offer(result, "dune-awakening-pc")).toMatchObject({ status: "unavailable" });
    expect(offer(result, "silly-polly-beast-pc")).toMatchObject({ status: "unavailable" });
  });

  it("keeps only numeric Steam app ids as catalog hints", () => {
    const result = slice(us, "us");
    const bundle = result.offers.find((candidate) =>
      candidate.productId.startsWith("total-war-warhammer-iii-lords-"),
    );
    expect(bundle?.meta?.steamAppId).toBeUndefined();
    expect(offer(result, "dragons-dogma-2-dark-arisen-expansion-pc")?.meta).toMatchObject({
      kind: "dlc",
      steamAppId: "2593290",
    });
  });

  it("keeps a paid price at 99.5% off or more, in the index and on the product page", () => {
    const deep = structuredClone(us);
    Object.assign(deep.hits[1].Regions!.US, { Rrp: 19.99, Drp: 0.09 });
    const listed = offer(slice(deep, "us"), "final-fantasy-resonance-pc") as PricedOffer;
    const html = dawnwalkerPage.replaceAll(
      '"Price": 61.59, "OldPrice": 69.99',
      '"Price": 0.09, "OldPrice": 19.99',
    );
    const [read] = parseGmgProductPage(
      html,
      region("us"),
      gmgDetailEntry("the-blood-of-dawnwalker-pc", region("us")),
    ).offers as PricedOffer[];
    for (const paid of [listed, read]) {
      expect(paid).toMatchObject({ initialMinor: 1999, finalMinor: 9, discountPercent: 99 });
      expect(isValidPricedOffer(paid)).toBe(true);
    }
  });

  it("never prices a free-to-play hit", () => {
    const f2p = structuredClone(us);
    (f2p.hits[0] as { IsFreeToPlay: boolean }).IsFreeToPlay = true;
    expect(offer(slice(f2p, "us"), "phantom-blade-zero-pc")).toMatchObject({ status: "no_price" });
  });

  it("refuses a hit priced in another currency or above its was-price", () => {
    const bad = structuredClone(us);
    bad.hits[0].Regions!.US.CurrencyCode = "EUR";
    bad.hits[1].Regions!.US.Drp = 99.99;
    const result = slice(bad, "us");
    expect(result.rejected).toEqual([
      { productId: "phantom-blade-zero-pc", reason: 'currency "EUR"' },
      { productId: "final-fantasy-resonance-pc", reason: "price 9999 above was-price 4999" },
    ]);
  });

  it("accepts only an exhaustive count that equals the hits returned", () => {
    const estimated = { ...us, exhaustiveNbHits: false, exhaustive: { nbHits: false, typo: true } };
    expect(slice(estimated, "us").next?.map((entry) => entry.key)).toEqual([
      "gmg:us:ids:58000-59000",
      "gmg:us:ids:59000-60000",
    ]);
    expect(slice(estimated, "us").offers).toEqual([]);
    expect(slice({ ...us, nbHits: 3 }, "us").rejected[0].reason).toBe(
      "inconsistent count 3 for 24 hits",
    );
    expect(
      slice({ ...us, exhaustiveNbHits: true, exhaustive: { nbHits: false } }, "us").next,
    ).toHaveLength(2);
    expect(
      slice({ ...us, exhaustiveNbHits: undefined, exhaustive: undefined }, "us").next,
    ).toHaveLength(2);
    expect(slice({ ...us, nbHits: -1 }, "us").offers).toEqual([]);
  });

  it("splits a slice over Algolia's 1,000-hit cap and writes nothing from it", () => {
    const result = slice(overCap, "us", 40_000, 50_000);
    expect(result.offers).toEqual([]);
    expect(result.next?.map((entry) => entry.key)).toEqual([
      "gmg:us:ids:40000-45000",
      "gmg:us:ids:45000-50000",
    ]);
    expect(slice(overCap, "us", 64_000, 100_000_000).next?.map((entry) => entry.key)).toEqual([
      "gmg:us:ids:64000-50032000",
      "gmg:us:ids:50032000-100000000",
    ]);
    expect(slice(overCap, "us", 7, 8).rejected[0].reason).toBe("3286 hits in one id");
  });
});

describe("gmg product pages", () => {
  it("reads the current price and the campaign end the index lacks", () => {
    const result = parseGmgProductPage(
      dawnwalkerPage,
      region("us"),
      gmgDetailEntry("the-blood-of-dawnwalker-pc", region("us")),
    );
    expect(result).toEqual({
      offers: [
        {
          productId: "the-blood-of-dawnwalker-pc",
          status: "priced",
          currency: "USD",
          initialMinor: 6999,
          finalMinor: 6159,
          discountPercent: 12,
          saleEndsAt: Date.parse("2026-12-31T23:59:00Z"),
          meta: { title: "The Blood of Dawnwalker", steamAppId: "3751260" },
        },
      ],
      rejected: [],
    });
  });

  it("agrees with the index when the index is current", () => {
    const [page] = parseGmgProductPage(
      castlevaniaPage,
      region("us"),
      gmgDetailEntry("castlevania-belmonts-curse-pc", region("us")),
    ).offers;
    const listed = offer(slice(us, "us"), "castlevania-belmonts-curse-pc") as PricedOffer;
    expect(page).toMatchObject({
      initialMinor: listed.initialMinor,
      finalMinor: listed.finalMinor,
    });
  });

  it("refuses a page priced in another currency or without this product", () => {
    const gbRegion = { code: "gb", currency: "GBP" };
    expect(
      parseGmgProductPage(
        castlevaniaPage,
        gbRegion,
        gmgDetailEntry("castlevania-belmonts-curse-pc", gbRegion),
      ).rejected[0].reason,
    ).toBe('page priced in "USD"');
    expect(
      parseGmgProductPage(
        castlevaniaPage,
        region("us"),
        gmgDetailEntry("dune-awakening-pc", region("us")),
      ).rejected[0].reason,
    ).toBe("product not on its own page");
    expect(
      parseGmgProductPage("<html></html>", region("us"), gmgDetailEntry("x", region("us")))
        .rejected[0].reason,
    ).toBe("no product data on the page");
  });

  it("rejects a malformed or inconsistent was-price instead of clearing the sale", () => {
    const entry = gmgDetailEntry("the-blood-of-dawnwalker-pc", region("us"));
    const asText = dawnwalkerPage.replaceAll('"OldPrice": 69.99', '"OldPrice": "69.99"');
    expect(parseGmgProductPage(asText, region("us"), entry).rejected[0].reason).toBe(
      'unreadable was-price "69.99"',
    );
    const below = dawnwalkerPage.replaceAll('"OldPrice": 69.99', '"OldPrice": 9.99');
    expect(parseGmgProductPage(below, region("us"), entry).rejected[0].reason).toBe(
      "price 6159 above was-price 999",
    );
  });

  it("reads the product data from a script assignment, not an earlier mention in page text", () => {
    const page = `<p>var games = {"oops": true}</p>${dawnwalkerPage.replace("var games = ", "var  games=")}`;
    expect(
      parseGmgProductPage(
        page,
        region("us"),
        gmgDetailEntry("the-blood-of-dawnwalker-pc", region("us")),
      ).offers[0],
    ).toMatchObject({ finalMinor: 6159 });
    expect(gmgProductPageData('<script>var games = {"Currency":"USD"};</script>')).toBeNull();
  });

  it("ignores commented-out and non-JavaScript copies of the product data", () => {
    const stale = 'var games = {"Currency":"EUR","platforms":[]};';
    const entry = gmgDetailEntry("the-blood-of-dawnwalker-pc", region("us"));
    for (const decoy of [
      `<script>/* ${stale} */</script>`,
      `<script>\n// ${stale}\n</script>`,
      `<script type="text/template">${stale}</script>`,
      `<script>var old = \`${stale}\`;</script>`,
      `<script>var old = ${JSON.stringify(stale)};</script>`,
    ]) {
      expect(
        parseGmgProductPage(decoy + dawnwalkerPage, region("us"), entry).offers[0],
      ).toMatchObject({ finalMinor: 6159 });
    }
  });

  it("recognizes script tag casing and end-tag whitespace without reading script-like elements", () => {
    const decoy =
      '<script-template>var games = {"Currency":"EUR","platforms":[]};</script-template>';
    const page =
      decoy + dawnwalkerPage.replace("<script>", "<SCRIPT>").replace("</script>", "</SCRIPT \n>");
    expect(
      parseGmgProductPage(
        page,
        region("us"),
        gmgDetailEntry("the-blood-of-dawnwalker-pc", region("us")),
      ).offers[0],
    ).toMatchObject({ productId: "the-blood-of-dawnwalker-pc", currency: "USD", finalMinor: 6159 });
  });

  it("finds the end of the product data even with braces and `};` inside strings", () => {
    expect(
      gmgProductPageData(
        '<script>var games = {"Currency":"USD","platforms":[],"a":"};var x","b":{"c":"}"}};\nvar y = 1;</script>',
      ),
    ).toEqual({ Currency: "USD", platforms: [], a: "};var x", b: { c: "}" } });
    expect(gmgProductPageData('<script>var games = {"a":1</script>')).toBeNull();
  });

  it("reads the store's search key from a page, for when GMG rotates it", () => {
    const html = `window.GMGSettings = { algoliaAppId: '${GMG_ALGOLIA.appId}',\n algoliaApiKey: '${GMG_ALGOLIA.searchKey}',\n algoliaIndexName: 'prod_ProductSearch_US' }`;
    expect(parseGmgSearchConfig(html)).toEqual({
      appId: GMG_ALGOLIA.appId,
      searchKey: GMG_ALGOLIA.searchKey,
    });
    expect(parseGmgSearchConfig("<html></html>")).toBeNull();
  });
});

describe("gmg canary", () => {
  const full = {
    ...us,
    hits: [...Array(20)]
      .flatMap(() => us.hits)
      .map((hit, index) =>
        index ===
        us.hits.findIndex((first) => first.Url === "/games/castlevania-belmonts-curse-pc/")
          ? hit
          : { ...hit, Url: `/games/zz-canary-${index}/` },
      ),
  };
  full.nbHits = full.hits.length;

  function reader(
    slice: unknown,
    pages: Record<string, string | Error> = {},
    calls: string[] = [],
  ) {
    return async (entry: PlanEntry) => {
      calls.push(entry.key);
      if (entry.key === GMG_CANARY_ENTRY.key)
        return typeof slice === "string" ? slice : JSON.stringify(slice);
      const page = pages[entry.key.replace(/^gmg:us:product:/, "")] ?? castlevaniaPage;
      if (page instanceof Error) throw page;
      return page;
    };
  }

  it("passes on a complete, clean slice with enough priced products and a product page that validates", async () => {
    const calls: string[] = [];
    expect(await gmgCanary(reader(full, {}, calls), 0)).toEqual({
      failures: [],
      storeCalls: 2,
      productsChecked: 481,
    });
    expect(calls).toEqual([GMG_CANARY_ENTRY.key, "gmg:us:product:castlevania-belmonts-curse-pc"]);
  });

  it("fails on a thin, estimated or rejected slice", async () => {
    const elsewhere = { ...full, hits: full.hits.map((hit) => ({ ...hit, GameVariantId: 1 })) };
    expect((await gmgCanary(reader(elsewhere), 0)).failures[0]).toMatch(
      /rejected: GameVariantId 1 outside the slice/,
    );
    expect((await gmgCanary(reader(us), 0)).failures).toContain(
      "only 12 priced products in the canary slice",
    );
    expect((await gmgCanary(reader({ ...full, exhaustiveNbHits: false }), 0)).failures).toContain(
      "canary slice is over the hit cap or its count is estimated",
    );
    const notJson = await gmgCanary(reader("not json"), 0);
    expect(notJson.failures[0]).toMatch(/rejected: not an index slice/);
    expect(notJson.failures).toContain("no product page validated (no priced product to read)");
  });

  it("needs a priced USD page, and samples other products in the next slot", async () => {
    const soldOut = castlevaniaPage.replace(/"IsOutOfStock": false/g, '"IsOutOfStock": true');
    expect(soldOut).not.toBe(castlevaniaPage);
    const unavailable = await gmgCanary(
      reader(full, { "castlevania-belmonts-curse-pc": soldOut }),
      0,
    );
    expect(unavailable.failures[0]).toMatch(/castlevania-belmonts-curse-pc: page says unavailable/);
    const calls: string[] = [];
    await gmgCanary(reader(full, {}, calls), 6 * 3_600_000);
    expect(calls[1]).not.toBe("gmg:us:product:castlevania-belmonts-curse-pc");
  });

  it("tries the next product when a page is gone, fails when none validates, and lets a block through", async () => {
    const gone = new FetchFailure(
      "canary_empty_gmg:us:product:castlevania-belmonts-curse-pc",
      false,
    );
    const calls: string[] = [];
    const result = await gmgCanary(
      reader(full, { "castlevania-belmonts-curse-pc": gone }, calls),
      0,
    );
    expect(calls).toHaveLength(4);
    expect(result.storeCalls).toBe(4);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(
      /^no product page validated \(castlevania-belmonts-curse-pc: page gone; zz-canary-\d+: product not on its own page; /,
    );
    await expect(
      gmgCanary(
        reader(full, {
          "castlevania-belmonts-curse-pc": new FetchFailure("classified_blocked_429", true),
        }),
        0,
      ),
    ).rejects.toThrow("classified_blocked_429");
  });
});
