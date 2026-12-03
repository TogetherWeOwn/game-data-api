import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry, type PricedOffer } from "../../src/prices/types";
import { classifyNuuvem, nuuvemAdapter, nuuvemCanary } from "../../src/stores/nuuvem/adapter";
import { lastPage, parseCards, publishers } from "../../src/stores/nuuvem/parse";
import { CHAINS, NUUVEM_REGIONS, entryKind, listingEntry, nuuvemProductUrl } from "../../src/stores/nuuvem/plan";
import catalog from "../fixtures/nuuvem/br_catalog_p1.html?raw";
import promo from "../fixtures/nuuvem/br_promo_p1.html?raw";
import publisher2k from "../fixtures/nuuvem/br_publisher_2k_p1.html?raw";
import segaUs from "../fixtures/nuuvem/us_publisher_sega_p1.html?raw";

// Live home-line pages from 2026-12-03, cut down to each card's article tag, price attributes and
// cart product data, plus the pagination links and the publisher filter.

const br = NUUVEM_REGIONS[0];
const us = NUUVEM_REGIONS[1];
const parse = (body: string, entry: PlanEntry, region = br) => nuuvemAdapter.parseListing(body, region, entry);
const priced = (offers: readonly unknown[]) => offers.filter((offer): offer is PricedOffer => (offer as PricedOffer).status === "priced");

describe("nuuvem plan", () => {
  it("starts the full sweep at the catalog and the HOT sweep at the promo listing", () => {
    expect(nuuvemAdapter.listingPlan(br)).toEqual([{ key: "nuuvem:br:full:index:p1", url: "https://www.nuuvem.com/br-en/catalog" }]);
    expect(nuuvemAdapter.hotListingPlan!(us)).toEqual([{ key: "nuuvem:us:hot:promo:p1", url: "https://www.nuuvem.com/us-en/catalog/price/promo" }]);
  });

  it("round-trips listing keys, with filters in the store's own URL order", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k", platform: "pc" }, 4);
    expect(entry).toEqual({ key: "nuuvem:br:full:pub:2k:pc:p4", url: "https://www.nuuvem.com/br-en/catalog/platforms/pc/publishers/2k/page/4" });
    expect(entryKind(entry.key)).toEqual({ region: "br", sweep: "full", listing: { kind: "publisher", publisher: "2k", platform: "pc" }, page: 4 });
    expect(() => entryKind("nuuvem:br:full:pub:2k:ps9:p1")).toThrow();
    expect(() => entryKind("nuuvem:br:full:pub:2k:p31x")).toThrow();
  });

  it("links games and bundles at their own paths", () => {
    expect(nuuvemProductUrl("br", "bioshock-the-collection")).toBe("https://www.nuuvem.com/br-en/item/bioshock-the-collection");
    expect(nuuvemProductUrl("us", "bundle/some-bundle")).toBe("https://www.nuuvem.com/us-en/bundle/some-bundle");
  });
});

