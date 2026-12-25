import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry } from "../../src/prices/types";
import {
  classifyWingamestore,
  wingamestoreAdapter,
  wingamestoreCanary,
} from "../../src/stores/wingamestore/adapter";
import {
  parseWingamestoreListing,
  parseWingamestoreProduct,
  wingamestoreMeta,
} from "../../src/stores/wingamestore/parse";
import {
  WINGAMESTORE_REGIONS,
  wingamestoreDetailEntry,
  wingamestorePageEntry,
  wingamestorePageOf,
} from "../../src/stores/wingamestore/plan";
import all from "../fixtures/wingamestore/all_p1.html?raw";
import product16105 from "../fixtures/wingamestore/product_16105.html?raw";
import product18719 from "../fixtures/wingamestore/product_18719.html?raw";
import product19260 from "../fixtures/wingamestore/product_19260.html?raw";
import product6398 from "../fixtures/wingamestore/product_6398.html?raw";
import product8093 from "../fixtures/wingamestore/product_8093.html?raw";
import homePage from "../fixtures/wingamestore/home_page.html?raw";
import specials from "../fixtures/wingamestore/specials_p1.html?raw";

const us = WINGAMESTORE_REGIONS[0];
const detail = (id: string) => wingamestoreDetailEntry(id, us);

describe("wingamestore plan", () => {
  it("is registered, USD only, and starts each sweep at page 1 of its listing", () => {
    expect(adapterFor("wingamestore")).toBe(wingamestoreAdapter);
    expect(wingamestoreAdapter.listingPlan(us)).toEqual([
      {
        key: "wingamestore:us:full:p1",
        url: "https://www.wingamestore.com/listing/all/?newmaxitems=100&page=1",
      },
    ]);
    expect(wingamestoreAdapter.hotListingPlan!(us)).toEqual([
      {
        key: "wingamestore:us:hot:p1",
        url: "https://www.wingamestore.com/listing/Specials/?newmaxitems=100&page=1",
      },
    ]);
    expect(wingamestorePageOf("wingamestore:us:hot:p34")).toEqual({
      region: "us",
      sweep: "hot",
      page: 34,
    });
    expect(() => wingamestorePageOf("wingamestore:us:full:p0")).toThrow();
    expect(detail("8093")).toEqual({
      key: "wingamestore:us:product:8093",
      url: "https://www.wingamestore.com/product/8093/",
    });
    expect(wingamestoreAdapter.productUrl("8093", "us", "hackG-U-Last-Recode")).toBe(
      "https://www.wingamestore.com/product/8093/hackG-U-Last-Recode/",
    );
    expect(wingamestoreAdapter.productIdPattern.test("8093")).toBe(true);
    expect(wingamestoreAdapter.productIdPattern.test("08093")).toBe(false);
  });
});

