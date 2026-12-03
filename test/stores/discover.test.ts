import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry } from "../../src/prices/types";
import { discoverAdapter, discoverCanary } from "../../src/stores/discover/adapter";
import { parseDiscoverListing, parseDiscoverProduct } from "../../src/stores/discover/parse";
import { DISCOVER_REGIONS, discoverListingEntry, discoverProductEntry } from "../../src/stores/discover/plan";
import page0 from "../fixtures/discover/page0-de.json";
import product from "../fixtures/discover/product-de.json";

const de = DISCOVER_REGIONS[0];
const SALE_ID = "brazilian-drug-dealer-3-i-opened-a-portal-to-hell-in-the-favela-trying-to-revive-mit-aia-i-need-to-close-it";
const SALE_ENDS = Date.parse("2026-12-03T20:59:00Z");

describe("discover listing", () => {
  it("prices items in EUR hundredths with the sale end, carries the IGDB id, and plans the other pages", () => {
    const parsed = parseDiscoverListing(JSON.stringify(page0), de, discoverListingEntry(de), SALE_ENDS - 1);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.total).toBe(823);
    expect(parsed.offers.find((offer) => offer.productId === SALE_ID)).toMatchObject({
      status: "priced",
      currency: "EUR",
      initialMinor: 499,
      finalMinor: 349,
      discountPercent: 30,
      saleEndsAt: SALE_ENDS,
      meta: { igdbId: "317175", slug: SALE_ID },
    });
    expect(parsed.offers.find((offer) => offer.productId === "mad-metal")).toMatchObject({ initialMinor: 1399, finalMinor: 1399, saleEndsAt: null });
    expect(parsed.offers.find((offer) => offer.productId === "solarpunk")).toMatchObject({ status: "unavailable" });
    expect(parsed.next?.map((entry) => entry.key)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((page) => `discover:de:page:${page}`));
    expect(discoverListingEntry(de, 3).init?.headers).toEqual({ "X-User-Region": "DE", "X-User-Currency": "EUR" });
  });

  it("plans no pages from a later page, and rejects a converted currency", () => {
    const converted = { ...page0, content: [{ ...page0.content[2], pricing: { ...page0.content[2].pricing, currency: "USD" } }] };
    const parsed = parseDiscoverListing(JSON.stringify(converted), de, discoverListingEntry(de, 4), SALE_ENDS - 1);
    expect(parsed.next).toEqual([]);
    expect(parsed.rejected).toEqual([{ productId: "mad-metal", reason: "currency USD for EUR" }]);
  });

  it("plans pages from the product count when the page count is missing", () => {
    const withoutPages = { ...page0, totalPages: undefined };
    const parsed = parseDiscoverListing(JSON.stringify(withoutPages), de, discoverListingEntry(de), SALE_ENDS - 1);
    expect(parsed.next).toHaveLength(8);
  });

  it("rejects an unreadable page", () => {
    expect(parseDiscoverListing("{}", de, discoverListingEntry(de), 0).rejected).toEqual([{ productId: "discover:de:page:0", reason: "unreadable listing page" }]);
  });
});

describe("discover product", () => {
  it("reads the price of the SKU sold in the region's country", () => {
    expect(parseDiscoverProduct(JSON.stringify(product), SALE_ID, de, SALE_ENDS - 1)).toMatchObject({ initialMinor: 499, finalMinor: 349, saleEndsAt: SALE_ENDS });
    expect(parseDiscoverProduct(JSON.stringify({ sellableProductDetail: { skus: [] } }), SALE_ID, de, 0)).toBe("no SKU for DE");
  });
});

describe("discover canary", () => {
  const reads = (productBody: unknown = product) => async (entry: PlanEntry) =>
    JSON.stringify(entry.key.includes(":product:") ? productBody : page0);

  it("checks the listing against the product reads of its discounted products", async () => {
    const result = await discoverCanary(reads(), SALE_ENDS - 1);
    expect(result.storeCalls).toBe(4);
    // Only the first sample shares the fixture's product body; the trimmed page is thin.
    expect(result.failures).toEqual([
      "only 5 priced products on page 0",
      "okko-the-exiled: listing 1349/1499, product 349/499",
      "mad-metal: listing 1399/1399, product 349/499",
    ]);
  });

  it("keeps a sale the store still charges after its stated end, with the end left unknown", () => {
    const parsed = parseDiscoverListing(JSON.stringify(page0), de, discoverListingEntry(de), SALE_ENDS);
    const offer = parsed.offers.find((candidate) => candidate.productId === SALE_ID);
    expect(offer).toMatchObject({ finalMinor: 349, initialMinor: 499 });
    expect(offer).not.toHaveProperty("saleEndsAt");
  });
});

describe("discover adapter", () => {
  it("is registered, links by IGDB id and title, and reads the product by its slug", () => {
    expect(adapterFor("discover")).toBe(discoverAdapter);
    expect(discoverAdapter.productUrl("mad-metal", "de")).toBe("https://www.discover.games/games/mad-metal/");
    expect(discoverAdapter.catalogHint!("mad-metal", { title: "Mad Metal", igdbId: "322460" }, null)).toEqual({ productId: "mad-metal", igdbId: "322460", title: "Mad Metal" });
    expect(discoverProductEntry(de, "mad-metal").url).toBe("https://player-api.whalepass.gg/game-prospects/mad-metal");
  });
});