describe("nuuvem parse", () => {
  it("reads exact minor-unit prices and sale ends from the promo listing, and plans its 30 pages", () => {
    const entry = nuuvemAdapter.hotListingPlan!(br)[0];
    const parsed = parse(promo, entry);
    expect(parsed.rejected).toEqual([]);
    expect(priced(parsed.offers)).toHaveLength(20);
    expect(parsed.offers[0]).toMatchObject({
      productId: "563ba53769702d0c6b004c3d",
      status: "priced",
      currency: "BRL",
      initialMinor: 5599,
      finalMinor: 839,
      discountPercent: 85,
      saleEndsAt: Date.parse("2026-12-04T23:59:59.000-03:00"),
      meta: { kind: "game", slug: "darksiders-ii-deathinitive-edition", title: "Darksiders II: Deathinitive Edition" },
    });
    expect(lastPage(promo, entry)).toBe(205);
    expect(parsed.next!.map((next) => next.key)).toEqual(Array.from({ length: 29 }, (_, index) => `nuuvem:br:hot:promo:p${index + 2}`));
  });

  it("starts publisher chains from the catalog, skipping gift cards and leaving its own pages to them", () => {
    const parsed = parse(catalog, nuuvemAdapter.listingPlan(br)[0]);
    expect(parsed.offers.map((offer) => offer.productId)).toHaveLength(3);
    expect(parsed.rejected).toEqual([]);
    expect(publishers(catalog)).toHaveLength(637);
    expect(parsed.next!.map((next) => next.key)).toEqual(
      publishers(catalog).slice(0, CHAINS).map((publisher) => `nuuvem:br:full:pub:${publisher}:p1`),
    );
  });

  it("pages a publisher and continues its chain CHAINS publishers on", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1);
    const parsed = parse(publisher2k, entry);
    const all = publishers(publisher2k);
    expect(parsed.next!.map((next) => next.key)).toEqual([
      ...[2, 3, 4, 5].map((page) => `nuuvem:br:full:pub:2k:p${page}`),
      `nuuvem:br:full:pub:${all[all.indexOf("2k") + CHAINS]}:p1`,
    ]);
    // HOT reads of a publisher (none are planned) and later pages never chain.
    expect(parse(publisher2k, { ...entry, key: "nuuvem:br:full:pub:2k:p2", url: `${entry.url}/page/2` }).next).toEqual([]);
  });

  it("splits a publisher past 30 pages by platform, and flags a platform past 30", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1);
    const deep = publisher2k.replace('href="/br-en/catalog/publishers/2k/page/5"', 'href="/br-en/catalog/publishers/2k/page/45"');
    expect(parse(deep, entry).next!.slice(0, 5).map((next) => next.key)).toEqual(
      ["pc", "xbox", "playstation", "nintendo", "mobile"].map((platform) => `nuuvem:br:full:pub:2k:${platform}:p1`),
    );
    const pcEntry = listingEntry(br, "full", { kind: "publisher", publisher: "2k", platform: "pc" }, 1);
    const pcDeep = deep.replaceAll("/br-en/catalog/publishers/2k/page/", "/br-en/catalog/platforms/pc/publishers/2k/page/");
    const pc = parse(pcDeep, pcEntry);
    expect(pc.rejected).toEqual([{ productId: pcEntry.key, reason: "over_cap_15_pages_unreachable" }]);
    expect(pc.next).toHaveLength(29);
  });

  it("marks an unavailable card and rejects one in another currency or with a broken price", () => {
    const parsed = parse(segaUs, listingEntry(us, "full", { kind: "publisher", publisher: "sega" }, 1), us);
    expect(parsed.offers).toEqual([expect.objectContaining({ productId: "56c611bff372802d5f007905", status: "unavailable" })]);
    expect(parseCards(promo, us).rejected[0]).toEqual({ productId: "563ba53769702d0c6b004c3d", reason: "currency_mismatch" });
    // Whole units that disagree with the minor-unit amount.
    const broken = promo.replace("&quot;iv&quot;:8,", "&quot;iv&quot;:9,");
    expect(parseCards(broken, br).rejected).toEqual([{ productId: "563ba53769702d0c6b004c3d", reason: "unreadable_price" }]);
  });

  it("fails on a page without the region's store links, or a later or promo page without products", () => {
    expect(() => parse("<html><body></body></html>", nuuvemAdapter.listingPlan(br)[0])).toThrow(/region's store links/);
    const bare = '<html><body><a href="/br-en/catalog">Catalog</a></body></html>';
    expect(() => parse(bare, listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 2))).toThrow(FetchFailure);
    expect(() => parse(bare, listingEntry(br, "hot", { kind: "promo" }, 1))).toThrow(/promo page 1 without products/);
    expect(parse(bare, listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1)).offers).toEqual([]);
  });
});

describe("nuuvem registration and canary", () => {
  it("is registered as a store-linked home-line scrape", () => {
    expect(adapterFor("nuuvem")).toBe(nuuvemAdapter);
    expect(nuuvemAdapter).toMatchObject({ route: "scrape", fetchStep: "home_proxy", apiSellable: true });
    expect(nuuvemAdapter.productUrl("x", "br", "bioshock-the-collection")).toBe("https://www.nuuvem.com/br-en/item/bioshock-the-collection");
  });

  it("classifies Fastly's empty 403 as a block, and the waiting-room modal as a page", () => {
    expect(classifyNuuvem({ status: 403, location: null, body: "" })).toBe("blocked");
    expect(classifyNuuvem({ status: 200, location: null, body: `${promo}<div class="waiting-room-session-expired">rejoin the queue</div>` })).toBe("ok");
    expect(classifyNuuvem({ status: 404, location: null, body: "<html>" })).toBe("empty");
    expect(classifyNuuvem({ status: 500, location: null, body: "<html>" })).toBe("broken");
  });

  const reader = (promoPage: string, catalogPage: string) => async (entry: PlanEntry) => (entry.key.includes(":promo:") ? promoPage : catalogPage);
  const beforeSalesEnd = Date.parse("2026-12-03T12:00:00Z");

  it("passes on a full promo page and the catalog's publisher list", async () => {
    expect(await nuuvemCanary(reader(promo, catalog), beforeSalesEnd)).toEqual({ failures: [], storeCalls: 2, productsChecked: 20 });
  });

  it("fails on ended sales, a short promo listing or a missing publisher list", async () => {
    const result = await nuuvemCanary(reader(promo.replaceAll("/page/205", "/page/6"), promo), Date.parse("2026-12-31T00:00:00Z"));
    expect(result.failures).toEqual([
      "promo listing has only 6 pages",
      expect.stringMatching(/^[0-9a-f]{24}: sale ended /),
      "only 0 publishers in the catalog filter",
    ]);
  });
});
