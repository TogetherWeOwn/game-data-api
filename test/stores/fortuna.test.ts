import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry, PricedOffer } from "../../src/prices/types";
import { fortunaAdapter, fortunaCanary } from "../../src/stores/fortuna/adapter";
import { fortunaShownMajor, parseFortunaIndex, parseFortunaPrices } from "../../src/stores/fortuna/parse";
import { FORTUNA_REGIONS, fortunaEntryKind, fortunaIndexEntry, fortunaPriceEntry, fortunaProductPriceEntry } from "../../src/stores/fortuna/plan";
import index from "../fixtures/fortuna/index.json";
import productPrice from "../fixtures/fortuna/product-price-us.json";
import pricesUs from "../fixtures/fortuna/prices-us.json";

const us = FORTUNA_REGIONS[0];

function batchOf(body: unknown = index) {
  const parsed = parseFortunaIndex(JSON.stringify(body), us, fortunaIndexEntry(us));
  const batch = parsed.next?.find((entry) => fortunaEntryKind(entry.key).kind === "prices");
  return { parsed, batch: batch! };
}

describe("fortuna shown amounts", () => {
  it("rounds a stored sale price the way the storefront formats it", () => {
    expect(fortunaShownMajor(31.491, "USD")).toBe(31.49);
    expect(fortunaShownMajor(13.4955, "EUR")).toBe(13.5);
    expect(fortunaShownMajor(14.99, "USD")).toBe(14.99);
    expect(fortunaShownMajor(3960.9, "JPY")).toBe(3960);
    expect(fortunaShownMajor(-1, "USD")).toBeNull();
    expect(fortunaShownMajor(1, "XXX")).toBeNull();
  });
});

describe("fortuna catalog index", () => {
  it("marks products out of stock unavailable and batches the rest by title", () => {
    const { parsed, batch } = batchOf();
    expect(parsed.rejected).toEqual([]);
    expect(parsed.total).toBe(660);
    expect(parsed.offers).toEqual([
      { productId: "scum-base-building-decor-pack", status: "unavailable", meta: { title: "SCUM Base Building Decor Pack", slug: "scum-base-building-decor-pack", kind: "dlc" } },
      { productId: "the-awakener-forgotten-oath", status: "unavailable", meta: { title: "The Awakener: Forgotten Oath", slug: "the-awakener-forgotten-oath", kind: "game" } },
    ]);
    expect(batch.key).toBe("fortuna:us:prices:0:0");
    expect(JSON.parse(batch.init!.body!)).toEqual({
      titles: ["Edge of Memories", "Xion Leak", "Drillbound", "Imperial Grace - Guidebook", "Geo-Political Simulator 2027 Edition", "REKA"],
      country: "US",
      currency: "USD",
    });
    expect(batch.known?.REKA).toEqual({ id: "buy-reka-pc-steam", title: "REKA", slug: "buy-reka-pc-steam", kind: "game" });
  });

  it("rejects products sharing a title, plans further index pages, and splits batches at 100", () => {
    const hits = Array.from({ length: 150 }, (_, n) => ({ title: `Game ${n}`, slug: `game-${n}`, product_category: "base_game", in_stock: true }));
    hits.push({ title: "Game 0", slug: "game-0-deluxe", product_category: "edition", in_stock: true });
    const { parsed } = batchOf({ hits, page: 0, nbPages: 2, nbHits: 1200 });
    expect(parsed.rejected).toEqual([
      { productId: "game-0", reason: "title shared by 2 products" },
      { productId: "game-0-deluxe", reason: "title shared by 2 products" },
    ]);
    expect(parsed.next?.map((entry) => entry.key)).toEqual(["fortuna:us:index:1", "fortuna:us:prices:0:0", "fortuna:us:prices:0:1"]);
    expect(Object.keys(parsed.next![1].known!)).toHaveLength(100);
    expect(Object.keys(parsed.next![2].known!)).toHaveLength(49);
  });

  it("rejects an unreadable index", () => {
    expect(parseFortunaIndex("<html>", us, fortunaIndexEntry(us)).rejected).toEqual([{ productId: "fortuna:us:index:0", reason: "unreadable catalog index" }]);
  });
});

