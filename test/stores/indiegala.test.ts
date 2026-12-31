import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { ListingParse, PlanEntry, PricedOffer } from "../../src/prices/types";
import { indieGalaAdapter, indieGalaCanary } from "../../src/stores/indiegala/adapter";
import {
  classifyIndieGala,
  indieGalaHeader,
  indieGalaLink,
  INDIEGALA_MAX_PAGES,
  indieGalaTime,
  parseIndieGalaPage,
} from "../../src/stores/indiegala/parse";
import {
  INDIEGALA_REGIONS,
  indieGalaFeedEntry,
  indieGalaProductUrl,
  indieGalaRegion,
} from "../../src/stores/indiegala/plan";
import page from "../fixtures/indiegala/page1.xml?raw";

const region = (code: string) => INDIEGALA_REGIONS.find((candidate) => candidate.code === code)!;
const NOW = Date.parse("2026-12-03T15:00:00Z");
const BEES_END = Date.parse("2026-12-17T23:59:00Z");

function parse(code: string, now = NOW, body = page, pageNo = 1): ListingParse {
  return parseIndieGalaPage(body, region(code), indieGalaFeedEntry(region(code), pageNo), now);
}

function priced(result: ListingParse, productId: string): PricedOffer {
  const offer = result.offers.find((candidate) => candidate.productId === productId);
  expect(offer?.status).toBe("priced");
  return offer as PricedOffer;
}

function syntheticPage(
  count: number,
  pages: number,
  priceText = "9.99",
  page = 1,
  games = 500 * (pages - 1) + 411,
): string {
  const items = Array.from(
    { length: count },
    (_, index) =>
      `<item><title>Game ${index}</title><link>https://www.indiegala.com/store/game/game-${index}/${index + 1}</link><priceUSD>${priceText}</priceUSD><discountPriceUSD>${priceText}</discountPriceUSD><state>available</state><notAvailableRegions>None</notAvailableRegions><regionAvailable>US</regionAvailable><regionStockAvailable>us</regionStockAvailable><isDLC>None</isDLC></item>`,
  );
  return `<?xml version="1.0"?><rss><channel><currentPage>${page}</currentPage><totalPages>${pages}</totalPages><totalGames>${games}</totalGames><browse>${items.join("")}</browse></channel></rss>`;
}

