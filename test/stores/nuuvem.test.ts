import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry, type PricedOffer } from "../../src/prices/types";
import { classifyNuuvem, nuuvemAdapter, nuuvemCanary } from "../../src/stores/nuuvem/adapter";
import { pager, parseCards, publishers } from "../../src/stores/nuuvem/parse";
import { BATCHES, NUUVEM_REGIONS, ROOTS, batchOf, entryKind, listingEntry, nextBatch, nuuvemProductUrl, rootBatches } from "../../src/stores/nuuvem/plan";
import catalog from "../fixtures/nuuvem/br_catalog_p1.html?raw";
import promo from "../fixtures/nuuvem/br_promo_p1.html?raw";
import publisher2k from "../fixtures/nuuvem/br_publisher_2k_p1.html?raw";
import segaUs from "../fixtures/nuuvem/us_publisher_sega_p1.html?raw";

// Live home-line pages from 2026-12-03, cut down to each card's article tag, price attributes and
// cart product data, plus the pager, the pagination links and the publisher filter.

const br = NUUVEM_REGIONS[0];
const us = NUUVEM_REGIONS[1];
const parse = (body: string, entry: PlanEntry, region = br) => nuuvemAdapter.parseListing(body, region, entry);
const priced = (offers: readonly unknown[]) => offers.filter((offer): offer is PricedOffer => (offer as PricedOffer).status === "priced");

