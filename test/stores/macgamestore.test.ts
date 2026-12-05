import { describe, expect, it } from "vitest";
import { isStoreLinkedProvider } from "../../src/catalog/model";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry, PricedOffer } from "../../src/prices/types";
import { macGameStoreCanary } from "../../src/stores/macgamestore/adapter";
import { AGE_GATE, classifyMacGameStore, parseMacGameStoreListing, parseMacGameStoreProduct } from "../../src/stores/macgamestore/parse";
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
    expect(adapterFor("macgamestore")?.fetchStep).toBe("home_proxy");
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

  it("fails a page without the category's total", () => {
    const untotalled = actionPage.replace(/<div class="new_ResultsTotalString">[^<]*<\/div>/, "");
    expect(() => parseMacGameStoreListing(untotalled, us, macGameStorePageEntry(us, 1, 3))).toThrow("broken_macgamestore_no_total");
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

  it("leaves an age-gated or unreadable product page pending", () => {
    const gate = '<div class="notice"><div class="fatitle">Please enter your birth date to continue:</div>'
      + '<div class="ageform ffocus"><form method="post"><input type="hidden" name="gate_submit" value="x" />';
    const gated = regular.replace(/<div id="price-bar"[\s\S]*?<\/div>/, gate);
    expect(parseMacGameStoreProduct(gated, us, macGameStoreDetailEntry("3221", us))).toEqual({ offers: [], rejected: [{ productId: "3221", reason: AGE_GATE }] });
    const bare = regular.replace(/<div id="price-bar"[\s\S]*?<\/div>/, "");
    expect(parseMacGameStoreProduct(bare, us, macGameStoreDetailEntry("3221", us)).rejected[0].reason).toBe("no price bar");
  });

  it("reads the was-price among other classes and rejects a sale without one", () => {
    const entry = macGameStoreDetailEntry("4137", us);
    const restyled = onSale.replace('<span class="was">', '<span class="was strike">');
    expect(parseMacGameStoreProduct(restyled, us, entry).offers[0]).toMatchObject({ initialMinor: 999, finalMinor: 99 });
    const noWas = onSale.replace('<span class="was"><i>$</i>9.99</span>', "");
    expect(parseMacGameStoreProduct(noWas, us, entry).rejected[0].reason).toBe("sale without a readable was-price");
    const lookalike = onSale.replace('<span class="was">', '<span class="was-label">');
    expect(parseMacGameStoreProduct(lookalike, us, entry).rejected[0].reason).toBe("sale without a readable was-price");
    const countdownOnly = onSale.replace('class="wabit onsale"', 'class="wabit"').replace(/<span class="save">[\s\S]*?<\/span>/, "")
      .replace('<span class="was">', '<span class="was-label">');
    expect(parseMacGameStoreProduct(countdownOnly, us, entry).rejected[0].reason).toBe("sale without a readable was-price");
    const savingOnly = regular.replace('<span class="price">', '<span class="save">-50<i>%</i></span><span class="price">');
    expect(parseMacGameStoreProduct(savingOnly, us, macGameStoreDetailEntry("3221", us)).rejected[0].reason).toBe("sale without a readable was-price");
  });

  it("rejects a page with no stated availability", () => {
    const unstated = regular.replace(/"availability":"[^"]*",?/, "");
    expect(parseMacGameStoreProduct(unstated, us, macGameStoreDetailEntry("3221", us)).rejected[0].reason).toBe("availability undefined");
  });

  it("marks a product that lands on the home page or the not-found page as unavailable", () => {
    const entry = macGameStoreDetailEntry("3221", us);
    const home = '<html><body id="home-page" class="store1"><a href="https://www.macgamestore.com/">MacGameStore</a></body></html>';
    expect(parseMacGameStoreProduct(home, us, entry)).toEqual({ offers: [{ productId: "3221", status: "unavailable" }], rejected: [] });
    const notFound = regular.replace('"sku":"3221"', '"sku":"0"').replace(/"name":"[^"]*"/, '"name":"Game Not Found"');
    expect(parseMacGameStoreProduct(notFound, us, entry).offers).toEqual([{ productId: "3221", status: "unavailable" }]);
  });

  it("marks an out-of-stock product as unavailable", () => {
    const gone = regular.replace("https:\\/\\/schema.org\\/InStock", "https:\\/\\/schema.org\\/OutOfStock");
    expect(parseMacGameStoreProduct(gone, us, macGameStoreDetailEntry("3221", us)).offers[0].status).toBe("unavailable");
  });
});