describe("indiegala feed", () => {
  it("prices a running sale per currency with its end", () => {
    const us = parse("us");
    expect(us.rejected).toEqual([]);
    expect(priced(us, "1001640")).toEqual({
      productId: "1001640",
      status: "priced",
      currency: "USD",
      initialMinor: 999,
      finalMinor: 149,
      discountPercent: 85,
      saleEndsAt: BEES_END,
      meta: { kind: "game", slug: "where-the-bees-make-honey", title: "Where the Bees Make Honey" },
    });
    expect(priced(parse("gb"), "1001640")).toMatchObject({
      currency: "GBP",
      initialMinor: 719,
      finalMinor: 107,
    });
  });

  it("rejects a discount whose window does not parse", () => {
    const broken = page.replace(
      "<discountStart>2026-11-05T02:00:00Z</discountStart>",
      "<discountStart>soon</discountStart>",
    );
    expect(parse("us", NOW, broken).rejected).toContainEqual({
      productId: "1001640",
      reason: "bad_discount_window",
    });
  });

  it("keeps regional variant ids and underscore slugs", () => {
    const us = parse("us");
    expect(priced(us, "1018010_US")).toMatchObject({ initialMinor: 1999, finalMinor: 799 });
    expect(priced(us, "10026").meta?.slug).toBe("re-legion-deluxe_edition");
    expect(indieGalaAdapter.productIdPattern.test("1018010_US")).toBe(true);
  });

  it("drops a sale outside its window", () => {
    expect(priced(parse("us", BEES_END), "1001640")).toMatchObject({
      finalMinor: 999,
      discountPercent: 0,
      saleEndsAt: null,
    });
    expect(priced(parse("us", Date.parse("2026-11-01T00:00:00Z")), "1001640")).toMatchObject({
      finalMinor: 999,
    });
  });

  it("keeps the regular price before and after a sale to zero, and refuses the zero during it", () => {
    const start = page.lastIndexOf("<item>", page.indexOf("/1001640<"));
    const end = page.indexOf("</item>", start);
    const item = page
      .slice(start, end)
      .replace(/(<discountPriceUSD>)[^<]*/, "$10.00")
      .replace(/(<discountPercentUSD>)[^<]*/, "$185.0");
    expect(item).toContain("<discountPriceUSD>0.00<");
    const zero = page.slice(0, start) + item + page.slice(end);
    const beesStart = Date.parse("2026-11-05T02:00:00Z");
    for (const now of [beesStart - 1, BEES_END, BEES_END + 1]) {
      expect(priced(parse("us", now, zero), "1001640")).toMatchObject({
        initialMinor: 999,
        finalMinor: 999,
        discountPercent: 0,
        saleEndsAt: null,
      });
    }
    for (const now of [beesStart, BEES_END - 1]) {
      const { offers, rejected } = parse("us", now, zero);
      expect(offers.map((offer) => offer.productId)).not.toContain("1001640");
      expect(rejected).toEqual([{ productId: "1001640", reason: "unconfirmed_free_price" }]);
    }
  });

  it("reads a far-future end as a sale with no end", () => {
    expect(priced(parse("us"), "00001_ig")).toMatchObject({
      initialMinor: 5999,
      finalMinor: 499,
      saleEndsAt: null,
    });
  });

  it("decodes titles and marks add-ons as DLC", () => {
    const us = parse("us");
    expect(priced(us, "1000000000030").meta?.title).toBe("Blood & Chocolat");
    expect(us.offers.find((offer) => offer.productId === "00001_pass_epic")?.meta?.kind).toBe(
      "dlc",
    );
  });

  it("marks products this region may not buy or that are out of stock here as unavailable", () => {
    const status = (result: ListingParse, id: string) =>
      result.offers.find((offer) => offer.productId === id)?.status;
    expect(status(parse("us"), "00012_epic")).toBe("unavailable");
    expect(status(parse("us"), "1062830")).toBe("unavailable");
    // Country lists mix in lower-case codes.
    const lower = page.replace(
      "<notAvailableRegions>None</notAvailableRegions>",
      "<notAvailableRegions>us</notAvailableRegions>",
    );
    expect(status(parse("us", NOW, lower), "00001_ig")).toBe("unavailable");
    const missing = page.replace(/<regionStockAvailable>[^<]*<\/regionStockAvailable>/, "");
    expect(parse("us", NOW, missing).rejected).toEqual([
      { productId: "00001_ig", reason: "missing_regions" },
    ]);
    const sold = page.replace("<state>available</state>", "<state>coming_soon</state>");
    expect(
      parse("us", NOW, sold).offers.find((offer) => offer.productId === "00001_ig")?.status,
    ).toBe("unavailable");
  });

  it("rejects bad links, bad prices and a sale price above the regular price", () => {
    const broken = page
      .replace("/red-faction-triple-pack/00001_ig<", "/red-faction-triple-pack/00001.ig<")
      .replace("<priceUSD>9.99</priceUSD>", "<priceUSD>9,99</priceUSD>")
      .replace(
        "<discountPriceUSD>6.49</discountPriceUSD>",
        "<discountPriceUSD>7.49</discountPriceUSD>",
      );
    expect(parse("us", NOW, broken).rejected).toEqual([
      { productId: "red-faction-triple-pack", reason: "bad_link" },
      { productId: "1001640", reason: "bad_price" },
      { productId: "1000000000030", reason: "inconsistent_discount" },
    ]);
  });

  it("plans the rest of the sweep from page 1 only", () => {
    function expectPages(next: ListingParse["next"], code: string, last: number) {
      expect(next).toHaveLength(last - 1);
      for (let page = 2; page <= last; page += 1) {
        expect(next).toContainEqual({
          key: `indiegala:${code}:page:${page}`,
          url: `https://www.indiegala.com/store_games_rss?page=${page}`,
        });
      }
    }

    expectPages(parse("gb", NOW, syntheticPage(500, 4)).next, "gb", 4);
    const de = region("de");
    const first = parseIndieGalaPage(syntheticPage(500, 19), de, indieGalaFeedEntry(de, 1), NOW);
    expectPages(first.next, "de", 19);
    expect(first.next?.[0]).toEqual(indieGalaFeedEntry(de, 2));
    expect(
      parseIndieGalaPage(syntheticPage(500, 19, "9.99", 2), de, indieGalaFeedEntry(de, 2), NOW)
        .next,
    ).toEqual([]);
    expectPages(
      parseIndieGalaPage(syntheticPage(500, 99), de, indieGalaFeedEntry(de, 1), NOW).next,
      "de",
      INDIEGALA_MAX_PAGES,
    );
    expect(parse("us").next).toEqual([]);
  });

  it("rejects a whole page without header, for another page, cut or of the wrong size", () => {
    const reason = (body: string, pageNo = 1) => parse("us", NOW, body, pageNo).rejected;
    const whole = (why: string, pageNo = 1) => [
      { productId: `indiegala:us:page:${pageNo}`, reason: why },
    ];
    expect(reason(page.replace(/<totalPages>[0-9]+<\/totalPages>/, ""))).toEqual(
      whole("no_header"),
    );
    const moved = page
      .replace("<currentPage>1</currentPage>", "")
      .replace("<title>EMBR</title>", "<title>EMBR</title><currentPage>1</currentPage>");
    expect(reason(moved)).toEqual(whole("no_header"));
    expect(reason(page.replace("<totalGames>8<", "<totalGames>9411<"))).toEqual(whole("no_header"));
    expect(reason(page, 2)).toEqual(whole("wrong_page", 2));
    expect(reason(page.slice(0, page.lastIndexOf("</rss>")))).toEqual(whole("incomplete_page"));
    const unclosed = page.replace(/<\/item>\s*<\/browse>/, "</browse>");
    expect(reason(unclosed)).toEqual(whole("incomplete_page"));
    expect(reason(page.replace(/<item>[\s\S]*?<\/item>/, ""))).toEqual(whole("items_7_of_8"));
    const middle = syntheticPage(1, 19, "9.99", 3);
    expect(
      parseIndieGalaPage(middle, region("us"), indieGalaFeedEntry(region("us"), 3), NOW).rejected,
    ).toEqual(whole("items_1_of_500", 3));
    expect(parse("us", NOW, page.replace("<totalPages>1<", "<totalPages>0<")).offers).toEqual([]);
  });

  it("accepts only real UTC times in the feed's form", () => {
    expect(indieGalaTime("2026-12-17T23:59:00Z")).toBe(BEES_END);
    expect(indieGalaTime("2026-02-30T00:00:00Z")).toBeNull();
    expect(indieGalaTime("2026-12-17")).toBeNull();
    expect(indieGalaTime(undefined)).toBeNull();
    expect(
      indieGalaHeader(
        "<currentPage>1</currentPage><totalPages>0</totalPages><totalGames>5</totalGames>",
      ),
    ).toBeNull();
    const rolled = page.replace(
      "<discountStart>2026-11-05T02:00:00Z</discountStart>",
      "<discountStart>2026-02-30T00:00:00Z</discountStart>",
    );
    expect(parse("us", NOW, rolled).rejected).toContainEqual({
      productId: "1001640",
      reason: "bad_discount_window",
    });
  });

  it("reads ids and slugs from store links only", () => {
    expect(indieGalaLink("https://www.indiegala.com/store/game/hades/1145360")).toEqual({
      productId: "1145360",
      slug: "hades",
    });
    expect(indieGalaLink("https://www.indiegala.com/bundle/x")).toBeNull();
    expect(indieGalaLink(undefined)).toBeNull();
  });
});

