import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry } from "../../src/prices/types";
import {
  classifyDiscover,
  discoverAdapter,
  discoverCanary,
} from "../../src/stores/discover/adapter";
import { parseDiscoverDetail, parseDiscoverListing } from "../../src/stores/discover/parse";
import {
  DISCOVER_REGIONS,
  discoverListingEntry,
  discoverProductEntry,
} from "../../src/stores/discover/plan";
import page0 from "../fixtures/discover/page0-de.json";
import product from "../fixtures/discover/product-de.json";

const de = DISCOVER_REGIONS[0];
const SALE_ID =
  "brazilian-drug-dealer-3-i-opened-a-portal-to-hell-in-the-favela-trying-to-revive-mit-aia-i-need-to-close-it";
const SALE_ENDS = Date.parse("2026-12-03T20:59:00Z");
const sale = page0.content[0];
const saleEntry = discoverProductEntry(de, SALE_ID, sale.productId);

describe("discover listing", () => {
  it("reads cards as change signals (discount and its end, no amounts), carries the IGDB id, and plans the other pages", () => {
    const parsed = parseDiscoverListing(
      JSON.stringify(page0),
      de,
      discoverListingEntry(de),
      SALE_ENDS - 1,
    );
    expect(parsed.rejected).toEqual([]);
    expect(parsed.total).toBe(823);
    expect(parsed.offers.find((offer) => offer.productId === SALE_ID)).toMatchObject({
      status: "priced",
      currency: "EUR",
      initialMinor: 0,
      finalMinor: 0,
      discountPercent: 30,
      saleEndsAt: SALE_ENDS,
      meta: { igdbId: "317175", slug: SALE_ID, productUuid: sale.productId },
    });
    expect(parsed.offers.find((offer) => offer.productId === "mad-metal")).toMatchObject({
      discountPercent: 0,
      saleEndsAt: null,
    });
    expect(parsed.offers.find((offer) => offer.productId === "solarpunk")).toMatchObject({
      status: "unavailable",
    });
    expect(parsed.next?.map((entry) => entry.key)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((page) => `discover:de:page:${page}`),
    );
    expect(discoverListingEntry(de, 3).init?.headers).toEqual({
      "X-User-Region": "DE",
      "X-User-Currency": "EUR",
    });
  });

  it("plans no pages from a later page, and rejects a converted currency", () => {
    const converted = {
      ...page0,
      content: [{ ...page0.content[2], pricing: { ...page0.content[2].pricing, currency: "USD" } }],
    };
    const parsed = parseDiscoverListing(
      JSON.stringify(converted),
      de,
      discoverListingEntry(de, 4),
      SALE_ENDS - 1,
    );
    expect(parsed.next).toEqual([]);
    expect(parsed.rejected).toEqual([{ productId: "mad-metal", reason: "currency USD for EUR" }]);
  });

  it("plans pages from the product count at the page size the server served when the page count is missing", () => {
    const withoutPages = { ...page0, totalPages: undefined };
    expect(
      parseDiscoverListing(
        JSON.stringify(withoutPages),
        de,
        discoverListingEntry(de),
        SALE_ENDS - 1,
      ).next,
    ).toHaveLength(8);
    const smaller = { ...withoutPages, size: 60 };
    expect(
      parseDiscoverListing(JSON.stringify(smaller), de, discoverListingEntry(de), SALE_ENDS - 1)
        .next,
    ).toHaveLength(13);
  });

  it.each([
    { totalElements: 4, keys: ["discover:de:page:1"] },
    { totalElements: 5, keys: ["discover:de:page:1", "discover:de:page:2"] },
  ])(
    "uses the returned card count to plan $totalElements products without size or totalPages",
    ({ totalElements, keys }) => {
      const body = JSON.stringify({ content: page0.content.slice(0, 2), totalElements });
      const parsed = parseDiscoverListing(body, de, discoverListingEntry(de), SALE_ENDS - 1);
      expect(parsed.next?.map((entry) => entry.key)).toEqual(keys);
    },
  );

  it("rejects an unreadable page", () => {
    expect(parseDiscoverListing("{}", de, discoverListingEntry(de), 0).rejected).toEqual([
      { productId: "discover:de:page:0", reason: "unreadable listing page" },
    ]);
  });

  it("rejects a listing card without a product UUID even if it is out of stock", () => {
    const body = JSON.stringify({
      ...page0,
      content: [{ ...sale, productId: undefined, isOutOfStock: true }],
    });
    const parsed = parseDiscoverListing(body, de, discoverListingEntry(de), SALE_ENDS - 1);
    expect(parsed.offers).toEqual([]);
    expect(parsed.rejected).toEqual([
      { productId: SALE_ID, reason: "listing item without a product UUID" },
    ]);
  });
});

