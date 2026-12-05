import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry } from "../../src/prices/types";
import { classifyGamebillet, gamebilletAdapter, gamebilletCanary } from "../../src/stores/gamebillet/adapter";
import { gamebilletAmount, gamebilletSaleEnd, parseGamebilletListing, parseGamebilletProduct } from "../../src/stores/gamebillet/parse";
import { GAMEBILLET_REGIONS, gamebilletDetailEntry, gamebilletPageEntry, gamebilletPageOf } from "../../src/stores/gamebillet/plan";
import listing from "../fixtures/gamebillet/allproducts_p1.html?raw";
import listing250 from "../fixtures/gamebillet/allproducts_p250.html?raw";
import hotdeals from "../fixtures/gamebillet/hotdeals_p1.html?raw";
import soldOut from "../fixtures/gamebillet/product_007-first-light-deluxe-edition.html?raw";
import untimed from "../fixtures/gamebillet/product_esports-manager-2026.html?raw";
import product from "../fixtures/gamebillet/product_hackgu.html?raw";
import offSale from "../fixtures/gamebillet/product_samurai-maiden.html?raw";

// Live pages read through page-read on the home line (Camoufox's rendered DOM) on 2026-12-03, cut
// down: listing page 1 (5 of its 20 cards plus a sold-out one) and the .hack//G.U. product page
// reduced to its title, activation region, buy block and countdown script, plus a related
// product's price block (which must be ignored). Also listing page 250 and hot deals page 1 (6
// cards each), and product pages off sale, sold out, and on an untimed sale.
const us = GAMEBILLET_REGIONS[0];
const full1 = gamebilletPageEntry(us, "full", 1);
const hack = gamebilletDetailEntry("the-world-with-hackgu-last-recode", us);

describe("gamebillet plan", () => {
  it("is registered, US only, over the home line, and starts each sweep at page 1 by name", () => {
    expect(adapterFor("gamebillet")).toBe(gamebilletAdapter);
    expect(gamebilletAdapter.fetchStep).toBe("home_proxy");
    expect(gamebilletAdapter.listingPlan(us)).toEqual([{ key: "gamebillet:us:full:p1", url: "https://www.gamebillet.com/allproducts?orderby=5&pagenumber=1" }]);
    expect(gamebilletAdapter.hotListingPlan!(us)).toEqual([{ key: "gamebillet:us:hot:p1", url: "https://www.gamebillet.com/hotdeals?orderby=5&pagenumber=1" }]);
    expect(gamebilletPageOf("gamebillet:us:full:p361")).toEqual({ region: "us", sweep: "full", page: 361 });
    expect(hack).toEqual({ key: "gamebillet:us:product:the-world-with-hackgu-last-recode", url: "https://www.gamebillet.com/the-world-with-hackgu-last-recode" });
    expect(gamebilletAdapter.productIdPattern.test("ninja-gaiden-master-collection-ninja-gaiden-%CF%83")).toBe(true);
    expect(gamebilletAdapter.productIdPattern.test("../admin")).toBe(false);
  });
});