describe("wingamestore listing", () => {
  it("reads change signals and catalog hints, and plans every page from the total", () => {
    const parsed = parseWingamestoreListing(all, us, wingamestorePageEntry(us, "full", 1));
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(10);
    expect(parsed.total).toBe(8626);
    expect(parsed.next).toEqual([wingamestorePageEntry(us, "full", 2)]);
    const byId = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
    expect(byId.get("6398")).toMatchObject({
      status: "priced",
      currency: "USD",
      finalMinor: 109,
      discountPercent: 86,
      meta: { title: "!nsane", slug: "nsane", kind: "game" },
    });
    expect(byId.get("8093")).toMatchObject({
      finalMinor: 499,
      discountPercent: 90,
      meta: { title: ".hack//G.U. Last Recode" },
    });
    const asPage = (page: number) => all.replaceAll('id="searchpage1-', `id="searchpage${page}-`);
    const page2 = parseWingamestoreListing(asPage(2), us, wingamestorePageEntry(us, "full", 2));
    expect(page2.next).toEqual([wingamestorePageEntry(us, "full", 3)]);
    expect(page2.total).toBeUndefined();
    expect(
      parseWingamestoreListing(asPage(87), us, wingamestorePageEntry(us, "full", 87)).next,
    ).toEqual([]);
    expect(() => parseWingamestoreListing(all, us, wingamestorePageEntry(us, "full", 2))).toThrow(
      "broken_wingamestore:wrong_page",
    );
    expect(parseWingamestoreListing(asPage(87), us, wingamestorePageEntry(us, "full", 88))).toEqual(
      { offers: [], rejected: [], next: [], confirmedEmpty: true },
    );
    const empty = all.replace(/<li id="searchpage[\s\S]*<\/ul>/, "</ul>");
    expect(parseWingamestoreListing(empty, us, wingamestorePageEntry(us, "full", 5))).toMatchObject(
      { offers: [], next: [] },
    );
  });

  it("reads the Specials as the HOT listing", () => {
    const parsed = parseWingamestoreListing(specials, us, wingamestorePageEntry(us, "hot", 1));
    expect(parsed.rejected).toEqual([]);
    expect(parsed.total).toBe(3393);
    expect(parsed.next).toEqual([wingamestorePageEntry(us, "hot", 2)]);
    expect(
      parsed.offers.every((offer) => offer.status === "priced" && offer.discountPercent > 0),
    ).toBe(true);
  });

  it("rejects a page priced in another currency and throws on a page that is not a listing", () => {
    const parsed = parseWingamestoreListing(
      all.replaceAll("<i>$</i>", "<i>&euro;</i>"),
      us,
      wingamestorePageEntry(us, "full", 1),
    );
    expect(parsed.offers).toEqual([]);
    expect(parsed.rejected[0].reason).toBe("currency_&euro;");
    expect(() =>
      parseWingamestoreListing(
        "<html>Just a moment...</html>",
        us,
        wingamestorePageEntry(us, "full", 1),
      ),
    ).toThrow(FetchFailure);
    expect(() =>
      parseWingamestoreListing(all, us, { key: "wingamestore:gb:full:p1", url: "" }),
    ).toThrow();
  });

  it("takes a zero price as a giveaway signal only when the whole discount label is -100%", () => {
    const read = (label: string) =>
      parseWingamestoreListing(
        all
          .replace("<em><i>$</i>1.09</em>", "<em><i>$</i>0.00</em>")
          .replace('<span class="percentoff">-86<i>%</i></span>', label),
        us,
        wingamestorePageEntry(us, "full", 1),
      );
    const label = (text: string) => `<span class="percentoff">${text}</span>`;
    expect(read(label("-100<i>%</i>")).offers[0]).toMatchObject({
      productId: "6398",
      finalMinor: 0,
      discountPercent: 100,
    });
    for (const text of [
      label("-0.100<i>%</i>"),
      label("-1100<i>%</i>"),
      label("-100"),
      label("-100<i>%</i> extra"),
      label("-100<i>%</i> -50<i>%</i>"),
      label("-100<i>%</i>") + label("-50<i>%</i>"),
      label("-50<i>%</i>") + label("-100<i>%</i>"),
    ]) {
      expect(read(text).rejected, text).toEqual([
        { productId: "6398", reason: "unconfirmed_free_price" },
      ]);
    }
  });

  it("tells kinds and editions from the title", () => {
    expect(wingamestoreMeta("Sonic Mania – Encore DLC").kind).toBe("dlc");
    expect(wingamestoreMeta("Farming Simulator 22 - Year 1 Bundle").kind).toBe("bundle");
    expect(wingamestoreMeta("Elden Ring Deluxe Edition")).toMatchObject({
      kind: "edition",
      edition: "Deluxe Edition",
    });
    expect(wingamestoreMeta("Hades").kind).toBe("game");
  });
});

describe("wingamestore product page", () => {
  it("writes the regular price and a timed sale's end", () => {
    const parsed = parseWingamestoreProduct(product8093, us, detail("8093"));
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toEqual([
      {
        productId: "8093",
        status: "priced",
        currency: "USD",
        initialMinor: 4999,
        finalMinor: 499,
        discountPercent: 90,
        saleEndsAt: Date.parse("2026-12-03T17:00:00Z"),
        meta: { title: ".hack//G.U. Last Recode", kind: "game" },
      },
    ]);
  });

  it("writes a sale without a countdown with no end, and a full price as undiscounted", () => {
    expect(parseWingamestoreProduct(product6398, us, detail("6398")).offers[0]).toMatchObject({
      initialMinor: 799,
      finalMinor: 109,
      discountPercent: 86,
      saleEndsAt: null,
    });
    expect(parseWingamestoreProduct(product18719, us, detail("18719")).offers[0]).toMatchObject({
      initialMinor: 1999,
      finalMinor: 1999,
      discountPercent: 0,
      saleEndsAt: null,
    });
    expect(parseWingamestoreProduct(product19260, us, detail("19260")).offers[0]).toMatchObject({
      status: "priced",
      initialMinor: 2999,
      finalMinor: 2899,
    });
  });

  it("rejects another product's page, a disagreeing price bar and other currencies", () => {
    expect(parseWingamestoreProduct(product8093, us, detail("6398")).rejected[0].reason).toBe(
      'page is product "8093"',
    );
    const bar = product8093.replace(
      '<em><i>$</i>4.99</em></span></div><div id="time-bar"',
      '<em><i>$</i>5.99</em></span></div><div id="time-bar"',
    );
    expect(parseWingamestoreProduct(bar, us, detail("8093")).rejected[0].reason).toMatch(
      /disagrees/,
    );
    const euro = product8093.replace('"priceCurrency":"USD"', '"priceCurrency":"EUR"');
    expect(parseWingamestoreProduct(euro, us, detail("8093")).rejected[0].reason).toBe(
      'page priced in "EUR"',
    );
    expect(parseWingamestoreProduct("<html></html>", us, detail("8093")).rejected[0].reason).toBe(
      "no product data on the page",
    );
  });

  it("reads only the page's own countdown, never a related product's", () => {
    const noTimer = product6398.replace(
      "</body>",
      '<div id="time-bar"></div><div class="related"><span class="countdown-timer hasCountdown" data-ets="1796317200"></span></div></body>',
    );
    expect(parseWingamestoreProduct(noTimer, us, detail("6398")).offers[0]).toMatchObject({
      finalMinor: 109,
      saleEndsAt: null,
    });
  });

  it("records a product the store no longer sells as unavailable", () => {
    const gone = product18719.replace("schema.org\\/InStock", "schema.org\\/OutOfStock");
    expect(parseWingamestoreProduct(gone, us, detail("18719")).offers[0]).toMatchObject({
      status: "unavailable",
    });
  });
});

describe("wingamestore classify", () => {
  const response = (status: number, body = "", location: string | null = null) => ({
    status,
    body,
    location,
  });
  it("tells pages, gone products and blocks apart", () => {
    expect(wingamestoreAdapter.fetchStep).toBe("home_proxy");
    expect(classifyWingamestore(response(200, all))).toBe("ok");
    expect(classifyWingamestore(response(200, product8093))).toBe("ok");
    expect(
      classifyWingamestore(response(200, "<html><title>Just a moment...</title></html>")),
    ).toBe("blocked");
    expect(classifyWingamestore(response(200, homePage))).toBe("ok");
    expect(parseWingamestoreProduct(homePage, us, detail("99999999")).rejected[0].reason).toBe(
      "no product data on the page",
    );
    expect(() =>
      parseWingamestoreListing(homePage, us, wingamestorePageEntry(us, "hot", 1)),
    ).toThrow("broken_wingamestore:not_listing");
    expect(classifyWingamestore(response(404))).toBe("empty");
    expect(classifyWingamestore(response(302, "", "https://www.wingamestore.com/"))).toBe(
      "blocked",
    );
    expect(classifyWingamestore(response(429))).toBe("blocked");
    expect(classifyWingamestore(response(503))).toBe("blocked");
    expect(classifyWingamestore(response(400))).toBe("broken");
  });
});

describe("wingamestore canary", () => {
  const reader = (pages: Record<string, string | null>) => async (entry: PlanEntry) => {
    const body = pages[entry.key];
    if (body === undefined) throw new Error(`unexpected read ${entry.key}`);
    if (body === null) throw new FetchFailure(`canary_empty_${entry.key}`, false);
    return body;
  };

  it("passes when both listings are healthy and a discounted product page agrees with the Specials", async () => {
    // Specials page 1 lists 6 discounted products here, fewer than a live page's 100: only the
    // size floors fail, and the product page check passes on 16105, the slot's first sample.
    const result = await wingamestoreCanary(
      reader({
        "wingamestore:us:hot:p1": specials,
        "wingamestore:us:full:p1": all,
        "wingamestore:us:product:16105": product16105,
      }),
      0,
    );
    expect(result.failures).toEqual([
      "only 6 discounted prices on Specials page 1",
      "only 10 priced products on page 1",
    ]);
    expect(result.storeCalls).toBe(3);
  });

  it("fails when the product page disagrees with the Specials", async () => {
    const ids = parseWingamestoreListing(
      specials,
      us,
      wingamestorePageEntry(us, "hot", 1),
    ).offers.map((offer) => offer.productId);
    const pages: Record<string, string> = {
      "wingamestore:us:hot:p1": specials,
      "wingamestore:us:full:p1": all,
    };
    for (const id of ids) pages[`wingamestore:us:product:${id}`] = product18719;
    const result = await wingamestoreCanary(reader(pages), 0);
    expect(result.failures.at(-1)).toMatch(
      /^no product page validated \(.*page is product "18719"/,
    );
    expect(result.storeCalls).toBe(5);
  });

  it("tries the next product when a sampled one has left the store", async () => {
    const ids = parseWingamestoreListing(
      specials,
      us,
      wingamestorePageEntry(us, "hot", 1),
    ).offers.map((offer) => offer.productId);
    const result = await wingamestoreCanary(
      reader({
        "wingamestore:us:hot:p1": specials,
        "wingamestore:us:full:p1": all,
        [`wingamestore:us:product:${ids[5]}`]: null,
        "wingamestore:us:product:16105": product16105,
      }),
      5 * 6 * 3_600_000,
    );
    expect(result.failures.some((failure) => failure.startsWith("no product page validated"))).toBe(
      false,
    );
    expect(result.storeCalls).toBe(4);
  });

  it("fails on a listing page the sweep would reject", async () => {
    const oversized = all.replace("8626 MATCHING GAMES", "99999 MATCHING GAMES");
    await expect(
      wingamestoreCanary(
        reader({ "wingamestore:us:hot:p1": specials, "wingamestore:us:full:p1": oversized }),
        0,
      ),
    ).rejects.toThrow("broken_wingamestore:page_count");
  });
});
