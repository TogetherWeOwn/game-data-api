import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry, type PricedOffer } from "../../src/prices/types";
import { classifyNuuvem, nuuvemAdapter, nuuvemCanary } from "../../src/stores/nuuvem/adapter";
import { pager, parseCards, publishers } from "../../src/stores/nuuvem/parse";
import { CHAINS, NUUVEM_REGIONS, chainOf, chainStarts, entryKind, listingEntry, nextInChain, nuuvemProductUrl } from "../../src/stores/nuuvem/plan";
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
    expect(pager(promo, 1)).toEqual({ totalPages: 205, totalCount: 4085 });
    expect(parsed.next!.map((next) => next.key)).toEqual(Array.from({ length: 29 }, (_, index) => `nuuvem:br:hot:promo:p${index + 2}`));
  });

  it("starts publisher chains from the catalog, skipping gift cards and leaving its own pages to them", () => {
    const parsed = parse(catalog, nuuvemAdapter.listingPlan(br)[0]);
    expect(parsed.offers.map((offer) => offer.productId)).toHaveLength(3);
    expect(parsed.rejected).toEqual([]);
    expect(publishers(catalog)).toHaveLength(637);
    const starts = chainStarts(publishers(catalog));
    expect(starts).toHaveLength(CHAINS);
    expect(new Set(starts.map(chainOf)).size).toBe(CHAINS);
    expect(parsed.next!.map((next) => next.key)).toEqual(starts.map((publisher) => `nuuvem:br:full:pub:${publisher}:p1`));
  });

  it("pages a publisher and continues its chain with the next publisher of that chain", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1);
    const parsed = parse(publisher2k, entry);
    const all = publishers(publisher2k);
    const next = nextInChain(all, "2k")!;
    expect(chainOf(next)).toBe(chainOf("2k"));
    expect(parsed.next!.map((entry) => entry.key)).toEqual([...[2, 3, 4, 5].map((page) => `nuuvem:br:full:pub:2k:p${page}`), `nuuvem:br:full:pub:${next}:p1`]);
    // Later pages never chain.
    const page2 = publisher2k.replace("&quot;current_page&quot;:1", "&quot;current_page&quot;:2");
    expect(parse(page2, { ...entry, key: "nuuvem:br:full:pub:2k:p2", url: `${entry.url}/page/2` }).next).toEqual([]);
  });

  it("keeps every chain whole when a publisher leaves the list mid-sweep", () => {
    const all = publishers(catalog);
    // Walking each chain from its start reaches every publisher exactly once.
    const walked: string[] = [];
    for (const start of chainStarts(all)) for (let slug: string | null = start; slug !== null; slug = nextInChain(all, slug)) walked.push(slug);
    expect(walked.sort()).toEqual([...all].sort());
    // Another publisher leaving changes no successor but the one that named it.
    const gone = all.find((slug) => slug > "2k" && chainOf(slug) !== chainOf("2k"))!;
    expect(nextInChain(all.filter((slug) => slug !== gone), "2k")).toBe(nextInChain(all, "2k"));
    // A publisher page without the filter would end its chain: it fails instead.
    const unfiltered = publisher2k.replace(/<input type="radio" name="publishers"/g, "<input");
    expect(() => parse(unfiltered, listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1))).toThrow(FetchFailure);
  });

  it("splits a publisher past 30 pages by platform, and flags a platform past 30", () => {
    const entry = listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1);
    const deep = publisher2k.replace("&quot;total_pages&quot;:5,", "&quot;total_pages&quot;:45,");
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
    // A malformed id is logged as a fixed placeholder, never the store's text.
    const badId = promo.replace('data-product-id="563ba53769702d0c6b004c3d"', 'data-product-id="<script>x</script>"');
    expect(parseCards(badId, br).rejected).toEqual([{ productId: "?", reason: "bad_id" }]);
  });

  it("keeps bundles and DLC sold at /item/ out of game links by name", () => {
    const kinds = new Map(parse(publisher2k, listingEntry(br, "full", { kind: "publisher", publisher: "2k" }, 1)).offers.map((offer) => [offer.meta?.title, offer.meta?.kind]));
    expect(kinds.get("Mafia: Trilogy")).toBe("bundle");
    expect(kinds.get("Borderlands Collection: Pandora's Box")).toBe("bundle");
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
    const emptyPublisher = segaUs.replace(/<article[\s\S]*<\/article>/, "").replace("/us-en/", "/br-en/");
    expect(parse(emptyPublisher, listingEntry(br, "full", { kind: "publisher", publisher: "sega" }, 1)).offers).toEqual([]);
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

  // The US promo page: the Brazilian one in US dollars at the US store's paths.
  const promoUs = promo.replaceAll("/br-en/", "/us-en/").replaceAll("&quot;currency&quot;:&quot;BRL&quot;", "&quot;currency&quot;:&quot;USD&quot;");
  const reader =
    (pages: { promoBr?: string; promoUs?: string; catalogPage?: string; publisherPage?: string } = {}) =>
    async (entry: PlanEntry) => {
      if (entry.key.startsWith("nuuvem:br:hot:promo")) return pages.promoBr ?? promo;
      if (entry.key.startsWith("nuuvem:us:hot:promo")) return pages.promoUs ?? promoUs;
      if (entry.key.includes(":pub:")) return pages.publisherPage ?? publisher2k;
      return pages.catalogPage ?? catalog;
    };
  const beforeSalesEnd = Date.parse("2026-12-03T12:00:00Z");

  it("passes on both promo listings, the catalog page and a publisher page", async () => {
    const result = await nuuvemCanary(reader(), beforeSalesEnd);
    expect(result).toMatchObject({ failures: [], storeCalls: 4 });
    expect(result.productsChecked).toBeGreaterThan(40);
  });

  it("fails on ended sales, a short promo listing, a missing publisher list or a catalog page without cards", async () => {
    const short = promo.replace("&quot;total_pages&quot;:205", "&quot;total_pages&quot;:6");
    const noCards = catalog.replace(/<article[\s\S]*<\/article>/, "");
    const result = await nuuvemCanary(reader({ promoBr: short, catalogPage: noCards }), Date.parse("2026-12-31T00:00:00Z"));
    expect(result.failures).toEqual([
      "br: promo listing has only 6 pages",
      expect.stringMatching(/^br [0-9a-f]{24}: sale ended /),
      expect.stringMatching(/^us [0-9a-f]{24}: sale ended /),
      "no priced products on catalog page 1",
    ]);
    // A catalog page without the publisher filter fails its read.
    const unfiltered = catalog.replace(/<input type="radio" name="publishers"/g, "<input");
    await expect(nuuvemCanary(reader({ catalogPage: unfiltered }), beforeSalesEnd)).rejects.toThrow(/only 0 publishers/);
  });
});
