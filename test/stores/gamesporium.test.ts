import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { normalizeExternalId } from "../../src/catalog/model";
import { FetchFailure, type PlanEntry } from "../../src/prices/types";
import {
  classifyGamesporium,
  gamesporiumAdapter,
  gamesporiumCanary,
} from "../../src/stores/gamesporium/adapter";
import { parseGamesporiumPage, parseGamesporiumProduct } from "../../src/stores/gamesporium/parse";
import {
  GAMESPORIUM_REGIONS,
  gamesporiumPageEntry,
  gamesporiumProductEntry,
} from "../../src/stores/gamesporium/plan";
import page1 from "../fixtures/gamesporium/page1.json";
import product from "../fixtures/gamesporium/product.json";

const de = GAMESPORIUM_REGIONS[0];

describe("gamesporium products page", () => {
  it("prices the German variant, a compare-at price as the sale's regular price", () => {
    const parsed = parseGamesporiumPage(JSON.stringify(page1), de, gamesporiumPageEntry(de));
    expect(parsed.rejected).toEqual([]);
    expect(
      parsed.offers.find((offer) => offer.productId === "edge-of-memories-deluxe-edition"),
    ).toEqual({
      productId: "edge-of-memories-deluxe-edition",
      status: "priced",
      currency: "EUR",
      initialMinor: 4499,
      finalMinor: 4049,
      discountPercent: 10,
      meta: {
        title: "Edge of Memories - Deluxe Edition",
        slug: "edge-of-memories-deluxe-edition",
        kind: "game",
      },
    });
    expect(parsed.offers.find((offer) => offer.productId === "the-tenants")).toMatchObject({
      initialMinor: 1868,
      finalMinor: 1868,
      saleEndsAt: null,
    });
    expect(parsed.offers.find((offer) => offer.productId === "graveyard-keeper-2")).toMatchObject({
      status: "unavailable",
    });
    expect(
      parsed.offers.find(
        (offer) => offer.productId === "disney-dreamlight-valley-wishblossom-ranch-edition",
      ),
    ).toMatchObject({ status: "unavailable" });
    expect(parsed.next).toEqual([]);
  });

  it("plans the next page after a full one", () => {
    const full = {
      products: Array.from({ length: 250 }, (_, n) => ({
        ...page1.products[2],
        handle: `game-${n}`,
      })),
    };
    const parsed = parseGamesporiumPage(JSON.stringify(full), de, gamesporiumPageEntry(de, 3));
    expect(parsed.next).toEqual([gamesporiumPageEntry(de, 4)]);
    expect(gamesporiumPageEntry(de, 4).url).toBe(
      "https://gamesporium.com/products.json?limit=250&page=4",
    );
  });

  it("rejects an unreadable page", () => {
    expect(parseGamesporiumPage("<html>", de, gamesporiumPageEntry(de)).rejected).toEqual([
      { productId: "gamesporium:de:page:1", reason: "unreadable products page" },
    ]);
  });
});

describe("gamesporium product read", () => {
  it("reads the German variant's cents", () => {
    expect(
      parseGamesporiumProduct(JSON.stringify(product), "edge-of-memories-deluxe-edition", de),
    ).toMatchObject({ initialMinor: 4499, finalMinor: 4049 });
  });
});

describe("gamesporium canary", () => {
  const reads =
    (productBody: unknown = product) =>
    async (entry: PlanEntry) =>
      JSON.stringify(entry.key.includes(":product:") ? productBody : page1);

  it("checks page 1 against the product reads (thin fixture aside)", async () => {
    const result = await gamesporiumCanary(reads());
    expect(result.storeCalls).toBe(3);
    expect(result.failures).toEqual([
      "only 4 priced products on page 1",
      "edge-of-memories product: answered for edge-of-memories-deluxe-edition",
    ]);
  });

  it("lets a block through so the runner backs the store off", async () => {
    const blocked = async (entry: PlanEntry) => {
      if (entry.key.includes(":product:")) throw new FetchFailure("classified_blocked_403", true);
      return JSON.stringify(page1);
    };
    await expect(gamesporiumCanary(blocked)).rejects.toThrow("classified_blocked_403");
  });
});