describe("discover product", () => {
  it("reads the price of the SKU sold in the region's country", () => {
    const noGermanSku = { sellableProductDetail: { ...product.sellableProductDetail, skus: [] } };
    expect(parseDiscoverDetail(JSON.stringify(noGermanSku), de, saleEntry, 0)).toMatchObject({
      offers: [],
      rejected: [{ productId: SALE_ID, reason: "no SKU for DE" }],
    });
  });

  it("is the written price of a product read, or unavailable when out of stock", () => {
    expect(
      parseDiscoverDetail(JSON.stringify(product), de, saleEntry, SALE_ENDS - 1),
    ).toMatchObject({
      offers: [
        {
          productId: SALE_ID,
          initialMinor: 499,
          finalMinor: 349,
          saleEndsAt: SALE_ENDS,
          meta: { slug: SALE_ID },
        },
      ],
      rejected: [],
    });
    const gone = {
      sellableProductDetail: { ...product.sellableProductDetail, isOutOfStock: true },
    };
    expect(parseDiscoverDetail(JSON.stringify(gone), de, saleEntry, 0).offers).toEqual([
      { productId: SALE_ID, status: "unavailable", meta: { slug: SALE_ID } },
    ]);
    expect(() => parseDiscoverDetail("{}", de, saleEntry, 0)).toThrow(
      expect.objectContaining({ signal: "broken_discover_detail_identity_missing" }),
    );
  });
});

describe("discover canary", () => {
  const reads =
    (productBody: unknown = product) =>
    async (entry: PlanEntry) =>
      JSON.stringify(entry.key.includes(":product:") ? productBody : page0);

  it("checks each sampled card's discount and its end against the product's German SKU", async () => {
    const result = await discoverCanary(reads(), SALE_ENDS - 1);
    expect(result.storeCalls).toBe(4);
    expect(result.failures).toEqual([
      "only 5 priced products on page 0",
      "823 products listed but only 54 planned",
      "okko-the-exiled product: broken_discover_detail_identity_mismatch",
      "mad-metal product: broken_discover_detail_identity_mismatch",
    ]);
  });

  it("passes whatever amounts the card shows: they come from the reader's IP country", async () => {
    const converted = { ...sale, pricing: { ...sale.pricing, price: 461, finalPrice: 322 } };
    const page = { ...page0, content: [converted], totalElements: 1, totalPages: 1 };
    const result = await discoverCanary(
      async (entry) => JSON.stringify(entry.key.includes(":product:") ? product : page),
      SALE_ENDS - 1,
    );
    expect(result.failures).toEqual(["only 1 products listed", "only 1 priced products on page 0"]);
    expect(result.storeCalls).toBe(2);
  });

  it("fails a detail with the same discount and sale end but a different product UUID", async () => {
    const cards = Array.from({ length: 49 }, (_, n) => ({
      ...sale,
      alias: `game-${n}`,
      productId: `12345678-0000-4000-8000-${String(n).padStart(12, "0")}`,
    }));
    const page = {
      ...page0,
      content: [sale, ...cards],
      totalElements: 300,
      totalPages: 6,
      size: 50,
    };
    const canary = async (wrongIdentity: boolean) => {
      let calls = 0;
      const result = await discoverCanary(async ({ key }) => {
        calls += 1;
        if (key === discoverListingEntry(de).key) return JSON.stringify(page);
        const card = page.content.find(({ alias }) => key.endsWith(`:product:${alias}`))!;
        const productId =
          card.alias === SALE_ID && wrongIdentity ? cards[0].productId : card.productId;
        return JSON.stringify({
          sellableProductDetail: { ...product.sellableProductDetail, productId },
        });
      }, SALE_ENDS - 1);
      expect(calls).toBe(4);
      return result;
    };
    expect(await canary(false)).toMatchObject({ failures: [], storeCalls: 4 });
    expect(await canary(true)).toMatchObject({
      failures: [`${SALE_ID} product: broken_discover_detail_identity_mismatch`],
      storeCalls: 4,
    });
  });

  it("fails a product the sweep would write as unavailable, and reads a 100% promotion", async () => {
    const page = { ...page0, content: [sale], totalElements: 1, totalPages: 1 };
    const gone = {
      sellableProductDetail: { ...product.sellableProductDetail, isOutOfStock: true },
    };
    const result = await discoverCanary(
      async (entry) => JSON.stringify(entry.key.includes(":product:") ? gone : page),
      SALE_ENDS - 1,
    );
    expect(result.failures).toContain(`${SALE_ID}: product unavailable, card priced`);
    const free = {
      ...page0,
      content: [{ ...sale, pricing: { ...sale.pricing, discount: 100.0, finalPrice: 0 } }],
    };
    const parsed = parseDiscoverListing(
      JSON.stringify(free),
      de,
      discoverListingEntry(de, 1),
      SALE_ENDS - 1,
    );
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers[0]).toMatchObject({ discountPercent: 100, saleEndsAt: SALE_ENDS });
  });

  it("reads a promotion the listing still shows after its end as no sale, as the SKU does", () => {
    const parsed = parseDiscoverListing(
      JSON.stringify(page0),
      de,
      discoverListingEntry(de),
      SALE_ENDS,
    );
    expect(parsed.offers.find((candidate) => candidate.productId === SALE_ID)).toMatchObject({
      discountPercent: 0,
      saleEndsAt: null,
    });
  });
});

