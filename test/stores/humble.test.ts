import { describe, expect, it, vi } from "vitest";
import { classifyHumble, humbleAdapter, humbleCanary } from "../../src/stores/humble/adapter";
import { flightRows, flightText, resolve } from "../../src/stores/humble/flight";
import { parseSearchCards } from "../../src/stores/humble/parse";
import { HUMBLE_REGIONS, entryKind, productEntry, searchEntry } from "../../src/stores/humble/plan";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, MissingRelayBody, type PlanEntry } from "../../src/prices/types";
import { humbleSearchLoading, isSearchUrl } from "../../scripts/collector-lib.mjs";
import ageGate from "../fixtures/humble/product_age_gate.html?raw";
import fullPrice from "../fixtures/humble/product_full_price.html?raw";
import sale from "../fixtures/humble/product_sale.html?raw";
import loading from "../fixtures/humble/search_loading_p1.html?raw";
import search from "../fixtures/humble/search_bestselling_p1.html?raw";
import storeFront from "../fixtures/humble/store_front.html?raw";

const us = HUMBLE_REGIONS[0];
const read = (body: string, key: string) => humbleAdapter.parseListing(body, us, { key, url: "" });

describe("humble registration", () => {
  it("is registered as a home-line listing store", () => {
    expect(adapterFor("humble")).toBe(humbleAdapter);
    expect(humbleAdapter.fetchStep).toBe("home_proxy");
  });
});

describe("humble flight stream", () => {
  it("reads rows after a length-prefixed text row and follows references", () => {
    const rows = flightRows(flightText(sale));
    const data = resolve(rows, "$a:1:props:data") as { storePage: { slug: string } };
    expect(data.storePage.slug).toBe("dragon-quest-vii-reimagined");
    expect(resolve(rows, "$zz:1")).toBe("$zz:1");
  });

  it("handles multi-byte text inside a text row", () => {
    const text = `1:T6,héllo2:{"x":"$1"}\n3:["$2:x"]\n`;
    const rows = flightRows(text);
    expect(rows.get("2")).toEqual({ x: "$1" });
    expect(rows.get("3")).toEqual(["$2:x"]);
  });

  it("stops at a text row with a malformed length instead of moving backwards", () => {
    // Row a's text looks like a row itself, and a length of -a would jump back to it.
    expect([...flightRows('a:T4,b:["1:T-a,"]\n')]).toEqual([]);
    for (const length of ["", "-1", "+4", "1x", " 4", "0x4"])
      expect([...flightRows(`1:T${length},text2:[1]\n`).keys()], length).toEqual([]);
  });

  it("scans lines that are not rows once", () => {
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    const text = `${"\n".repeat(2_000)}${"x\n".repeat(2_000)}1:[7]\n`;
    const rows = flightRows(text);
    const decoded = decode.mock.calls.reduce((sum, [bytes]) => sum + (bytes?.byteLength ?? 0), 0);
    decode.mockRestore();
    expect(rows.get("1")).toEqual([7]);
    expect(decoded).toBeLessThan(2 * text.length);
  });

  it("gives up on references that multiply", () => {
    const path = ":a".repeat(6);
    const rows = new Map<string, unknown>();
    for (let row = 1; row <= 7; row += 1)
      rows.set(String(row), {
        a: row < 7 ? `$${row + 1}${path}:b` : "$7",
        b: `$${Math.max(1, row - 1)}`,
      });
    const lookups = vi.spyOn(rows, "has");
    expect(resolve(rows, `$1${path}`)).toBeUndefined();
    expect(lookups.mock.calls.length).toBeLessThan(200);
  });
});

