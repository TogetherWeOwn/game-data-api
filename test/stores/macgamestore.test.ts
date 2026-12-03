import { describe, expect, it } from "vitest";
import { isStoreLinkedProvider } from "../../src/catalog/model";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry, PricedOffer } from "../../src/prices/types";
import { macGameStoreCanary } from "../../src/stores/macgamestore/adapter";
import { classifyMacGameStore, parseMacGameStoreListing, parseMacGameStoreProduct } from "../../src/stores/macgamestore/parse";
import {
  MACGAMESTORE_CATEGORIES, MACGAMESTORE_REGIONS, macGameStoreDetailEntry, macGameStoreListingPlan, macGameStorePageEntry,
} from "../../src/stores/macgamestore/plan";
import actionPage from "../fixtures/macgamestore/action_p1.html?raw";
import regular from "../fixtures/macgamestore/product_3221.html?raw";
import onSale from "../fixtures/macgamestore/product_4137.html?raw";

const [us] = MACGAMESTORE_REGIONS;
const page1 = macGameStorePageEntry(us, 1, 1);

describe("MacGameStore plan", () => {
  it("starts every genre at page 1, title order", () => {
    const plan = macGameStoreListingPlan(us);
    expect(plan).toHaveLength(MACGAMESTORE_CATEGORIES.length);
    expect(plan[0]).toEqual({ key: "macgamestore:us:cat:1:1", url: "https://www.macgamestore.com/category/1/Action/?page=1&orderby=title" });
    expect(macGameStoreDetailEntry("4137", us)).toEqual({ key: "macgamestore:us:product:4137", url: "https://www.macgamestore.com/product/4137/" });
    const adapter = adapterFor("macgamestore");
    expect(adapter?.mode === "listing" && adapter.listingIsSignalOnly).toBe(true);
    expect(isStoreLinkedProvider("macgamestore")).toBe(true);
  });
});

describe("MacGameStore category page", () => {
  it("reads 50 signal offers and plans the rest of the category from its total", () => {
    const parsed = parseMacGameStoreListing(actionPage, us, page1);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(50);
    expect(parsed.total).toBeGreaterThan(300);
    expect(parsed.next?.map((entry) => entry.key)).toEqual(
      Array.from({ length: Math.ceil(parsed.total! / 50) - 1 }, (_, index) => `macgamestore:us:cat:1:${index + 2}`),
    );
    const sale = parsed.offers.find((offer): offer is PricedOffer => offer.status === "priced" && offer.discountPercent > 0);
    expect(sale).toMatchObject({ currency: "USD", meta: { kind: expect.any(String), title: expect.any(String) } });
    expect(sale!.initialMinor).toBe(sale!.finalMinor);
    expect(parseMacGameStoreListing(actionPage, us, macGameStorePageEntry(us, 1, 2)).next).toBeUndefined();
  });
});

describe("MacGameStore product page", () => {
  it("reads the sale price, the was-price and the countdown's end", () => {
    expect(parseMacGameStoreProduct(onSale, us, macGameStoreDetailEntry("4137", us))).toEqual({
      offers: [{
        productId: "4137", status: "priced", currency: "USD", initialMinor: 999, finalMinor: 99, discountPercent: 90,
        saleEndsAt: 1_797_202_800_000, meta: { title: "Fahrenheit: Indigo Prophecy Remastered", kind: "game" },
      }],
      rejected: [],
    });
  });

  it("reads a regular price with no sale", () => {
    expect(parseMacGameStoreProduct(regular, us, macGameStoreDetailEntry("3221", us)).offers[0]).toMatchObject({
      status: "priced", initialMinor: 1999, finalMinor: 1999, discountPercent: 0, saleEndsAt: null,
    });
  });

  it("rejects another product's page and a price bar that disagrees with the product data", () => {
    expect(parseMacGameStoreProduct(regular, us, macGameStoreDetailEntry("4137", us)).rejected[0].reason).toBe("product not on its own page");
    const tampered = regular.replace("<i>$</i>19.99</em>", "<i>$</i>9.99</em>");
    expect(parseMacGameStoreProduct(tampered, us, macGameStoreDetailEntry("3221", us)).rejected[0].reason).toMatch(/disagree/);
  });

  it("marks a product with no price bar or out of stock as unavailable", () => {
    const delisted = regular.replace(/<div id="price-bar"[\s\S]*?<\/div>/, "");
    expect(parseMacGameStoreProduct(delisted, us, macGameStoreDetailEntry("3221", us)).offers[0].status).toBe("unavailable");
    const gone = regular.replace("https:\\/\\/schema.org\\/InStock", "https:\\/\\/schema.org\\/OutOfStock");
    expect(parseMacGameStoreProduct(gone, us, macGameStoreDetailEntry("3221", us)).offers[0].status).toBe("unavailable");
  });
});

describe("MacGameStore responses", () => {
  it("treats the redirect home as a removed product and other answers as blocks", () => {
    expect(classifyMacGameStore({ status: 302, location: "https://www.macgamestore.com/", body: "" })).toBe("empty");
    expect(classifyMacGameStore({ status: 302, location: "https://www.macgamestore.com/login/", body: "" })).toBe("blocked");
    expect(classifyMacGameStore({ status: 200, location: null, body: regular })).toBe("ok");
    expect(classifyMacGameStore({ status: 200, location: null, body: "<html>Just a moment...</html>" })).toBe("blocked");
    expect(classifyMacGameStore({ status: 503, location: null, body: "" })).toBe("blocked");
  });
});

describe("MacGameStore canary", () => {
  const pageOffers = parseMacGameStoreListing(actionPage, us, page1).offers as PricedOffer[];
  const probe = pageOffers.find((offer) => offer.discountPercent > 0)!;
  const productHtml = (finalMajor: string, wasMajor: string) => onSale
    .replace(/"sku":"4137"/, `"sku":"${probe.productId}"`)
    .replace('"price":"0.99"', `"price":"${finalMajor}"`)
    .replace("<i>$</i>0.99</em>", `<i>$</i>${finalMajor}</em>`)
    .replace("<i>$</i>9.99</span>", `<i>$</i>${wasMajor}</span>`);
  const reader = (html: string) => async (entry: PlanEntry) => (entry.key === "macgamestore:canary:list" ? actionPage : html);

  it("passes when the product page shows the listing's price and discount", async () => {
    const final = (probe.finalMinor / 100).toFixed(2);
    const was = (probe.finalMinor / (1 - probe.discountPercent / 100) / 100).toFixed(2);
    expect(await macGameStoreCanary(reader(productHtml(final, was)))).toMatchObject({ failures: [], storeCalls: 2 });
  });

  it("fails when the product page shows another price", async () => {
    const result = await macGameStoreCanary(reader(productHtml("99.99", "199.99")));
    expect(result.failures).toEqual([expect.stringMatching(new RegExp(`^${probe.productId}: listing ${probe.finalMinor}`))]);
  });
});