describe("discover responses", () => {
  const gone = '{"status":404,"message":"No value present"}';
  const answer = (status: number, body: string) =>
    classifyDiscover({ status, location: null, body });

  it("reads the API's not-found answer, which validates no product and fails a listing page as broken", () => {
    expect(answer(404, gone)).toBe("ok");
    expect(discoverAdapter.parseDetail!(gone, de, saleEntry, 0)).toEqual({
      offers: [],
      rejected: [{ productId: SALE_ID, reason: "unreadable product" }],
    });
    expect(() => parseDiscoverListing(gone, de, discoverListingEntry(de), 0)).toThrow(
      expect.objectContaining({ signal: "broken_404", blocked: false }),
    );
  });

  it("keeps the shared rules for every other answer", () => {
    expect(answer(404, "<html>Not found</html>")).toBe("broken");
    expect(answer(404, '{"status":404,"message":"Something else"}')).toBe("broken");
    expect(answer(429, gone)).toBe("blocked");
    expect(answer(200, "{}")).toBe("ok");
  });
});

describe("discover adapter", () => {
  it("is registered, links by IGDB id and title, and reads the product by its slug", () => {
    expect(adapterFor("discover")).toBe(discoverAdapter);
    expect(discoverAdapter.productUrl("mad-metal", "de")).toBe(
      "https://www.discover.games/games/mad-metal/",
    );
    expect(
      discoverAdapter.catalogHint!("mad-metal", { title: "Mad Metal", igdbId: "322460" }, null),
    ).toEqual({ productId: "mad-metal", igdbId: "322460", title: "Mad Metal" });
    const uuid = page0.content[2].productId;
    expect(discoverProductEntry(de, "mad-metal", uuid).url).toBe(
      "https://player-api.whalepass.gg/game-prospects/mad-metal",
    );
    expect(discoverAdapter.listingIsSignalOnly).toBe(true);
    expect(discoverAdapter.signalRevalidateAfterMs).toBe(2 * 24 * 3_600_000);
    expect(
      discoverAdapter.detailRequest!("mad-metal", de, { productUuid: uuid }).key.startsWith(
        discoverAdapter.detailKeyPrefix!,
      ),
    ).toBe(true);
  });
});