describe("humble parse", () => {
  it("reads a sale's exact list price and end from its product page", () => {
    const parsed = read(sale, "humble:us:product:dragon-quest-vii-reimagined");
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toEqual([
      {
        productId: "dragon-quest-vii-reimagined",
        status: "priced",
        currency: "USD",
        initialMinor: 5999,
        finalMinor: 3899,
        discountPercent: 35,
        saleEndsAt: Date.parse("2026-12-03T18:00:00.000Z"),
        meta: {
          slug: "dragon-quest-vii-reimagined",
          title: "DRAGON QUEST VII Reimagined",
          kind: "game",
        },
      },
    ]);
  });

  it("reads a full price whose list price refers to the current one", () => {
    expect(read(fullPrice, "humble:us:product:zombie-kill-of-the-week-reborn").offers).toEqual([
      expect.objectContaining({
        productId: "zombie-kill-of-the-week-reborn",
        initialMinor: 699,
        finalMinor: 699,
        discountPercent: 0,
        saleEndsAt: null,
      }),
    ]);
  });

  it("reads every feed product on the store front", () => {
    const parsed = read(storeFront, "humble:us:hot:store");
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(28);
    expect(
      parsed.offers.every((offer) => offer.status === "priced" && offer.currency === "USD"),
    ).toBe(true);
    expect(
      parsed.offers.find((offer) => offer.productId === "resident-evil-4-remake-gold"),
    ).toMatchObject({
      initialMinor: 4999,
      finalMinor: 1500,
      discountPercent: 69,
      meta: { title: "Resident Evil 4 - Gold Edition" },
    });
  });

  it("skips an age-gated product page", () => {
    expect(read(ageGate, "humble:us:product:final-fantasy-vii-rebirth")).toEqual({
      offers: [],
      rejected: [],
    });
  });

  it("rejects a price in another currency or with the wrong precision", () => {
    // The flight stream sits JSON-escaped inside the page's push scripts.
    const swap = (from: string, to: string) =>
      sale.replaceAll(JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1));
    expect(
      read(swap('"currencyCode":"USD"', '"currencyCode":"EUR"'), "humble:us:product:x").rejected[0]
        .reason,
    ).toBe("currency_EUR");
    expect(
      read(swap('"fractionDigits":2', '"fractionDigits":3'), "humble:us:product:x").rejected[0]
        .reason,
    ).toBe("fraction_digits");
  });

  it("turns a search page into product page reads and the sort's other pages", () => {
    const { slugs, results } = parseSearchCards(search);
    expect(slugs).toHaveLength(50);
    expect(results).toBe(14636);
    const parsed = read(search, "humble:us:full:bestselling:1");
    expect(parsed.offers).toEqual([]);
    expect(parsed.total).toBeUndefined();
    expect(parsed.next!.slice(0, 50)).toEqual(slugs.map((slug) => productEntry(us, slug)));
    // 1,000 visible results at 50 a page: pages 2–20.
    expect(parsed.next!.slice(50)).toEqual(
      Array.from({ length: 19 }, (_, index) => searchEntry(us, "bestselling", index + 2)),
    );
    expect(read(search, "humble:us:full:bestselling:2").next).toHaveLength(50);
  });

  it("reports the total of a search page without cards, so the runner can call it a block", () => {
    const empty = search.replace(/<div data-testid="product-card">.*<\/div>/s, "");
    expect(read(empty, "humble:us:full:newest:1")).toMatchObject({
      offers: [],
      next: [],
      total: 14636,
    });
  });
});

