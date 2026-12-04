import { describe, expect, it } from "vitest";
import { isStoreLinkedProvider } from "../../src/catalog/model";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry, PricedOffer } from "../../src/prices/types";
import { neweggCanary } from "../../src/stores/newegg/adapter";
import { classifyNewegg, neweggTitle, parseNeweggListing, parseNeweggPage } from "../../src/stores/newegg/parse";
import { NEWEGG_REGIONS, neweggListingPlan, neweggPageEntry, neweggProductUrl } from "../../src/stores/newegg/plan";
import allPage from "../fixtures/newegg/all_p1.html?raw";
import gamePage from "../fixtures/newegg/game_p1.html?raw";

const [us] = NEWEGG_REGIONS;
const DEPARTMENT = [{ NValue: 100006587 }, { NValue: 100161677 }, { NValue: 100161678 }];
const GAME = { facets: [600555229], page: 1 };
const pageOf = (products: unknown[], { total = products.length, toolBar = [8000, 600555229], page = 1 } = {}) =>
  `<html><head><link rel="canonical" href="https://www.newegg.com/p/pl?${page > 1 ? `page=${page}&amp;` : ""}N=100161678%20600555229"></head>`
  + `<script>window.__initialState__ = ${JSON.stringify({
    TotalItemCount: total, Products: products, ToolBar: toolBar.map((NValue) => ({ NValue })), Breadcrumbs: DEPARTMENT,
  })}</script></html>`;
const item = (fields: Record<string, unknown>) => ({
  ItemCell: {
    Item: "32-777-322", Description: { Title: "Hogwarts Legacy - PC [Steam Game Code]" }, UnitCost: 59.99, FinalPrice: 5.49,
    Instock: true, Active: "1", Seller: { SellerId: "", SellerName: null }, ...fields,
  },
});

describe("Newegg plan", () => {
  it("sweeps each Type partition of Newegg-sold downloadable games", () => {
    const plan = neweggListingPlan(us);
    expect(plan.map((entry) => entry.key)).toEqual(["newegg:us:game:1", "newegg:us:dlc:1", "newegg:us:mdlc:1", "newegg:us:bundle:1"]);
    expect(plan[0].url).toBe("https://www.newegg.com/p/pl?N=100161678%208000%20600555229&PageSize=96&page=1");
    expect(neweggProductUrl("32-886-136")).toBe("https://www.newegg.com/p/N82E16832886136");
    expect(adapterFor("newegg")?.fetchStep).toBe("home_proxy");
    expect(isStoreLinkedProvider("newegg")).toBe(true);
  });
});

