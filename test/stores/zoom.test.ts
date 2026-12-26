import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry } from "../../src/prices/types";
import { zoomAdapter, zoomCanary } from "../../src/stores/zoom/adapter";
import { parseZoomList, zoomOffer } from "../../src/stores/zoom/parse";
import { ZOOM_LISTS, ZOOM_REGIONS, zoomListEntry } from "../../src/stores/zoom/plan";
import product from "../fixtures/zoom/product.json";
import saleList from "../fixtures/zoom/sale_twelfth.json";

const us = ZOOM_REGIONS[0];

describe("zoom lists", () => {
  it("prices every card once, however the page nests its sections", () => {
    const parsed = parseZoomList(JSON.stringify(saleList), us, zoomListEntry(us, "sale_twelfth"));
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(8);
    expect(new Set(parsed.offers.map((offer) => offer.productId))).toEqual(
      new Set(saleList.flatMap((section) => section.products.map((card) => card.slug))),
    );
    expect(parsed.offers[0]).toEqual({
      productId: "duke-nukem-3d-atomic-edition",
      status: "priced",
      currency: "USD",
      initialMinor: 599,
      finalMinor: 599,
      discountPercent: 0,
      saleEndsAt: null,
      meta: { title: saleList[0].products[0].name, slug: "duke-nukem-3d-atomic-edition" },
    });

    const [duke, manhattan] = saleList[0].products;
    const [vampyre] = saleList[1].products;
    const home = { featured: [duke, manhattan], sale: { products: [duke, vampyre] } };
    const nested = parseZoomList(JSON.stringify(home), us, zoomListEntry(us, "home"));
    expect(nested.offers.map((offer) => offer.productId).sort()).toEqual(
      [duke.slug, manhattan.slug, vampyre.slug].sort(),
    );
  });

  it("reads a sale, free and unsellable products, and rejects a card without a price", () => {
    const card = saleList[0].products[0];
    expect(zoomOffer({ ...card, onsale: true, sale_price: 1.49 }, us)).toMatchObject({
      initialMinor: 599,
      finalMinor: 149,
      discountPercent: 75,
    });
    expect(zoomOffer({ ...card, free: true, price: 0 }, us)).toMatchObject({ status: "no_price" });
    expect(zoomOffer({ ...card, sales_allowed: false }, us)).toMatchObject({
      status: "unavailable",
    });
    expect(zoomOffer({ ...card, price: null }, us)).toBe("missing price");
    expect(zoomOffer({ ...card, onsale: true, sale_price: 0 }, us)).toBe("missing sale price");
  });

  it("plans every list each sweep", () => {
    expect(zoomAdapter.listingPlan(us).map((entry) => entry.url)).toEqual(
      ZOOM_LISTS.map((list) => `https://www.zoom-platform.com/public/${list}`),
    );
  });
});

describe("zoom records", () => {
  it("rejects an error object answered for a list instead of reading it as an empty list", () => {
    const entry = zoomListEntry(us, "sale_twelfth");
    expect(parseZoomList(JSON.stringify({ error: "not found" }), us, entry).rejected).toEqual([
      { productId: entry.key, reason: "list without products" },
    ]);
    // The home list is an object of sections, not an array.
    expect(
      parseZoomList(JSON.stringify({ featured: saleList }), us, zoomListEntry(us, "home")).offers
        .length,
    ).toBeGreaterThan(0);
  });

  it("rejects a card whose sale flag is not a boolean instead of pricing it at the regular price", () => {
    expect(zoomOffer({ ...product.product, onsale: null, sale_price: 1.49 }, us)).toBe(
      "unreadable sale flag",
    );
    const noFlag = { ...product.product, onsale: undefined };
    const parsed = parseZoomList(
      JSON.stringify([{ title: "x", products: [noFlag] }]),
      us,
      zoomListEntry(us, "sale"),
    );
    expect(parsed.rejected).toEqual([{ productId: noFlag.slug, reason: "unreadable sale flag" }]);
  });
});

describe("zoom canary", () => {
  const reads =
    (productBody: unknown = product) =>
    async (entry: PlanEntry) =>
      JSON.stringify(entry.key.includes(":product:") ? productBody : saleList);

  it("checks the sale list against product reads (thin fixture aside)", async () => {
    const result = await zoomCanary(reads());
    expect(result.storeCalls).toBe(3);
    expect(result.failures).toEqual([
      "only 8 priced products on sale_twelfth",
      "duke-nukem-manhattan-project product: answered for duke-nukem-3d-atomic-edition",
    ]);
  });

  it("fails when a product's own price disagrees with its card", async () => {
    const result = await zoomCanary(reads({ product: { ...product.product, price: 6.99 } }));
    expect(result.failures).toContain(
      "duke-nukem-3d-atomic-edition: card 599/599, product 699/699",
    );
  });
});

describe("zoom adapter", () => {
  it("is registered", () => {
    expect(adapterFor("zoom")).toBe(zoomAdapter);
    expect(zoomAdapter.productUrl("duke-nukem-2", "us")).toBe(
      "https://www.zoom-platform.com/product/duke-nukem-2",
    );
  });
});
