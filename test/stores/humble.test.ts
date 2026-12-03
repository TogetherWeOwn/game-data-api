import { describe, expect, it } from "vitest";
import { classifyHumble, humbleAdapter, humbleCanary, humbleHotListingPlan } from "../../src/stores/humble/adapter";
import { flightRows, flightText, resolve } from "../../src/stores/humble/flight";
import { parseSearchCards } from "../../src/stores/humble/parse";
import { HUMBLE_REGIONS, entryKind, productEntry, searchEntry } from "../../src/stores/humble/plan";
import type { PlanEntry } from "../../src/prices/types";
import ageGate from "../fixtures/humble/product_age_gate.html?raw";
import fullPrice from "../fixtures/humble/product_full_price.html?raw";
import sale from "../fixtures/humble/product_sale.html?raw";
import search from "../fixtures/humble/search_bestselling_p1.html?raw";
import storeFront from "../fixtures/humble/store_front.html?raw";

// Live pages read on the owner's home line through page-read on 2026-12-03, trimmed: product and
// store-front pages keep only their real flight rows that carry prices (and the rows those refer
// to); the search page keeps its counter and its 50 product links.

const us = HUMBLE_REGIONS[0];
const read = (body: string, key: string) => humbleAdapter.parseListing(body, us, { key, url: "" });

describe("humble flight stream", () => {
  it("reads rows after a length-prefixed text row and follows references", () => {
    const rows = flightRows(flightText(sale));
    const data = resolve(rows, "$a:1:props:data") as { storePage: { slug: string } };
    expect(data.storePage.slug).toBe("dragon-quest-vii-reimagined");
    expect(resolve(rows, "$zz:1")).toBe("$zz:1");
  });

  it("handles multi-byte text inside a text row", () => {
    const text = `1:T6,héllo2:{"x":"$1"}\n3:["$2:x"]\n`;
    const rows = flightRows(text);
    expect(rows.get("2")).toEqual({ x: "$1" });
    expect(rows.get("3")).toEqual(["$2:x"]);
  });
});

describe("humble parse", () => {
  it("reads a sale's exact list price and end from its product page", () => {
    const parsed = read(sale, "humble:us:product:dragon-quest-vii-reimagined");
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toEqual([{
      productId: "dragon-quest-vii-reimagined",
      status: "priced",
      currency: "USD",
      initialMinor: 5999,
      finalMinor: 3899,
      discountPercent: 35,
      saleEndsAt: Date.parse("2026-12-03T18:00:00.000Z"),
      meta: { slug: "dragon-quest-vii-reimagined", title: "DRAGON QUEST VII Reimagined", kind: "game" },
    }]);
  });

  it("reads a full price whose list price refers to the current one", () => {
    expect(read(fullPrice, "humble:us:product:zombie-kill-of-the-week-reborn").offers).toEqual([
      expect.objectContaining({ productId: "zombie-kill-of-the-week-reborn", initialMinor: 699, finalMinor: 699, discountPercent: 0, saleEndsAt: null }),
    ]);
  });

  it("reads every feed product on the store front", () => {
    const parsed = read(storeFront, "humble:us:hot:store");
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(28);
    expect(parsed.offers.every((offer) => offer.status === "priced" && offer.currency === "USD")).toBe(true);
    expect(parsed.offers.find((offer) => offer.productId === "resident-evil-4-remake-gold")).toMatchObject({
      initialMinor: 4999, finalMinor: 1500, discountPercent: 69, meta: { title: "Resident Evil 4 - Gold Edition" },
    });
  });

  it("skips an age-gated product page", () => {
    expect(read(ageGate, "humble:us:product:final-fantasy-vii-rebirth")).toEqual({ offers: [], rejected: [] });
  });

  it("rejects a price in another currency or with the wrong precision", () => {
    // The flight stream sits JSON-escaped inside the page's push scripts.
    const swap = (from: string, to: string) => sale.replaceAll(JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1));
    expect(read(swap('"currencyCode":"USD"', '"currencyCode":"EUR"'), "humble:us:product:x").rejected[0].reason).toBe("currency_EUR");
    expect(read(swap('"fractionDigits":2', '"fractionDigits":3'), "humble:us:product:x").rejected[0].reason).toBe("fraction_digits");
  });

  it("turns a search page into product page reads and the sort's other pages", () => {
    const { slugs, results } = parseSearchCards(search);
    expect(slugs).toHaveLength(50);
    expect(results).toBe(14636);
    const parsed = read(search, "humble:us:full:bestselling:1");
    expect(parsed.offers).toEqual([]);
    expect(parsed.total).toBeUndefined();
    expect(parsed.next!.slice(0, 50)).toEqual(slugs.map((slug) => productEntry(us, slug)));
    // 1,000 visible results at 50 a page: pages 2–20.
    expect(parsed.next!.slice(50)).toEqual(Array.from({ length: 19 }, (_, index) => searchEntry(us, "bestselling", index + 2)));
    expect(read(search, "humble:us:full:bestselling:2").next).toHaveLength(50);
  });

  it("reports the total of a search page without cards, so the runner can call it a block", () => {
    const empty = search.replace(/<div data-testid="product-card">.*<\/div>/s, "");
    expect(read(empty, "humble:us:full:newest:1")).toMatchObject({ offers: [], next: [], total: 14636 });
  });
});

describe("humble plan, classify and canary", () => {
  it("plans both sorts for the full sweep and the store front for HOT", () => {
    expect(humbleAdapter.listingPlan(us).map((entry) => entry.url)).toEqual([
      "https://www.humblebundle.com/search?sortBy=prd_products_sort_bestselling&page=1",
      "https://www.humblebundle.com/search?sortBy=prd_products_sort_newest&page=1",
    ]);
    expect(humbleHotListingPlan(us)).toEqual([{ key: "humble:us:hot:store", url: "https://www.humblebundle.com/store" }]);
    expect(entryKind("humble:us:product:hades")).toEqual({ kind: "product", region: "us", productId: "hades" });
    expect(() => entryKind("humble:us:product:../x")).toThrow();
    expect(humbleAdapter.productUrl("hades", "us")).toBe("https://www.humblebundle.com/store/hades");
  });

  it("tells a block from a removed product", () => {
    const at = (status: number, body: string) => classifyHumble({ status, location: null, body });
    expect(at(200, sale)).toBe("ok");
    expect(at(403, "<html><title>Attention Required! | Cloudflare</title></html>")).toBe("blocked");
    expect(at(200, "<html><head><title>Just a moment...</title></head></html>")).toBe("blocked");
    expect(at(404, "<html>not found</html>")).toBe("empty");
    expect(at(500, "oops")).toBe("broken");
    expect(at(200, '{"json":true}')).toBe("broken");
  });

  const reader = (body: string) => async (entry: PlanEntry) => (entry.url.endsWith("/store") ? body : "");

  it("fails the canary on a thin store front and on an ended sale", async () => {
    const thin = await humbleCanary(reader(storeFront), Date.parse("2026-12-03T00:30:00Z"));
    expect(thin.failures).toEqual(["only 28 priced products on the store front"]);
    const late = await humbleCanary(reader(storeFront), Date.parse("2026-12-04T00:00:00Z"));
    expect(late.failures[1]).toMatch(/sale ended 2026-12-03T18:00:00.000Z/);
  });
});