describe("humble review regressions", () => {
  const cardsOf = (html: string) => html.match(/<div data-testid="product-card">.*?<\/div>/gs)!;

  it("skips a card whose link is not a slug instead of rejecting the page", () => {
    const bad = search.replace(/href="\/store\/[^"]+"/, 'href="/store/Bad Slug"');
    const parsed = read(bad, "humble:us:full:bestselling:1");
    expect(parsed.rejected).toEqual([]);
    expect(parsed.next!.filter((entry) => entry.key.includes(":product:"))).toHaveLength(49);
    expect(parsed.next!.filter((entry) => entry.key.includes(":full:"))).toHaveLength(19);
  });

  it("pages at the rendered size, with or without the counter", () => {
    const missingCard = search.replace(cardsOf(search)[0], "");
    expect(
      read(missingCard, "humble:us:full:newest:1").next!.filter((entry) =>
        entry.key.includes(":full:"),
      ),
    ).toHaveLength(19);
    const noCounter = search.replace(/<p[^>]*>[^<]*products viewed<\/p>/, "");
    expect(
      read(noCounter, "humble:us:full:newest:1").next!.filter((entry) =>
        entry.key.includes(":full:"),
      ),
    ).toHaveLength(19);
    const quarter = search.replace(cardsOf(search).slice(25).join(""), "");
    expect(
      read(quarter, "humble:us:full:newest:1").next!.filter((entry) =>
        entry.key.includes(":full:"),
      ),
    ).toHaveLength(39);
    const empty = search.replace(cardsOf(search).join(""), "");
    expect(read(empty, "humble:us:full:newest:7").total).toBeUndefined();
    expect(() =>
      read(empty.replace(/<p[^>]*>[^<]*products viewed<\/p>/, ""), "humble:us:full:newest:1"),
    ).toThrow(/without cards/);
  });

  it("rejects a sale whose list price does not resolve instead of publishing it at full price", () => {
    const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
    const rows = flightRows(flightText(sale));
    const ref = JSON.stringify(rows.get("a")).match(/"basePrice":(\{[^}]*\}|"[^"]*")/)![1];
    const broken = sale.replace(
      escaped(`"basePrice":${ref}`),
      escaped('"basePrice":"$a:9:missing"'),
    );
    expect(read(broken, "humble:us:product:dragon-quest-vii-reimagined").rejected).toEqual([
      { productId: "dragon-quest-vii-reimagined", reason: "unresolved_base" },
    ]);
    const flat = sale.replace(
      escaped(`"basePrice":${ref}`),
      escaped('"basePrice":"$a:1:props:data:displayPrice:currentPrice"'),
    );
    expect(read(flat, "humble:us:product:dragon-quest-vii-reimagined").rejected[0].reason).toBe(
      "sale_without_list_price",
    );
  });

  it("rejects a product whose price reference does not resolve instead of reading an empty page", () => {
    const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
    const broken = sale
      .replaceAll(
        escaped('"displayPrice":"$a:1:props:data:displayPrice"'),
        escaped('"displayPrice":"$a:9:gone"'),
      )
      .replace(escaped('"displayPrice":{"sku"'), escaped('"displayPriceGone":{"sku"'));
    expect(read(broken, "humble:us:product:dragon-quest-vii-reimagined")).toEqual({
      offers: [],
      rejected: [{ productId: "dragon-quest-vii-reimagined", reason: "unresolved_display_price" }],
    });
  });

  it("lets the ingest's request for an unrelayed response through the canary", async () => {
    const relay = (missing: "search" | "product") => async (entry: PlanEntry) => {
      if (entry.url.endsWith("/store")) return storeFront;
      if ((missing === "search") === entry.url.includes("/search?"))
        throw new MissingRelayBody(entry.key);
      return entry.url.includes("/search?") ? search : ageGate;
    };
    await expect(
      humbleCanary(relay("search"), Date.parse("2026-12-03T00:30:00Z")),
    ).rejects.toBeInstanceOf(MissingRelayBody);
    await expect(
      humbleCanary(relay("product"), Date.parse("2026-12-03T00:30:00Z")),
    ).rejects.toBeInstanceOf(MissingRelayBody);
  });

  it("lets a block through the canary so the runner backs the store off", async () => {
    const blocked = async (entry: PlanEntry) => {
      if (entry.url.endsWith("/store")) return storeFront;
      throw new FetchFailure("classified_blocked_429", true);
    };
    await expect(humbleCanary(blocked, Date.parse("2026-12-03T00:30:00Z"))).rejects.toMatchObject({
      blocked: true,
    });
  });

  it("rejects an unresolved price on a product page that names itself only through storePage", () => {
    const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
    const nested = sale
      .replace(
        escaped('"displayPrice":{"sku"'),
        escaped('"displayPrice":"$a:9:gone","displayPriceGone":{"sku"'),
      )
      .replaceAll(
        escaped('"displayPrice":"$a:1:props:data:displayPrice"'),
        escaped('"priceRef":"$a:1:props:data:displayPrice"'),
      );
    expect(read(nested, "humble:us:product:dragon-quest-vii-reimagined")).toEqual({
      offers: [],
      rejected: [{ productId: "dragon-quest-vii-reimagined", reason: "unresolved_display_price" }],
    });
  });

  it("classifies challenge, sign-in and redirect answers as blocks, and never a normal page", () => {
    const at = (status: number, body: string) => classifyHumble({ status, location: null, body });
    expect(
      at(
        200,
        search.replace(
          "<body>",
          '<body><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>',
        ),
      ),
    ).toBe("ok");
    expect(at(302, "")).toBe("blocked");
    expect(at(200, "<html><head><title>Log In | Humble Bundle</title></head></html>")).toBe(
      "blocked",
    );
    expect(() =>
      read(
        "<html><head><title>Humble Store</title></head><body>maintenance</body></html>",
        "humble:us:hot:store",
      ),
    ).toThrow(/without store data/);
  });
});