describe("Newegg search page", () => {
  it("prices a live Game page and plans the partition's other pages", () => {
    const parsed = parseNeweggListing(gamePage, us, neweggPageEntry(us, "game", 1));
    expect(parsed.rejected).toEqual([]);
    const priced = parsed.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
    expect(priced.length).toBeGreaterThan(80);
    expect(priced.some((offer) => offer.finalMinor < offer.initialMinor)).toBe(true);
    expect(parsed.next).toHaveLength(Math.ceil(3298 / 96) - 1);
    expect(parsed.next?.at(-1)?.key).toBe("newegg:us:game:35");
    expect(parsed).not.toHaveProperty("total");
    const page2 = gamePage.replace("?N=100161678%20600555229", "?page=2&amp;N=100161678%20600555229");
    expect(parseNeweggListing(page2, us, neweggPageEntry(us, "game", 2)).next).toBeUndefined();
  });

  it("reads regular and instant-saving prices, kind and a clean title", () => {
    const [offer] = parseNeweggPage(pageOf([item({})]), us, "game", GAME).offers;
    expect(offer).toEqual({
      productId: "32-777-322", status: "priced", currency: "USD", initialMinor: 5999, finalMinor: 549, discountPercent: 91,
      meta: { title: "Hogwarts Legacy", kind: "game" },
    });
    expect(parseNeweggPage(pageOf([item({})]), us, "dlc", GAME).offers[0].meta?.kind).toBe("dlc");
  });

  it("skips marketplace sellers, marks out-of-stock items and rejects bad rows", () => {
    const parsed = parseNeweggPage(pageOf([
      item({ Seller: { SellerName: "Some Seller" } }),
      item({ Item: "9SIA0001", Seller: { SellerId: "A1B2", SellerName: null } }),
      item({ Item: "32-777-323", Instock: false }),
      item({ Item: "32-777-324", FinalPrice: 61 }),
      item({ Item: "9SIA123" }),
      { IsCombo: true, ComboCell: { ComboId: "Combo.4567" }, ItemCell: null },
    ]), us, "game", GAME);
    expect(parsed.offers.map((offer) => [offer.productId, offer.status])).toEqual([["32-777-323", "unavailable"]]);
    expect(parsed.rejected).toEqual([
      { productId: "32-777-324", reason: "inconsistent_discount" },
      { productId: "9SIA123", reason: "bad_id" },
    ]);
  });

  it("strips platform and code labels from titles", () => {
    expect(neweggTitle("Persona 5 Royal - PC [Online Game Code]")).toBe("Persona 5 Royal");
    expect(neweggTitle("Minecraft Legends Windows [Digital Code]")).toBe("Minecraft Legends Windows");
    expect(neweggTitle("Starfield Premium Edition Xbox Series X/S")).toBe("Starfield Premium Edition Xbox Series X/S");
  });

  it("fails a page without search state", () => {
    expect(() => parseNeweggPage("<html></html>", us, "game", GAME)).toThrow(/broken_newegg_no_search_state/);
  });

  it("fails a page that is not the one requested", () => {
    expect(() => parseNeweggPage(pageOf([item({})], { toolBar: [600555229] }), us, "game", GAME)).toThrow("broken_newegg_facets_600555229_expected_8000,600555229");
    expect(() => parseNeweggPage(pageOf([item({})], { toolBar: [8000, 600555228] }), us, "game", GAME)).toThrow(/_expected_8000,600555229$/);
    expect(() => parseNeweggPage(pageOf([item({})]).replace(/"Breadcrumbs":\[[^\]]*\]/, '"Breadcrumbs":[]'), us, "game", GAME))
      .toThrow("broken_newegg_department");
    // Newegg serves a page past the end as the last page: the end of a shrunken partition, or a wrong page.
    const last = pageOf([item({})], { total: 3200, page: 34 });
    expect(parseNeweggListing(last, us, neweggPageEntry(us, "game", 35))).toEqual({ offers: [], rejected: [], confirmedEmpty: true });
    expect(() => parseNeweggListing(pageOf([item({})], { total: 3298, page: 34 }), us, neweggPageEntry(us, "game", 35)))
      .toThrow("broken_newegg_page_34_expected_35");
    expect(() => parseNeweggListing(gamePage, us, neweggPageEntry(us, "dlc", 1))).toThrow(/_expected_8000,600555228$/);
  });

  it("tells an empty result list from a page whose rows were all skipped", () => {
    const combo = { IsCombo: true, ComboCell: { ComboId: "Combo.4567" }, ItemCell: null };
    const skipped = parseNeweggListing(pageOf([combo], { total: 200, page: 2 }), us, neweggPageEntry(us, "game", 2));
    expect(skipped).toEqual({ offers: [], rejected: [], confirmedEmpty: true });
    expect(() => parseNeweggListing(pageOf([], { total: 200, page: 2 }), us, neweggPageEntry(us, "game", 2))).toThrow("broken_newegg_empty_page_of_200");
    expect(parseNeweggListing(pageOf([], { total: 0 }), us, neweggPageEntry(us, "game", 1))).toEqual({ offers: [], rejected: [], confirmedEmpty: true });
  });
});

describe("Newegg responses", () => {
  it("treats challenges and redirects as blocks", () => {
    expect(classifyNewegg({ status: 200, location: null, body: gamePage })).toBe("ok");
    expect(classifyNewegg({ status: 200, location: null, body: "<html><title>Are you a human?</title></html>" })).toBe("blocked");
    expect(classifyNewegg({ status: 302, location: "/areyouahuman", body: "" })).toBe("blocked");
    expect(classifyNewegg({ status: 200, location: null, body: "<html>maintenance</html>" })).toBe("broken");
    expect(classifyNewegg({ status: 404, location: null, body: "<html>not found</html>" })).toBe("broken");
  });
});

describe("Newegg canary", () => {
  const reader = (department: string) => async (entry: PlanEntry) => (entry.key === "newegg:canary:game" ? gamePage : department);

  it("passes when the Game and department pages agree", async () => {
    expect(await neweggCanary(reader(allPage))).toMatchObject({ failures: [], storeCalls: 2 });
  });

  it("throws when the department read comes back as the Game page", async () => {
    await expect(neweggCanary(reader(gamePage))).rejects.toThrow("broken_newegg_facets_8000,600555229_expected_8000");
  });

  it("fails when a shared product's price differs", async () => {
    const changed = allPage.replace(/"UnitCost": ?([0-9.]+)/g, (_, price: string) => `"UnitCost": ${(Number(price) + 1).toFixed(2)}`);
    const result = await neweggCanary(reader(changed));
    expect(result.failures.length).toBeGreaterThanOrEqual(10);
    expect(result.failures[0]).toMatch(/: Game page \d+\/\d+, department \d+\/\d+$/);
  });
});