describe("indiegala plan and adapter", () => {
  it("is registered, plans page 1 and links product pages", () => {
    expect(adapterFor("indiegala")).toBe(indieGalaAdapter);
    expect(indieGalaAdapter.listingPlan(region("us"))).toEqual([
      { key: "indiegala:us:page:1", url: "https://www.indiegala.com/store_games_rss?page=1" },
    ]);
    expect(indieGalaProductUrl("1145360", "us", "hades")).toBe(
      "https://www.indiegala.com/store/game/hades/1145360",
    );
    expect(indieGalaProductUrl("1145360", "us")).toBe(
      "https://www.indiegala.com/store/product/1145360",
    );
    expect(() => indieGalaRegion({ code: "jp", currency: "JPY" })).toThrow("no region jp");
    expect(
      indieGalaAdapter.parseListing(page, region("us"), indieGalaFeedEntry(region("us"), 1), NOW)
        .offers,
    ).toHaveLength(8);
  });

  it("classifies feed pages, challenge pages and a moved feed", () => {
    expect(classifyIndieGala({ status: 200, body: page })).toBe("ok");
    expect(classifyIndieGala({ status: 200, body: "<!DOCTYPE html>" })).toBe("blocked");
    expect(classifyIndieGala({ status: 503, body: "" })).toBe("blocked");
    expect(classifyIndieGala({ status: 404, body: "" })).toBe("broken");
  });

  it("hints the catalog with full products' titles only", () => {
    const hint = indieGalaAdapter.catalogHint!;
    expect(hint("1", { kind: "game", title: "Hades" }, null)).toEqual({
      productId: "1",
      title: "Hades",
    });
    expect(hint("1", { kind: "dlc", title: "Hades OST" }, null)).toEqual({ productId: "1" });
    expect(hint("1", { kind: "game" }, null)).toBeNull();
    expect(hint("1", undefined, null)).toBeNull();
  });
});