describe("humble plan, classify and canary", () => {
  it("plans both sorts for the full sweep and the store front for HOT", () => {
    expect(humbleAdapter.listingPlan(us).map((entry) => entry.url)).toEqual([
      "https://www.humblebundle.com/search?sortBy=prd_products_sort_bestselling&page=1",
      "https://www.humblebundle.com/search?sortBy=prd_products_sort_newest&page=1",
    ]);
    expect(humbleAdapter.hotListingPlan!(us)).toEqual([
      { key: "humble:us:hot:store", url: "https://www.humblebundle.com/store" },
    ]);
    expect(entryKind("humble:us:product:hades")).toEqual({
      kind: "product",
      region: "us",
      productId: "hades",
    });
    expect(() => entryKind("humble:us:product:../x")).toThrow();
    expect(humbleAdapter.productUrl("hades", "us")).toBe(
      "https://www.humblebundle.com/store/hades",
    );
  });

  it("tells a block from a removed product", () => {
    const at = (status: number, body: string) => classifyHumble({ status, location: null, body });
    expect(at(200, sale)).toBe("ok");
    expect(at(403, "<html><title>Attention Required! | Cloudflare</title></html>")).toBe("blocked");
    expect(at(200, "<html><head><title>Just a moment...</title></head></html>")).toBe("blocked");
    expect(at(404, "<html>not found</html>")).toBe("empty");
    expect(at(500, "oops")).toBe("broken");
    expect(at(200, '{"json":true}')).toBe("broken");
  });

  const pages = (front: string, product: (url: string) => string) => async (entry: PlanEntry) =>
    entry.url.endsWith("/store")
      ? front
      : entry.url.includes("/search?")
        ? search
        : product(entry.url);
  const at = Date.parse("2026-12-03T00:30:00Z");

  it("checks the store front, search page 1 and a product page against the store front", async () => {
    expect(
      await humbleCanary(
        pages(sale, () => sale),
        at,
      ),
    ).toEqual({
      failures: ["only 1 priced products on the store front"],
      storeCalls: 3,
      productsChecked: 2,
    });
    const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
    const moved = sale.replace(escaped('"centAmount":3899'), escaped('"centAmount":3999'));
    expect(
      (
        await humbleCanary(
          pages(moved, () => sale),
          at,
        )
      ).failures,
    ).toContain("dragon-quest-vii-reimagined: store front 5999/3999, product page 5999/3899");
  });

  it("skips age-gated product pages, and fails when every tried page is gated or priceless", async () => {
    const gated = await humbleCanary(
      pages(storeFront, () => ageGate),
      at,
    );
    expect(gated.failures).toEqual([
      "only 28 priced products on the store front",
      "no product page without an age check among 8 tried",
    ]);
    expect(gated.storeCalls).toBe(10);
    const priceless = await humbleCanary(
      pages(storeFront, (url) => (url.endsWith("/gundam-breaker-4") ? fullPrice : ageGate)),
      at,
    );
    expect(priceless.failures).toContain("gundam-breaker-4: no price on its product page");
  });

  it("starts its product pick at a point that moves every hour", async () => {
    const tried = async (now: number) => {
      const urls: string[] = [];
      await humbleCanary(
        pages(storeFront, (url) => (urls.push(url), ageGate)),
        now,
      );
      return urls;
    };
    const first = await tried(at);
    const next = await tried(at + 3_600_000);
    expect(first).toHaveLength(8);
    expect(next.slice(0, 7)).toEqual(first.slice(1));
  });

  it("fails on a thin search page and on an ended sale", async () => {
    const thinSearch = search.replace(/(<div data-testid="product-card">.*?<\/div>){30}/s, "");
    expect(
      (
        await humbleCanary(
          async (entry) =>
            entry.url.includes("/search?")
              ? thinSearch
              : entry.url.endsWith("/store")
                ? sale
                : sale,
          at,
        )
      ).failures,
    ).toContain("search page 1: only 20 products");
    const late = await humbleCanary(
      pages(sale, () => sale),
      Date.parse("2026-12-04T00:00:00Z"),
    );
    expect(late.failures).toContain(
      "dragon-quest-vii-reimagined: sale ended 2026-12-03T18:00:00.000Z",
    );
  });
});