describe("nuuvem plan", () => {
  it("starts the full sweep at the catalog and the HOT sweep at the promo listing", () => {
    // One start per batch chain: a lost catalog read loses at most the rest of its own chain.
    expect(nuuvemAdapter.listingPlan(br).map((entry) => entry.key)).toEqual(["nuuvem:br:full:index:p1", ...rootBatches().slice(1).map((batch) => `nuuvem:br:full:index:b${batch}:p1`)]);
    expect(rootBatches()).toHaveLength(ROOTS);
    expect(nuuvemAdapter.listingPlan(br)[0]).toEqual({ key: "nuuvem:br:full:index:p1", url: "https://www.nuuvem.com/br-en/catalog" });
    expect(nuuvemAdapter.hotListingPlan!(us)).toEqual([{ key: "nuuvem:us:hot:promo:p1", url: "https://www.nuuvem.com/us-en/catalog/price/promo" }]);
  });

  it("round-trips listing keys, with filters in the store's own URL order", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k", platform: "pc" }, 4);
    expect(entry).toEqual({ key: "nuuvem:br:full:pub:2k:pc:p4", url: "https://www.nuuvem.com/br-en/catalog/platforms/pc/publishers/2k/page/4" });
    expect(entryKind(entry.key)).toEqual({ region: "br", sweep: "full", listing: { kind: "publisher", publisher: "2k", platform: "pc" }, page: 4 });
    expect(() => entryKind("nuuvem:br:full:pub:2k:ps9:p1")).toThrow();
    expect(() => entryKind("nuuvem:br:full:pub:2k:p31x")).toThrow();
    const batch = listingEntry(br, "full", { kind: "index", batch: 7 }, 1);
    expect(batch).toEqual({ key: "nuuvem:br:full:index:b7:p1", url: "https://www.nuuvem.com/br-en/catalog" });
    expect(entryKind(batch.key).listing).toEqual({ kind: "index", batch: 7 });
    expect(() => entryKind(`nuuvem:br:full:index:b${BATCHES}:p1`)).toThrow();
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
    expect(pager(promo, 1)).toEqual({ totalPages: 205, totalCount: 4085 });
    expect(parsed.next!.map((next) => next.key)).toEqual(Array.from({ length: 29 }, (_, index) => `nuuvem:br:hot:promo:p${index + 2}`));
  });

  it("plans the catalog's publishers in batches, one catalog read per batch, skipping gift cards", () => {
    const parsed = parse(catalog, nuuvemAdapter.listingPlan(br)[0]);
    expect(parsed.offers.map((offer) => offer.productId)).toHaveLength(3);
    expect(parsed.rejected).toEqual([]);
    const all = publishers(catalog);
    expect(all).toHaveLength(637);
    const batch0 = all.filter((slug) => batchOf(slug) === 0);
    expect(batch0.length).toBeGreaterThan(5);
    expect(parsed.next!.map((next) => next.key)).toEqual([...batch0.map((publisher) => `nuuvem:br:full:pub:${publisher}:p1`), "nuuvem:br:full:index:b1:p1"]);
    // Every batch read in turn plans every publisher exactly once, and the last plans no further batch.
    const planned: string[] = [];
    for (let batch = 0; batch < BATCHES; batch += 1) {
      const next = parse(catalog, listingEntry(br, "full", { kind: "index", batch }, 1)).next!;
      planned.push(...next.filter((entry) => entry.key.includes(":pub:")).map((entry) => entryKind(entry.key).listing).map((listing) => (listing as { publisher: string }).publisher));
      expect(next.some((entry) => entry.key.includes(":index:"))).toBe(nextBatch(batch) !== null);
    }
    expect(planned.sort()).toEqual([...all].sort());
    // The chains from the roots reach every batch exactly once.
    const reached: number[] = [];
    for (const root of rootBatches()) for (let batch: number | null = root; batch !== null; batch = nextBatch(batch)) reached.push(batch);
    expect(reached.sort((a, b) => a - b)).toEqual(Array.from({ length: BATCHES }, (_, index) => index));
    // A publisher leaving the list moves no other publisher to another batch.
    const gone = all.find((slug) => batchOf(slug) !== 0)!;
    const without = catalog.replace(new RegExp(`<input type="radio" name="publishers" id="[^"]*" value="${gone}"[^>]*>`), "");
    expect(parse(without, nuuvemAdapter.listingPlan(br)[0]).next).toEqual(parsed.next);
    // A catalog page without the filter fails instead of planning nothing.
    const unfiltered = catalog.replace(/<input type="radio" name="publishers"/g, "<input");
    expect(() => parse(unfiltered, nuuvemAdapter.listingPlan(br)[0])).toThrow(FetchFailure);
  });

  it("pages a publisher, and plans no other publisher from it", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1);
    const parsed = parse(publisher2k, entry);
    expect(parsed.next!.map((entry) => entry.key)).toEqual([2, 3, 4, 5].map((page) => `nuuvem:br:full:pub:2k:p${page}`));
    const page2 = publisher2k.replace("&quot;current_page&quot;:1", "&quot;current_page&quot;:2");
    expect(parse(page2, { ...entry, key: "nuuvem:br:full:pub:2k:p2", url: `${entry.url}/page/2` }).next).toEqual([]);
  });

  it("splits a publisher past 30 pages by platform, and flags a platform past 30", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1);
    const deep = publisher2k.replace("&quot;total_pages&quot;:5,&quot;total_count&quot;:92", "&quot;total_pages&quot;:45,&quot;total_count&quot;:900");
    expect(parse(deep, entry).next!.slice(0, 5).map((next) => next.key)).toEqual(
      ["pc", "xbox", "playstation", "nintendo", "mobile"].map((platform) => `nuuvem:br:full:pub:2k:${platform}:p1`),
    );
    const pcEntry = listingEntry(br, "full", { kind: "publisher", publisher: "2k", platform: "pc" }, 1);
    const pc = parse(deep, pcEntry);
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
    // A base price that does not read is a broken card, not a full price.
    const badBase = promo.replace('data-base-price="{', 'data-base-price="x{');
    expect(parseCards(badBase, br).rejected).toEqual([{ productId: "563ba53769702d0c6b004c3d", reason: "unreadable_price" }]);
    // A sale price (it ends) without its base price would erase the sale's end: rejected.
    const noBase = promo.replace(/ data-base-price="[^"]*"/, "");
    expect(parseCards(noBase, br).rejected).toEqual([{ productId: "563ba53769702d0c6b004c3d", reason: "sale_without_base_price" }]);
    // A malformed id is logged as a fixed placeholder, never the store's text.
    const badId = promo.replace('data-product-id="563ba53769702d0c6b004c3d"', 'data-product-id="<script>x</script>"');
    expect(parseCards(badId, br).rejected).toEqual([{ productId: "?", reason: "bad_id" }]);
  });

  it("keeps bundles and DLC sold at /item/ out of game links by name", () => {
    const kinds = new Map(parse(publisher2k, listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1)).offers.map((offer) => [offer.meta?.title, offer.meta?.kind]));
    expect(kinds.get("Mafia: Trilogy")).toBe("bundle");
    expect(kinds.get("Borderlands Collection: Pandora's Box")).toBe("bundle");
    const promoKinds = new Map(parseCards(promo, br).offers.map((offer) => [offer.meta?.title, offer.meta?.kind]));
    expect(promoKinds.get("Complete Cossacks 3 Experience")).toBe("bundle");
    expect([...kinds.values()]).toContain("game");
  });

  it("fails on a page without the region's store links or its pager, another page, or a later or promo page without products", () => {
    expect(() => parse("<html><body></body></html>", nuuvemAdapter.listingPlan(br)[0])).toThrow(/region's store links/);
    const bare = (page: number) =>
      `<html><body><section data-pager="{&quot;current_page&quot;:${page},&quot;total_pages&quot;:3,&quot;total_count&quot;:41}"></section><a href="/br-en/catalog">Catalog</a></body></html>`;
    expect(() => parse(bare(2).replace(/data-pager="[^"]*"/, ""), listingEntry(br, "hot", { kind: "promo" }, 2))).toThrow(/without its pager/);
    // The store answering page 1 for page 2 (a redirect) is not page 2.
    expect(() => parse(promo, listingEntry(br, "hot", { kind: "promo" }, 2))).toThrow(/page 2 answered as another page/);
    expect(() => parse(bare(2), listingEntry(br, "hot", { kind: "promo" }, 2))).toThrow(/promo page 2 without products/);
    expect(() => parse(bare(1), listingEntry(br, "hot", { kind: "promo" }, 1))).toThrow(/promo page 1 without products/);
    // A publisher with nothing in a region: the pager says so, and the page is empty by right.
    const emptyPublisher = segaUs
      .replace(/<article[\s\S]*<\/article>/, "")
      .replace("&quot;total_pages&quot;:1,&quot;total_count&quot;:1", "&quot;total_pages&quot;:0,&quot;total_count&quot;:0");
    expect(parse(emptyPublisher, listingEntry(us, "full", { kind: "publisher", publisher: "sega" }, 1), us)).toEqual({ offers: [], rejected: [], next: [], confirmedEmpty: true });
  });

  it("fails when the pager and the cards disagree", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1);
    // No cards on a page the pager says holds some.
    expect(() => parse(publisher2k.replace(/<article[\s\S]*<\/article>/, ""), entry)).toThrow(/pub page 1 without products|publisher page 1 without products/);
    // Cards on a page past the listing's end.
    const past = publisher2k.replace("&quot;current_page&quot;:1,&quot;total_pages&quot;:5,&quot;total_count&quot;:92", "&quot;current_page&quot;:2,&quot;total_pages&quot;:1,&quot;total_count&quot;:20");
    expect(() => parse(past, listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 2))).toThrow(/past the listing's end/);
    // A page count that does not follow from the product count.
    expect(() => parse(publisher2k.replace("&quot;total_count&quot;:92", "&quot;total_count&quot;:9"), entry)).toThrow(/page count that does not match/);
    // More cards than the pager counts.
    const counted = catalog.replace("&quot;total_pages&quot;:379,&quot;total_count&quot;:7571", "&quot;total_pages&quot;:1,&quot;total_count&quot;:1");
    expect(() => parse(counted, nuuvemAdapter.listingPlan(br)[0])).toThrow(/more products than its pager counts/);
    // An empty catalog is never the catalog, at the start or in a later batch.
    const emptyCatalog = catalog
      .replace(/<article[\s\S]*<\/article>/, "")
      .replace("&quot;total_pages&quot;:379,&quot;total_count&quot;:7571", "&quot;total_pages&quot;:0,&quot;total_count&quot;:0");
    expect(() => parse(emptyCatalog, nuuvemAdapter.listingPlan(br)[0])).toThrow(/index listing without products/);
    expect(() => parse(emptyCatalog, listingEntry(br, "full", { kind: "index", batch: 1 }, 1))).toThrow(FetchFailure);
    // The listing shrank mid-sweep: a page past its end with no cards is empty by right.
    const shrunk = publisher2k
      .replace(/<article[\s\S]*<\/article>/, "")
      .replace("&quot;current_page&quot;:1,&quot;total_pages&quot;:5,&quot;total_count&quot;:92", "&quot;current_page&quot;:5,&quot;total_pages&quot;:4,&quot;total_count&quot;:80");
    expect(parse(shrunk, listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 5))).toEqual({ offers: [], rejected: [], next: [], confirmedEmpty: true });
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
    // Every planned page was linked by the store: a 404 is a lost read, not an empty listing.
    expect(classifyNuuvem({ status: 404, location: null, body: "<html>" })).toBe("broken");
    expect(classifyNuuvem({ status: 500, location: null, body: "<html>" })).toBe("broken");
  });

  // The US pages: the Brazilian ones in US dollars at the US store's paths.
  const inUs = (page: string) => page.replaceAll("/br-en/", "/us-en/").replaceAll("&quot;currency&quot;:&quot;BRL&quot;", "&quot;currency&quot;:&quot;USD&quot;");
  const reader =
    (pages: { promoBr?: string; catalogBr?: string; catalogUs?: string } = {}) =>
    async (entry: PlanEntry) => {
      if (entry.key.startsWith("nuuvem:br:hot:promo")) return pages.promoBr ?? promo;
      if (entry.key.startsWith("nuuvem:us:hot:promo")) return inUs(promo);
      if (entry.key.includes(":pub:")) return publisher2k;
      if (entry.key.startsWith("nuuvem:us:")) return pages.catalogUs ?? inUs(catalog);
      return pages.catalogBr ?? catalog;
    };
  const beforeSalesEnd = Date.parse("2026-12-03T12:00:00Z");

  it("passes on both promo listings, both catalog pages and a publisher page", async () => {
    const result = await nuuvemCanary(reader(), beforeSalesEnd);
    expect(result).toMatchObject({ failures: [], storeCalls: 5 });
    expect(result.productsChecked).toBeGreaterThan(40);
  });

  it("fails on ended sales, a short promo listing or a catalog page without priced cards", async () => {
    const short = promo.replace("&quot;total_pages&quot;:205,&quot;total_count&quot;:4085", "&quot;total_pages&quot;:6,&quot;total_count&quot;:120");
    const unpriced = inUs(catalog).replaceAll("product__available", "product__unavailable");
    const result = await nuuvemCanary(reader({ promoBr: short, catalogUs: unpriced }), Date.parse("2026-12-31T00:00:00Z"));
    expect(result.failures).toEqual([
      "br: promo listing has only 6 pages",
      expect.stringMatching(/^br [0-9a-f]{24}: sale ended /),
      expect.stringMatching(/^us [0-9a-f]{24}: sale ended /),
      "us: no priced products on catalog page 1",
    ]);
  });

  it("fails its read on a catalog page without the publisher filter or without cards, in either region", async () => {
    const unfiltered = inUs(catalog).replace(/<input type="radio" name="publishers"/g, "<input");
    await expect(nuuvemCanary(reader({ catalogUs: unfiltered }), beforeSalesEnd)).rejects.toThrow(/only 0 publishers/);
    await expect(nuuvemCanary(reader({ catalogBr: catalog.replace(/<article[\s\S]*<\/article>/, "") }), beforeSalesEnd)).rejects.toThrow(/without products/);
  });
});