describe("MacGameStore responses", () => {
  it("treats the redirect home as a removed product and other answers as blocks", () => {
    expect(classifyMacGameStore({ status: 302, location: "https://www.macgamestore.com/", body: "" })).toBe("empty");
    expect(classifyMacGameStore({ status: 302, location: "https://www.macgamestore.com/login/", body: "" })).toBe("blocked");
    expect(classifyMacGameStore({ status: 200, location: null, body: regular })).toBe("ok");
    expect(classifyMacGameStore({ status: 200, location: null, body: actionPage })).toBe("ok");
    expect(classifyMacGameStore({ status: 200, location: null, body: "<html>Just a moment...</html>" })).toBe("blocked");
    expect(classifyMacGameStore({ status: 503, location: null, body: "" })).toBe("blocked");
  });

  it("requires the official OnlineStore URL instead of a domain mention elsewhere in the page", () => {
    for (const url of ["https://www.macgamestore.com.evil.example", "https://example.test/?next=macgamestore.com", "https://www.macgamestore.com@example.test"]) {
      const body = `<html><script type="application/ld+json">${JSON.stringify({ "@type": "OnlineStore", url })}</script></html>`;
      expect(classifyMacGameStore({ status: 200, location: null, body })).toBe("blocked");
    }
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
  const reader = (html: string, gated: string[] = []) => async (entry: PlanEntry) =>
    entry.key === "macgamestore:canary:list" ? actionPage
      : gated.some((id) => entry.key.endsWith(`:${id}`)) ? '<html><input type="hidden" name="gate_submit" value="x" /></html>' : html;
  const discounted = pageOffers.filter((offer) => offer.discountPercent > 0);

  it("passes when the product page shows the listing's price and discount", async () => {
    const final = (probe.finalMinor / 100).toFixed(2);
    const was = (probe.finalMinor / (1 - probe.discountPercent / 100) / 100).toFixed(2);
    expect(await macGameStoreCanary(reader(productHtml(final, was)))).toMatchObject({ failures: [], storeCalls: 2 });
  });

  it("tries the next discounted product while pages are behind the age gate", async () => {
    const next = discounted[1];
    const final = (next.finalMinor / 100).toFixed(2);
    const was = (next.finalMinor / (1 - next.discountPercent / 100) / 100).toFixed(2);
    const html = onSale
      .replace(/"sku":"4137"/, `"sku":"${next.productId}"`).replace('"price":"0.99"', `"price":"${final}"`)
      .replace("<i>$</i>0.99</em>", `<i>$</i>${final}</em>`).replace("<i>$</i>9.99</span>", `<i>$</i>${was}</span>`);
    expect(await macGameStoreCanary(reader(html, [probe.productId]))).toMatchObject({ failures: [], storeCalls: 3 });
    const allGated = await macGameStoreCanary(reader(html, discounted.slice(0, 3).map((offer) => offer.productId)));
    expect(allGated).toMatchObject({ failures: ["3 probed product pages all behind the age gate"], storeCalls: 4 });
  });

  it("fails when the product page shows another price", async () => {
    const result = await macGameStoreCanary(reader(productHtml("99.99", "199.99")));
    expect(result.failures).toEqual([expect.stringMatching(new RegExp(`^${probe.productId}: listing ${probe.finalMinor}`))]);
  });
});