describe("gamebillet listing", () => {
  it("reads change signals and plans every page from the pager", () => {
    const parsed = parseGamebilletListing(listing, us, full1);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(6);
    // Chained: each page plans only the next; page 1 reports the total.
    expect(parsed.next).toEqual([gamebilletPageEntry(us, "full", 2)]);
    expect(parsed.total).toBe(361 * 20);
    const byId = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
    expect(byId.get("the-world-with-hackgu-last-recode")).toMatchObject({
      status: "priced",
      currency: "USD",
      finalMinor: 421,
      discountPercent: 92,
      meta: { title: ".hack//G.U. Last Recode", kind: "game", slug: "the-world-with-hackgu-last-recode" },
    });
    expect(byId.get("modding-tool-add-on-for-geo-political-simulator-2026-edition")!.meta!.kind).toBe("dlc");
    expect(parsed.offers.filter((offer) => offer.status === "unavailable")).toHaveLength(1);
    const asPage = (page: number) => listing.replace('<div class="total-pages">1 / 361', `<div class="total-pages">${page} / 361`);
    const page2 = parseGamebilletListing(asPage(2), us, gamebilletPageEntry(us, "full", 2));
    expect(page2.next).toEqual([gamebilletPageEntry(us, "full", 3)]);
    expect(page2.total).toBeUndefined();
    expect(parseGamebilletListing(asPage(361), us, gamebilletPageEntry(us, "full", 361)).next).toEqual([]);
    // A store that ignores the page number: page 1 served for page 2 is never taken for page 2.
    expect(() => parseGamebilletListing(listing, us, gamebilletPageEntry(us, "full", 2))).toThrow("broken_gamebillet:wrong_page");
    // Past the end (the listing shrank mid-sweep), the last page served ends the chain.
    expect(parseGamebilletListing(asPage(361), us, gamebilletPageEntry(us, "full", 362))).toEqual({ offers: [], rejected: [], next: [], confirmedEmpty: true });
  });

  it("reads cards off sale as change signals only: a card does not show where the key activates", () => {
    const parsed = parseGamebilletListing(listing250, us, gamebilletPageEntry(us, "full", 250));
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers.find((offer) => offer.productId === "samurai-maiden")).toMatchObject({ status: "priced", initialMinor: 5999, finalMinor: 5999, discountPercent: 0 });
    expect(parsed.next).toEqual([gamebilletPageEntry(us, "full", 251)]);
  });

  it("rejects a card label it does not know rather than read it as full price", () => {
    const parsed = parseGamebilletListing(listing250.replace("Sale 58%", "Save 58%"), us, gamebilletPageEntry(us, "full", 250));
    expect(parsed.rejected.map((entry) => entry.reason)).toEqual(["label_Save 58%"]);
  });

  it("rejects another currency and throws on a page that is not a listing", () => {
    const euro = parseGamebilletListing(listing.replaceAll("<span>$", "<span>€"), us, full1);
    expect(euro.offers.filter((offer) => offer.status === "priced")).toEqual([]);
    expect(euro.rejected[0].reason).toMatch(/^price_€/);
    expect(() => parseGamebilletListing("<html><title>Just a moment...</title></html>", us, full1)).toThrow(FetchFailure);
  });

  it("reads amounts", () => {
    expect(gamebilletAmount("$4.21", "USD")).toBe(4.21);
    expect(gamebilletAmount("$1,299.00", "USD")).toBe(1299);
    expect(gamebilletAmount("€4.21", "USD")).toBeNull();
  });
});

