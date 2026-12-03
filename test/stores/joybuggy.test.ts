import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry, type PricedOffer } from "../../src/prices/types";
import { joyBuggyCanary } from "../../src/stores/joybuggy/adapter";
import { parseJoyBuggyListing, parseJoyBuggyPage } from "../../src/stores/joybuggy/parse";
import { JOYBUGGY_REGIONS, joyBuggyPageEntry, joyBuggyProductUrl } from "../../src/stores/joybuggy/plan";
import detail from "../fixtures/joybuggy/detail_probe.json";
import page1 from "../fixtures/joybuggy/page1.json";

const [us] = JOYBUGGY_REGIONS;
const body = (fixture: unknown) => JSON.stringify(fixture);
const row = (fields: Record<string, unknown>) => ({
  _id: "6a752191fed33f4e18c89a44", productId: "6a75218efed33f4e18c89a43", title: "3SwitcheD", slug: "3switched", editionName: null,
  price: 9.99, salePrice: 2.0, saleEndDate: "2026-12-04T23:59:59", isSaleActive: true, isActive: true, ...fields,
});

describe("JoyBuggy plan", () => {
  it("pages the catalog with skip and limit", () => {
    expect(joyBuggyPageEntry(us, 3)).toEqual({
      key: "joybuggy:us:page:3",
      url: "https://joybuggy.com/api/v1/product/products?skip=400&limit=200",
    });
    expect(adapterFor("joybuggy")?.regions).toEqual([{ code: "us", currency: "USD" }]);
  });

  it("links the product page by slug, else the store", () => {
    expect(joyBuggyProductUrl("6a75218efed33f4e18c89a43", "us", "a.i.l.a")).toBe("https://joybuggy.com/a.i.l.a");
    expect(joyBuggyProductUrl("6a75218efed33f4e18c89a43", "us", "../x")).toBe("https://joybuggy.com/");
    expect(joyBuggyProductUrl("6a75218efed33f4e18c89a43", "us")).toBe("https://joybuggy.com/");
  });
});

describe("JoyBuggy parse", () => {
  it("prices a live page in USD with sales and no rejects", () => {
    const parsed = parseJoyBuggyPage(body(page1), us);
    expect(parsed.count).toBe(200);
    expect(parsed.rejected).toEqual([]);
    const priced = parsed.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
    expect(priced).toHaveLength(200);
    expect(priced.some((offer) => offer.finalMinor < offer.initialMinor)).toBe(true);
  });

  it("reads the sale price only while the sale is active, without a sale end", () => {
    const [onSale, scheduled] = parseJoyBuggyPage(body([
      row({}),
      row({ productId: "6a754be11f4c8a60550ec67e", title: "007 First Light Deluxe Edition", slug: "007-first-light", salePrice: null, isSaleActive: false }),
    ]), us).offers;
    expect(onSale).toEqual({
      productId: "6a75218efed33f4e18c89a43", status: "priced", currency: "USD", initialMinor: 999, finalMinor: 200,
      discountPercent: 80, meta: { title: "3SwitcheD", kind: "game", slug: "3switched" },
    });
    expect(scheduled).toMatchObject({ initialMinor: 999, finalMinor: 999, meta: { kind: "edition", edition: "Deluxe Edition" } });
  });

  it("marks inactive products and rejects bad rows", () => {
    const parsed = parseJoyBuggyPage(body([
      row({ isActive: false }),
      row({ productId: "6a75218efed33f4e18c89a44", price: 0 }),
      row({ productId: "6a75218efed33f4e18c89a45", salePrice: 12 }),
      row({ productId: "nope" }),
      row({}),
    ]), us);
    expect(parsed.offers.map((offer) => offer.status)).toEqual(["unavailable"]);
    expect(parsed.rejected).toEqual([
      { productId: "6a75218efed33f4e18c89a44", reason: "bad_price" },
      { productId: "6a75218efed33f4e18c89a45", reason: "inconsistent_discount" },
      { productId: "nope", reason: "bad_id" },
    ]);
  });

  it("chains the next page until one comes back empty and fails on a non-list body", () => {
    const first = joyBuggyPageEntry(us, 1);
    expect(parseJoyBuggyListing(body(page1), us, first).next).toEqual([joyBuggyPageEntry(us, 2)]);
    expect(parseJoyBuggyListing(body([row({})]), us, first).next).toEqual([joyBuggyPageEntry(us, 2)]);
    expect(parseJoyBuggyListing("[]", us, joyBuggyPageEntry(us, 24))).toEqual({ offers: [], rejected: [] });
    expect(() => parseJoyBuggyListing("{\"error\":1}", us, first)).toThrow(FetchFailure);
  });
});

describe("JoyBuggy canary", () => {
  const reader = (detailBody: string) => async (entry: PlanEntry) =>
    entry.key === "joybuggy:canary:page" ? body(page1) : detailBody;

  it("passes when the product endpoint shows the listing's sale", async () => {
    expect(await joyBuggyCanary(reader(body(detail)))).toMatchObject({ failures: [], storeCalls: 2 });
  });

  it("fails when the product endpoint disagrees", async () => {
    const changed = { ...detail, platforms: detail.platforms.map((platform) => ({ ...platform, salePrice: 41 })) };
    const result = await joyBuggyCanary(reader(body(changed)));
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^6a75505f1241800f947b7410: listing 7999\/4000/);
  });
});