describe("fortuna price batch", () => {
  it("prices answered titles at the shown amount and marks unanswered ones unavailable", () => {
    const { batch } = batchOf();
    const parsed = parseFortunaPrices(JSON.stringify(pricesUs), us, batch);
    expect(parsed.rejected).toEqual([]);
    const edge = parsed.offers.find((offer) => offer.productId === "edge-of-memories") as PricedOffer;
    expect(edge).toEqual({
      productId: "edge-of-memories",
      status: "priced",
      currency: "USD",
      initialMinor: 3499,
      finalMinor: 3149,
      discountPercent: 10,
      meta: { title: "Edge of Memories", slug: "edge-of-memories", kind: "game" },
    });
    expect(parsed.offers.find((offer) => offer.productId === "imperial-grace-guidebook")).toMatchObject({ initialMinor: 990, finalMinor: 990, discountPercent: 0 });
    expect(parsed.offers.find((offer) => offer.productId === "buy-reka-pc-steam")).toMatchObject({ status: "unavailable" });
  });

  it("rejects a wrong currency, and every title of an empty answer", () => {
    const { batch } = batchOf();
    const wrong = parseFortunaPrices(JSON.stringify([{ ...pricesUs[0], currency_code: "EUR" }]), us, batch);
    expect(wrong.rejected).toEqual([{ productId: "edge-of-memories", reason: "currency EUR for USD" }]);
    expect(wrong.offers.every((offer) => offer.status === "unavailable")).toBe(true);
    const empty = parseFortunaPrices("[]", us, batch);
    expect(empty.offers).toEqual([]);
    expect(empty.rejected).toHaveLength(6);
    expect(empty.rejected[0].reason).toBe("batch answered empty");
  });

  it("ignores answers for titles it did not ask for", () => {
    const entry: PlanEntry = fortunaPriceEntry(us, 0, 0, { "Xion Leak": { id: "xion-leak", title: "Xion Leak" } });
    const parsed = parseFortunaPrices(JSON.stringify(pricesUs), us, entry);
    expect(parsed.offers.map((offer) => offer.productId)).toEqual(["xion-leak"]);
  });
});

describe("fortuna canary", () => {
  const reads = (overrides: Record<string, unknown> = {}) => async (entry: PlanEntry) => {
    const kind = fortunaEntryKind(entry.key).kind;
    const body = kind === "index" ? index : kind === "prices" ? pricesUs : productPrice;
    return JSON.stringify(overrides[kind] ?? body);
  };

  it("reads index, batch and product price, and agrees with the product (thin fixture aside)", async () => {
    const result = await fortunaCanary(reads());
    expect(result.storeCalls).toBe(3);
    // The trimmed fixture holds 5 priced titles, under the live floor.
    expect(result.failures).toEqual(["only 5 priced products in the first batch"]);
  });

  it("fails when the product's own price disagrees with the batch", async () => {
    const result = await fortunaCanary(reads({ product: { ...productPrice, discounted_srp: 30 } }));
    expect(result.failures).toContain("edge-of-memories: batch 3149/3499, product 3000/3499");
  });
});

describe("fortuna adapter", () => {
  it("is registered and links games by title only", () => {
    expect(adapterFor("fortuna")).toBe(fortunaAdapter);
    expect(fortunaAdapter.productUrl("edge-of-memories", "us")).toBe("https://fortunadigital.net/games/edge-of-memories");
    expect(fortunaAdapter.productIdPattern.test("buy-pc-for-the-king")).toBe(true);
    expect(fortunaAdapter.catalogHint!("x", { title: "X", kind: "game" }, null)).toEqual({ productId: "x", title: "X" });
    expect(fortunaAdapter.catalogHint!("x", { title: "X Soundtrack", kind: "dlc" }, null)).toEqual({ productId: "x" });
    expect(fortunaProductPriceEntry(us, "x").url).toBe("https://fortunadigital.net/api/pricing/product-price?slug=x&country=US&currency=USD");
  });
});