describe("gamesporium records", () => {
  it("rejects a product record cut short of its variants instead of marking it unavailable", () => {
    const cut = {
      ...page1,
      products: page1.products.map((item, n) =>
        n === 0 ? { ...item, variants: undefined } : item,
      ),
    };
    const parsed = parseGamesporiumPage(JSON.stringify(cut), de, gamesporiumPageEntry(de, 1));
    expect(parsed.rejected).toEqual([
      { productId: page1.products[0].handle, reason: "missing variants" },
    ]);
  });

  it("rejects a German variant that does not say whether it is available", () => {
    const cut = {
      ...page1,
      products: page1.products.map((item, n) =>
        n === 0
          ? {
              ...item,
              variants: item.variants.map((variant) =>
                variant.option1 === "DE" ? { ...variant, available: undefined } : variant,
              ),
            }
          : item,
      ),
    };
    const parsed = parseGamesporiumPage(JSON.stringify(cut), de, gamesporiumPageEntry(de, 1));
    expect(parsed.rejected).toEqual([
      { productId: page1.products[0].handle, reason: "unreadable availability" },
    ]);
  });

  it("rejects records it cannot fully read instead of concluding unavailable or regular price", () => {
    const first = page1.products[0];
    const withVariant = (change: (variant: (typeof first.variants)[number]) => object) => ({
      ...page1,
      products: page1.products.map((item, n) =>
        n === 0
          ? {
              ...item,
              variants: item.variants.map((variant) =>
                variant.option1 === "DE" ? change(variant) : variant,
              ),
            }
          : item,
      ),
    });
    const parse = (body: object) =>
      parseGamesporiumPage(JSON.stringify(body), de, gamesporiumPageEntry(de, 1)).rejected;
    expect(parse(withVariant((variant) => ({ ...variant, option1: undefined })))).toEqual([
      { productId: first.handle, reason: "unreadable variant" },
    ]);
    expect(parse(withVariant((variant) => ({ ...variant, compare_at_price: "44,99" })))).toEqual([
      { productId: first.handle, reason: "unreadable compare-at price" },
    ]);
    expect(parse({ products: [null] })).toEqual([
      { productId: "gamesporium:de:page:1", reason: "unreadable product record" },
    ]);
  });

  it("keeps a handle with symbols, up to Shopify's 255 characters, as its catalog id", () => {
    expect(normalizeExternalId("gamesporium", "a".repeat(255))).toBe("a".repeat(255));
    expect(normalizeExternalId("gamesporium", "a".repeat(256))).toBeNull();
    expect(normalizeExternalId("gamesporium", "darkest-dungeon®-the-crimson-court")).toBe(
      "darkest-dungeon®-the-crimson-court",
    );
    expect(normalizeExternalId("gamesporium", "a b")).toBeNull();
    expect(normalizeExternalId("gog", "darkest-dungeon®")).toBeNull();
  });
});

describe("gamesporium adapter", () => {
  it("classifies Cloudflare's challenge as a block and JSON as ok", () => {
    expect(
      classifyGamesporium({ status: 403, location: null, body: "<title>Just a moment...</title>" }),
    ).toBe("blocked");
    expect(
      classifyGamesporium({
        status: 200,
        location: null,
        body: "<html><title>Just a moment...</title>",
      }),
    ).toBe("blocked");
    expect(classifyGamesporium({ status: 200, location: null, body: '{"products":[]}' })).toBe(
      "ok",
    );
    expect(classifyGamesporium({ status: 404, location: null, body: "" })).toBe("broken");
    expect(
      classifyGamesporium({ status: 200, location: null, body: "<html>maintenance</html>" }),
    ).toBe("broken");
  });

  it("is registered as a home-line store", () => {
    expect(adapterFor("gamesporium")).toBe(gamesporiumAdapter);
    expect(gamesporiumAdapter.fetchStep).toBe("home_proxy");
    expect(gamesporiumAdapter.productUrl("the-tenants", "de")).toBe(
      "https://gamesporium.com/products/the-tenants",
    );
    expect(gamesporiumProductEntry(de, "the-tenants").url).toBe(
      "https://gamesporium.com/products/the-tenants.js",
    );
    expect(gamesporiumAdapter.productIdPattern.test("darkest-dungeon®-the-crimson-court")).toBe(
      true,
    );
    expect(gamesporiumAdapter.productIdPattern.test("a/b")).toBe(false);
    expect(gamesporiumAdapter.productUrl("darkest-dungeon®-the-crimson-court", "de")).toBe(
      "https://gamesporium.com/products/darkest-dungeon%C2%AE-the-crimson-court",
    );
  });
});
