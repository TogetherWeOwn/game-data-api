import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry } from "../../src/prices/types";
import { muveAdapter, muveCanary } from "../../src/stores/muve/adapter";
import { parseMuve, parseMuveListing } from "../../src/stores/muve/parse";
import { MUVE_REGIONS, muveEntryKind, muveListingEntry } from "../../src/stores/muve/plan";
import page1 from "../fixtures/muve/page1-de.json";
import prices from "../fixtures/muve/prices-de.json";

const de = MUVE_REGIONS[0];
const SALE_ENDS = Date.parse("2026-12-03T22:59:59Z");

function pricesEntry(): PlanEntry {
  const parsed = parseMuve(JSON.stringify(page1), de, muveListingEntry(de), "page", 1);
  return parsed.next!.find((entry) => muveEntryKind(entry.key).kind === "prices")!;
}

describe("muve listing", () => {
  it("plans the other pages and one price read for the page's skus", () => {
    const parsed = parseMuveListing(JSON.stringify(page1), de, muveListingEntry(de), 1);
    expect(parsed.offers).toEqual([
      {
        productId: "6080",
        status: "unavailable",
        meta: { title: "Hunter’s Trophy 2 Australia", slug: page1.data[5].url_key },
      },
    ]);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.listed).toBe(2309);
    expect(parsed).not.toHaveProperty("total");
    const keys = parsed.next!.map((entry) => entry.key);
    expect(keys).toHaveLength(24);
    expect(keys.slice(0, 2)).toEqual(["muve:de:page:2", "muve:de:page:3"]);
    expect(keys.at(-1)).toBe("muve:de:prices:1");
    const entry = pricesEntry();
    expect(new URL(entry.url).searchParams.getAll("sku[]").sort()).toEqual([
      "2202076",
      "2267440",
      "2274328",
      "78501",
      "78502",
    ]);
    expect(entry.known?.["2274328"]).toEqual({
      id: "2274328",
      title: "Deep Rock Galactic",
      slug: page1.data[2].url_key,
    });
    expect(muveListingEntry(de).url).toContain("on_stock=1&category_url_key=pc-games-3");
  });

  it("leaves an odd final price to the price read, keeps a nameless product, and rejects an empty page of a listed catalog", () => {
    const odd = {
      ...page1,
      data: page1.data.map((item, n) =>
        n === 2 ? { ...item, final_price: 12.9 } : n === 3 ? { ...item, name: "" } : item,
      ),
    };
    const parsed = parseMuveListing(JSON.stringify(odd), de, muveListingEntry(de), 1);
    expect(parsed.rejected).toEqual([]);
    const known = parsed.next!.at(-1)!.known!;
    expect(known["2274328"]).toEqual({
      id: "2274328",
      title: "Deep Rock Galactic",
      slug: page1.data[2].url_key,
    });
    expect(known["2202076"]).toEqual({
      id: "2202076",
      title: undefined,
      slug: page1.data[3].url_key,
    });
    const empty = { ...page1, data: [] };
    expect(parseMuveListing(JSON.stringify(empty), de, muveListingEntry(de), 1).rejected).toEqual([
      { productId: "muve:de:page:1", reason: "empty page of a listed catalog" },
    ]);
  });

  it("rejects a page the API answered for its default channel instead", () => {
    const fallback = {
      ...page1,
      meta: { ...page1.meta, regional: { language: "en", currency: "PLN", country: "PL" } },
    };
    expect(
      parseMuve(JSON.stringify(fallback), de, muveListingEntry(de), "page", 1).rejected,
    ).toEqual([{ productId: "muve:de:page:1", reason: "answered for another region" }]);
  });
});

describe("muve prices", () => {
  it("prices regular and special prices with the sale end", () => {
    const parsed = parseMuve(JSON.stringify(prices), de, pricesEntry(), "prices", 1);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers.find((offer) => offer.productId === "78501")).toMatchObject({
      status: "priced",
      currency: "EUR",
      initialMinor: 399,
      finalMinor: 120,
      discountPercent: 70,
      saleEndsAt: SALE_ENDS,
    });
    expect(parsed.offers.find((offer) => offer.productId === "2274328")).toEqual({
      productId: "2274328",
      status: "priced",
      currency: "EUR",
      initialMinor: 1290,
      finalMinor: 1290,
      discountPercent: 0,
      saleEndsAt: null,
      meta: { title: "Deep Rock Galactic", slug: page1.data[2].url_key },
    });
    expect(parsed.offers).toHaveLength(5);
  });

  it("rejects price ranges, and every listed sku the answer leaves out", () => {
    const cut = { ...prices, data: [{ ...prices.data[0], is_range: true }] };
    const parsed = parseMuve(JSON.stringify(cut), de, pricesEntry(), "prices", 1);
    expect(parsed.offers).toEqual([]);
    expect(parsed.rejected[0]).toEqual({ productId: "78501", reason: "price range" });
    expect(
      parsed.rejected.filter((entry) => entry.reason === "left out of the price answer"),
    ).toHaveLength(4);
  });
});

describe("muve canary", () => {
  const reads =
    (priceBody: unknown = prices, pageBody: unknown = page1) =>
    async (entry: PlanEntry) =>
      JSON.stringify(muveEntryKind(entry.key).kind === "prices" ? priceBody : pageBody);

  it("checks each price against the final price its listing item shows", async () => {
    const result = await muveCanary(reads(), SALE_ENDS - 1);
    expect(result.storeCalls).toBe(2);
    expect(result.failures).toEqual([
      "only 5 priced products on page 1",
      "only 5 products comparable with their listing price",
    ]);
    const off = {
      ...prices,
      data: prices.data.map((record, n) => (n === 2 ? { ...record, price: "11.90" } : record)),
    };
    expect((await muveCanary(reads(off), SALE_ENDS - 1)).failures).toContain(
      "1 disagree, e.g. 2274328: listed 1290, priced 1190",
    );
  });

  it("reads a listing price the store writes as a number (12.9) as the same price as the text 12.90", async () => {
    const numeric = {
      ...page1,
      data: page1.data.map((item) =>
        item.sku === "2274328" ? { ...item, final_price: 12.9 } : item,
      ),
    };
    const failures = (await muveCanary(reads(prices, numeric), SALE_ENDS - 1)).failures;
    expect(failures.filter((failure) => failure.includes("disagree"))).toEqual([]);
  });
});

describe("muve adapter", () => {
  it("is registered and links by title", () => {
    expect(adapterFor("muve")).toBe(muveAdapter);
    expect(muveAdapter.productUrl("2274328", "pl", "deep-rock-galactic-1")).toBe(
      "https://muve.games/pl/p/deep-rock-galactic-1",
    );
    expect(muveAdapter.productUrl("2274328", "de")).toBe("https://muve.games/de/search?q=2274328");
    expect(muveAdapter.catalogHint!("2274328", { title: "Deep Rock Galactic" }, null)).toEqual({
      productId: "2274328",
      title: "Deep Rock Galactic",
    });
  });
});