describe("gamebillet product page", () => {
  it("reads the countdown script whatever its attributes, and rejects a countdown it cannot read", () => {
    const typed = parseGamebilletProduct(product.replace("<script> ConvertUTCTimeToLocalTime(", '<script type="text/javascript"> ConvertUTCTimeToLocalTime('), us, hack);
    expect(typed.offers[0]).toMatchObject({ saleEndsAt: Date.parse("2026-12-03T18:00:00Z") });
    const upper = product.replace("<script>", "<SCRIPT>").replace("</script>", "</SCRIPT \n>");
    expect(parseGamebilletProduct(upper, us, hack).offers[0]).toMatchObject({ saleEndsAt: Date.parse("2026-12-03T18:00:00Z") });
    const scriptLike = product.replace("<script>", "<script-template>").replace("</script>", "</script-template>");
    expect(parseGamebilletProduct(scriptLike, us, hack).rejected[0].reason).toBe("countdown without a readable end");
    const unreadable = parseGamebilletProduct(product.replace("ConvertUTCTimeToLocalTime('12/03/2026", "ConvertUTCTimeToLocalTime('2026-12-03"), us, hack);
    expect(unreadable.rejected[0].reason).toBe("countdown without a readable end");
  });

  it("writes the regular price and the countdown's UTC end, ignoring other products' prices", () => {
    expect(parseGamebilletProduct(product, us, hack)).toEqual({
      offers: [
        {
          productId: "the-world-with-hackgu-last-recode",
          status: "priced",
          currency: "USD",
          initialMinor: 4999,
          finalMinor: 421,
          discountPercent: 92,
          saleEndsAt: Date.parse("2026-12-03T18:00:00Z"),
          meta: { title: ".hack//G.U. Last Recode", kind: "game", slug: "the-world-with-hackgu-last-recode" },
        },
      ],
      rejected: [],
    });
    expect(gamebilletSaleEnd("ConvertUTCTimeToLocalTime('02/30/2026 18:00:00 UTC')")).toBeNull();
  });

  it.each(["24:00:00", "18:75:00", "18:00:60"])("rejects the out-of-range countdown time %s", (time) => {
    const invalid = product.replace("12/03/2026 18:00:00 UTC", `12/03/2026 ${time} UTC`);
    expect(parseGamebilletProduct(invalid, us, hack)).toEqual({
      offers: [],
      rejected: [{ productId: "the-world-with-hackgu-last-recode", reason: "countdown without a readable end" }],
    });
  });

  it("reads a product off sale, a sold-out one, and rejects an untimed discount with no regular price", () => {
    const entry = (slug: string) => gamebilletDetailEntry(slug, us);
    expect(parseGamebilletProduct(offSale, us, entry("samurai-maiden")).offers).toEqual([
      expect.objectContaining({ status: "priced", initialMinor: 5999, finalMinor: 5999, discountPercent: 0, saleEndsAt: null }),
    ]);
    expect(parseGamebilletProduct(soldOut, us, entry("007-first-light-deluxe-edition")).offers).toEqual([
      expect.objectContaining({ productId: "007-first-light-deluxe-edition", status: "unavailable" }),
    ]);
    expect(parseGamebilletProduct(untimed, us, entry("esports-manager-2026"))).toEqual({
      offers: [],
      rejected: [{ productId: "esports-manager-2026", reason: "discount without a regular price" }],
    });
  });

  it("records a product that does not activate in the US as unavailable", () => {
    const eu = product.replace("ACTIVATES IN US", "ACTIVATES IN EU");
    expect(parseGamebilletProduct(eu, us, hack).offers[0]).toMatchObject({ status: "unavailable" });
  });

  it("rejects a discount without a regular price and a page without prices", () => {
    const noWas = product.replace(/<del class="buy-timer-sale">[^<]*<\/del>/, "");
    expect(parseGamebilletProduct(noWas, us, hack).rejected[0].reason).toBe("discount without a regular price");
    expect(parseGamebilletProduct("<html><title>X</title></html>", us, hack).rejected[0].reason).toBe("no buy block");
  });
});

describe("gamebillet classify and canary", () => {
  const response = (status: number, body = "") => ({ status, body, location: null });
  it("tells pages, gone products and blocks apart", () => {
    expect(classifyGamebillet(response(200, listing))).toBe("ok");
    expect(classifyGamebillet(response(200, product))).toBe("ok");
    expect(classifyGamebillet(response(200, "<html><title>Just a moment...</title></html>"))).toBe("blocked");
    expect(classifyGamebillet(response(404))).toBe("empty");
    expect(classifyGamebillet(response(429))).toBe("blocked");
  });

  const reader = (pages: Record<string, string | null>) => async (entry: PlanEntry) => {
    const body = pages[entry.key];
    if (body === undefined) throw new Error(`unexpected read ${entry.key}`);
    if (body === null) throw new FetchFailure(`canary_empty_${entry.key}`, false);
    return body;
  };

  it("validates a discounted product page against its card, skipping gone products", async () => {
    const hot1 = gamebilletPageEntry(us, "hot", 1);
    const discounted = parseGamebilletListing(hotdeals, us, hot1).offers.filter((offer) => offer.status === "priced" && offer.discountPercent > 0);
    const pages: Record<string, string | null> = { [hot1.key]: hotdeals, [full1.key]: listing };
    for (const offer of discounted) pages[gamebilletDetailEntry(offer.productId, us).key] = null;
    pages[hack.key] = product;
    const index = discounted.findIndex((offer) => offer.productId === "the-world-with-hackgu-last-recode");
    // Start one before .hack so the first sample has left the store.
    const slot = (index - 1 + discounted.length) % discounted.length;
    const result = await gamebilletCanary(reader(pages), slot * 6 * 3_600_000);
    // Fixture pages hold 6 cards; live pages hold 20.
    expect(result.failures).toEqual(["only 5 discounted cards on hot deals page 1", "only 5 priced cards on listing page 1"]);
    expect(result.storeCalls).toBe(4);
  });
});