describe("humble search page captured before its results rendered", () => {
  const placeholder = loading.match(
    /<div class="bg-card[^>]*data-testid="product-card">.*?<\/div><\/div><\/div>/s,
  )![0];

  it("counts placeholders, never the footer's links, as what the page holds", () => {
    expect(parseSearchCards(loading)).toEqual({
      slugs: [],
      cards: 0,
      placeholders: 6,
      results: null,
    });
    expect(parseSearchCards(search)).toMatchObject({ cards: 50, placeholders: 0, results: 14636 });
    expect(parseSearchCards(search).slugs).toHaveLength(50);
  });

  it("refuses to read a loading page as a short, empty or paging search page", () => {
    expect(() => read(loading, "humble:us:full:bestselling:1")).toThrow(/still loading/);
    expect(() => read(loading, "humble:us:full:newest:7")).toThrow(/still loading/);
    const half = search.replace(
      /(<div data-testid="product-card">.*?<\/div>){30}/s,
      (cards) => cards + placeholder.repeat(3),
    );
    expect(() => read(half, "humble:us:full:bestselling:1")).toThrow(/still loading/);
    expect(read(search, "humble:us:full:bestselling:1").next).toHaveLength(69);
  });

  it("names the cause in the canary instead of reporting one product", async () => {
    const at = Date.parse("2026-12-03T00:30:00Z");
    const result = await humbleCanary(
      async (entry) => (entry.url.includes("/search?") ? loading : storeFront),
      at,
    );
    expect(result.failures).toContain("search page 1: still loading (6 placeholder cards)");
    expect(result.failures.join(";")).not.toMatch(/only 1 products/);
    const thin = search.replace(/(<div data-testid="product-card">.*?<\/div>){30}/s, "");
    expect(
      (
        await humbleCanary(
          async (entry) => (entry.url.includes("/search?") ? thin : storeFront),
          at,
        )
      ).failures,
    ).toContain("search page 1: only 20 products");
  });

  it("is judged the same by the collector, which re-reads such a page instead of relaying it", () => {
    const half = search.replace(
      /(<div data-testid="product-card">.*?<\/div>){30}/s,
      (cards) => cards + placeholder,
    );
    const thin = search.replace(/(<div data-testid="product-card">.*?<\/div>){30}/s, "");
    for (const [body, loadingPage] of [
      [loading, true],
      [half, true],
      [search, false],
      [thin, false],
      ["<html></html>", false],
    ] as const) {
      expect(humbleSearchLoading(body)).toBe(loadingPage);
      expect(parseSearchCards(body).placeholders > 0).toBe(loadingPage);
    }
    expect(
      isSearchUrl(
        "https://www.humblebundle.com/search?sortBy=prd_products_sort_bestselling&page=1",
      ),
    ).toBe(true);
    expect(isSearchUrl("https://www.humblebundle.com/store/hades")).toBe(false);
    expect(isSearchUrl("not a url")).toBe(false);
  });
});
