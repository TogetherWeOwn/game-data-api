import { describe, expect, it } from "vitest";
import { isStoreLinkedProvider } from "../../src/catalog/model";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry, type PricedOffer } from "../../src/prices/types";
import { planetPlayCanary } from "../../src/stores/planetplay/adapter";
import { parsePlanetPlayListing, parsePlanetPlayPage, planetPlayTitle } from "../../src/stores/planetplay/parse";
import { PLANETPLAY_REGIONS, planetPlayPageEntry, planetPlayProductUrl } from "../../src/stores/planetplay/plan";
import pageDe from "../fixtures/planetplay/page1_de.json";
import pageUs from "../fixtures/planetplay/page1_us.json";

const [us, , de, jp] = PLANETPLAY_REGIONS;
const body = (fixture: unknown) => JSON.stringify(fixture);
const page = (assets: unknown[]) => body({ assets, filters: {} });
const asset = (fields: Record<string, unknown>) => ({
  id: "6a6cb903475ecb8f34e03402", title: "Palworld", assetType: "game", price: 28.99, discountedPrice: 20.29, currency: "USD", ...fields,
});

describe("PlanetPlay plan", () => {
  it("asks for one title-sorted page of sellable products in the region's country", () => {
    const entry = planetPlayPageEntry(jp, 3);
    expect(entry.key).toBe("planetplay:jp:page:3");
    const url = new URL(entry.url);
    expect(url.origin + url.pathname).toBe("https://prod-ecs-api.planetplay.com/assets/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: "3", size: "200", country: "jp", hideNonSellable: "true", sortBy: "title", sortOrder: "asc",
    });
    expect(adapterFor("planetplay")?.mode === "listing" && adapterFor("planetplay")?.regions).toBe(PLANETPLAY_REGIONS);
    expect(isStoreLinkedProvider("planetplay")).toBe(true);
  });

  it("links the store's own product page for the region", () => {
    expect(planetPlayProductUrl("6a6cb903475ecb8f34e03402", "gb")).toBe("https://planetplay.com/gb/store/games/6a6cb903475ecb8f34e03402/");
  });
});

describe("PlanetPlay parse", () => {
  it("prices a live US page in USD with sales and no rejects", () => {
    const parsed = parsePlanetPlayPage(body(pageUs), us);
    expect(parsed.count).toBe(200);
    expect(parsed.rejected).toEqual([]);
    const priced = parsed.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
    expect(priced.length).toBeGreaterThan(150);
    expect(priced.every((offer) => offer.currency === "USD" && offer.finalMinor <= offer.initialMinor)).toBe(true);
    expect(priced.some((offer) => offer.finalMinor < offer.initialMinor)).toBe(true);
  });

  it("reads regular and discounted prices, kinds and a cleaned title", () => {
    const [game, dlc] = parsePlanetPlayPage(page([
      asset({ title: "Scorn (Steam)" }),
      asset({ id: "6798f58bd23250f931c55f74", title: "Assetto Corsa Competizione - GT2 Pack", assetType: "gameItem", discountedPrice: 28.99 }),
    ]), us).offers;
    expect(game).toEqual({
      productId: "6a6cb903475ecb8f34e03402", status: "priced", currency: "USD", initialMinor: 2899, finalMinor: 2029,
      discountPercent: 30, meta: { title: "Scorn", kind: "game" },
    });
    expect(game).not.toHaveProperty("saleEndsAt");
    expect(dlc).toMatchObject({ status: "priced", initialMinor: 2899, finalMinor: 2899, saleEndsAt: null, meta: { kind: "dlc" } });
  });

  it("marks sold-out and unpriced products, skips non-game assets and rejects bad rows", () => {
    const parsed = parsePlanetPlayPage(page([
      asset({ soldOut: true }),
      asset({ id: "6a6cb903475ecb8f34e03407", outOfStock: true, soldOut: false }),
      asset({ id: "6a6cb903475ecb8f34e03403", price: undefined, discountedPrice: undefined }),
      asset({ id: "6a6cb903475ecb8f34e03404", assetType: "giftCard" }),
      asset({ id: "6a6cb903475ecb8f34e03405", currency: "EUR" }),
      asset({ id: "6a6cb903475ecb8f34e03406", discountedPrice: 30 }),
      asset({ id: "bad" }),
      asset({}),
    ]), us);
    expect(parsed.offers.map((offer) => offer.status)).toEqual(["unavailable", "unavailable", "no_price"]);
    expect(parsed.rejected).toEqual([
      { productId: "6a6cb903475ecb8f34e03405", reason: "currency_EUR" },
      { productId: "6a6cb903475ecb8f34e03406", reason: "inconsistent_discount" },
      { productId: "bad", reason: "bad_id" },
    ]);
  });

  it("strips only a platform suffix from titles", () => {
    expect(planetPlayTitle("Observer (Mac)")).toBe("Observer");
    expect(planetPlayTitle("Grim Fandango (REMASTERED)")).toBe("Grim Fandango (REMASTERED)");
  });

  it("chains the next page until one comes back empty and fails on a non-catalog body", () => {
    const first = planetPlayPageEntry(us, 1);
    expect(parsePlanetPlayListing(body(pageUs), us, first).next).toEqual([planetPlayPageEntry(us, 2)]);
    // A live GB page 1 held 199 products: short pages occur mid-catalog.
    expect(parsePlanetPlayListing(page([asset({})]), us, first).next).toEqual([planetPlayPageEntry(us, 2)]);
    expect(parsePlanetPlayListing(page([]), us, planetPlayPageEntry(us, 30))).toEqual({ offers: [], rejected: [], confirmedEmpty: true });
    expect(() => parsePlanetPlayListing("<html>", us, first)).toThrow(FetchFailure);
  });
});

describe("PlanetPlay canary", () => {
  const reader = (pages: Record<string, string>) => async (entry: PlanEntry) => pages[entry.key];

  it("passes on live US and German pages", async () => {
    const result = await planetPlayCanary(reader({ "planetplay:canary:us": body(pageUs), "planetplay:canary:de": body(pageDe) }));
    expect(result).toMatchObject({ failures: [], storeCalls: 2 });
  });

  it("fails when Germany is served another currency or a different catalog", async () => {
    const wrong = { assets: pageDe.assets.map((entry) => ({ ...entry, currency: "USD" })) };
    const result = await planetPlayCanary(reader({ "planetplay:canary:us": body(pageUs), "planetplay:canary:de": body(wrong) }));
    expect(result.failures).toEqual(expect.arrayContaining([expect.stringMatching(/^de: only 0 priced/), expect.stringMatching(/^de: \d+ rejected \(currency_USD\)/)]));
    expect(de.currency).toBe("EUR");
  });
});