describe("indiegala canary", () => {
  const reader = (bodies: Record<string, string>) => async (entry: PlanEntry) =>
    bodies[entry.url] ?? "";

  it("passes when page 1 and the last page parse", async () => {
    const result = await indieGalaCanary(
      reader({
        [indieGalaFeedEntry(region("us"), 1).url]: syntheticPage(500, 19),
        [indieGalaFeedEntry(region("us"), 19).url]: syntheticPage(411, 19, "9.99", 19),
      }),
      NOW,
    );
    expect(result).toEqual({ failures: [], storeCalls: 2, productsChecked: 911 });
  });

  it("fails on a short feed without reading further", async () => {
    const result = await indieGalaCanary(
      reader({ [indieGalaFeedEntry(region("us"), 1).url]: syntheticPage(500, 2, "x") }),
      NOW,
    );
    expect(result).toEqual({
      failures: [
        "page 1: 500 of 500 rejected",
        "page 1: only 0 priced products",
        "only 2 feed pages",
      ],
      storeCalls: 1,
      productsChecked: 500,
    });
  });

  it("fails when the last page does not parse or answers as another page", async () => {
    const broken = await indieGalaCanary(
      reader({
        [indieGalaFeedEntry(region("us"), 1).url]: syntheticPage(500, 12),
        [indieGalaFeedEntry(region("us"), 12).url]: syntheticPage(411, 12, "x", 12),
      }),
      NOW,
    );
    expect(broken.failures).toEqual(["page 12: 0 of 411 parsed"]);
    const echoed = await indieGalaCanary(async () => syntheticPage(500, 19), NOW);
    expect(echoed.failures).toEqual(["page 19: 0 of 1 parsed"]);
  });

  it("fails when the last page belongs to a longer feed", async () => {
    const result = await indieGalaCanary(
      reader({
        [indieGalaFeedEntry(region("us"), 1).url]: syntheticPage(500, 19),
        [indieGalaFeedEntry(region("us"), 19).url]: syntheticPage(500, 20, "9.99", 19),
      }),
      NOW,
    );
    expect(result.failures).toEqual([
      "page 19 reports 20 pages and 9911 games, page 1 19 and 9411",
    ]);
  });

  it("fails when the feed has more pages than a sweep reads", async () => {
    const pages = INDIEGALA_MAX_PAGES + 1;
    const result = await indieGalaCanary(
      reader({
        [indieGalaFeedEntry(region("us"), 1).url]: syntheticPage(500, pages),
        [indieGalaFeedEntry(region("us"), pages).url]: syntheticPage(411, pages, "9.99", pages),
      }),
      NOW,
    );
    expect(result.failures).toEqual([`${pages} feed pages, sweeps read ${INDIEGALA_MAX_PAGES}`]);
  });
});
