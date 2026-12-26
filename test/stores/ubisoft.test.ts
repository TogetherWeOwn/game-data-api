import { describe, expect, it } from "vitest";
import { FetchFailure, type PricedOffer } from "../../src/prices/types";
import {
  UBISOFT_CANARY_PRODUCT,
  UBISOFT_CONFIG_ENTRY,
  UBISOFT_REGIONS,
  classifyUbisoftResponse,
  createUbisoftAdapter,
  extractUbisoftSearchConfig,
  parseUbisoftListing,
  parseUbisoftPage,
  ubisoftAdapter,
  ubisoftCanary,
  ubisoftIndexEntries,
  ubisoftListingPlan,
} from "../../src/stores/ubisoft";
import { adapterFor } from "../../src/prices/engine";
import anz from "../fixtures/ubisoft/listing-anz.json";
import br from "../fixtures/ubisoft/listing-br.json";
import fr from "../fixtures/ubisoft/listing-fr.json";
import jp from "../fixtures/ubisoft/listing-jp.json";

const FAKE_KEY = "0123456789abcdef0123456789abcdef";
const body = (fixture: unknown) => JSON.stringify(fixture);
const CONFIG_PAGE = `<mooncake-data>{"SEARCH_ENGINE_ID":"algolia","ALGOLIA_API_ID":"XELY3U4LOD","ALGOLIA_API_KEY":"${FAKE_KEY}","ALGOLIA_HITS_PER_PAGE":18}</mooncake-data>`;
const priced = (offers: { productId: string }[], id: string) =>
  offers.find((offer) => offer.productId === id) as PricedOffer;

describe("ubisoftListingPlan", () => {
  it("starts every region's sweep at the store page that carries the live search key", () => {
    const nz = { code: "nz", currency: "NZD" };
    expect(ubisoftListingPlan(nz)).toEqual([UBISOFT_CONFIG_ENTRY]);

    const parsed = parseUbisoftPage(CONFIG_PAGE, nz, UBISOFT_CONFIG_ENTRY);
    expect(parsed).toEqual({ offers: [], rejected: [], next: ubisoftIndexEntries(nz, FAKE_KEY) });
  });

  it("fails without a search config instead of sweeping with no key", () => {
    const us = { code: "us", currency: "USD" };
    expect(() => parseUbisoftPage("<html>maintenance</html>", us, UBISOFT_CONFIG_ENTRY)).toThrow(
      "ubisoft:search_config_missing",
    );
    expect(() =>
      parseUbisoftPage(CONFIG_PAGE.replace("XELY3U4LOD", "OTHERAPP1"), us, UBISOFT_CONFIG_ENTRY),
    ).toThrow("ubisoft:search_config_app_OTHERAPP1");
  });

  it("reads the region's site index as one GET per product type, with the key in headers", () => {
    const [games, dlcs] = ubisoftIndexEntries({ code: "nz", currency: "NZD" }, FAKE_KEY);
    const page = games;
    const url = new URL(page.url);

    expect([games.key, dlcs.key]).toEqual(["ubisoft:anz:Games", "ubisoft:anz:DLCs"]);
    expect(url.searchParams.get("facetFilters")).toBe('["product_type:Games"]');
    expect(new URL(dlcs.url).searchParams.get("facetFilters")).toBe('["product_type:DLCs"]');
    expect(url.host).toBe("xely3u4lod-dsn.algolia.net");
    expect(url.pathname).toBe(
      "/1/indexes/production__anz_ubisoft__products__default__best_sellers",
    );
    expect(url.searchParams.get("hitsPerPage")).toBe("1000");
    expect(page.url).not.toContain(FAKE_KEY);
    expect(page.init?.headers).toEqual({
      "X-Algolia-Application-Id": "XELY3U4LOD",
      "X-Algolia-API-Key": FAKE_KEY,
    });
    expect(url.searchParams.get("attributesToRetrieve")).toContain("default_price");
  });

  it("covers 38 regions with 36 distinct index slices (two per storefront site)", () => {
    const keys = new Set(
      UBISOFT_REGIONS.flatMap((region) => ubisoftIndexEntries(region, FAKE_KEY)).map(
        (entry) => entry.key,
      ),
    );
    expect(UBISOFT_REGIONS).toHaveLength(38);
    expect(keys.size).toBe(36);
  });

  it("gives regions on one site an identical entry, so a runner that groups regions can share the read", () => {
    expect(ubisoftIndexEntries({ code: "au", currency: "AUD" }, FAKE_KEY)).toEqual(
      ubisoftIndexEntries({ code: "nz", currency: "NZD" }, FAKE_KEY),
    );
  });

  it("refuses a region whose currency does not match its site", () => {
    expect(() => ubisoftListingPlan({ code: "nz", currency: "AUD" })).toThrow(
      /^ubisoft: no site for region nz\/AUD$/,
    );
    expect(ubisoftListingPlan({ code: "nz", currency: "NZD" })).toEqual([UBISOFT_CONFIG_ENTRY]);

    expect(() => ubisoftIndexEntries({ code: "zz", currency: "USD" }, FAKE_KEY)).toThrow(
      /^ubisoft: no site for region zz\/USD$/,
    );
    expect(
      ubisoftIndexEntries({ code: "us", currency: "USD" }, FAKE_KEY).map((entry) => entry.key),
    ).toEqual(["ubisoft:us:Games", "ubisoft:us:DLCs"]);
  });
});

describe("parseUbisoftListing", () => {
  it("reads base, sale price and discount during the France sale", () => {
    const result = parseUbisoftListing(body(fr), { code: "fr", currency: "EUR" });

    expect(result.rejected).toEqual([]);
    expect(result.total).toBe(9);
    expect(priced(result.offers, "678a6d7b5d3e5372206a0640")).toEqual({
      productId: "678a6d7b5d3e5372206a0640",
      status: "priced",
      currency: "EUR",
      initialMinor: 1999,
      finalMinor: 999,
      discountPercent: 50,
      saleEndsAt: null,
      meta: {
        kind: "game",
        title: "Tom Clancy's Rainbow Six Siege - Elite Edition",
        edition: "Elite Edition",
        slug: "tom-clancys-rainbow-six-siege---elite-edition",
        subscriptions: ["UBISOFT_PLUS_CLASSICS"],
      },
    });
    expect(priced(result.offers, "5b06a3994e0165fa45ffdcdf")).toMatchObject({
      initialMinor: 2999,
      finalMinor: 750,
      discountPercent: 75,
    });
    expect(priced(result.offers, "670fe5d873531623d4a15a4e")).toMatchObject({
      finalMinor: 2449,
      discountPercent: 30,
      meta: { kind: "dlc" },
    });
    expect(priced(result.offers, "6a732c5979d838687e489de1")).toMatchObject({
      initialMinor: 1999,
      finalMinor: 1999,
      discountPercent: 0,
    });
  });

  it("marks free-to-play and unpriced upcoming games no_price and skips subscription SKUs", () => {
    const result = parseUbisoftListing(body(fr), { code: "fr", currency: "EUR" });
    const status = Object.fromEntries(
      result.offers.map((offer) => [offer.productId, offer.status]),
    );

    expect(status["69850f86f2b83a7aabb12779"]).toBe("no_price");
    expect(status["6a5940e9f78c815fb4757211"]).toBe("no_price");
    expect(status["693af554f7adb16cf95c7960"]).toBe("no_price");
    expect(status["5ebe5e920d253c3638a9521b"]).toBeUndefined();
    expect(result.offers).toHaveLength(8);
  });

  it("carries Ubisoft+ membership on each offer", () => {
    const result = parseUbisoftListing(body(fr), { code: "fr", currency: "EUR" });
    const members = result.offers
      .filter((offer) => offer.meta?.subscriptions)
      .map((offer) => [offer.productId, offer.meta?.subscriptions]);

    expect(members).toEqual([
      ["678a6d7b5d3e5372206a0640", ["UBISOFT_PLUS_CLASSICS"]],
      ["5b06a3994e0165fa45ffdcdf", ["UBISOFT_PLUS_CLASSICS"]],
      ["67d3f9683e47486df66eb87e", ["UBISOFT_PLUS_PREMIUM"]],
    ]);
  });

  it("leaves out a malformed slug instead of failing the page", () => {
    const hits = [
      { ...fr.hits[0], link: "https://store.ubisoft.com/fr/bad%zz/678a6d7b5d3e5372206a0640.html" },
    ];
    const [offer] = parseUbisoftListing(body({ hits, nbHits: 1 }), {
      code: "fr",
      currency: "EUR",
    }).offers;
    expect(offer.status).toBe("priced");
    expect(offer.meta?.slug).toBeUndefined();
  });

  it("files in-game currency packs as currency", () => {
    const hits = [{ ...fr.hits[1], id: "cccccccccccccccccccccccc", dlcType: "currency" }];
    const [offer] = parseUbisoftListing(body({ hits, nbHits: 1 }), {
      code: "fr",
      currency: "EUR",
    }).offers;
    expect(offer.meta?.kind).toBe("currency");
  });

  it("picks the region's currency out of a multi-currency index", () => {
    const au = parseUbisoftListing(body(anz), { code: "au", currency: "AUD" });
    const nz = parseUbisoftListing(body(anz), { code: "nz", currency: "NZD" });

    expect(priced(au.offers, "5b06a3994e0165fa45ffdcdf")).toMatchObject({
      currency: "AUD",
      finalMinor: 4495,
    });
    expect(priced(nz.offers, "5b06a3994e0165fa45ffdcdf")).toMatchObject({
      currency: "NZD",
      finalMinor: 4999,
    });
  });

  it("keeps zero-decimal currencies whole", () => {
    const jpy = parseUbisoftListing(body(jp), { code: "jp", currency: "JPY" });
    const clp = parseUbisoftListing(body(br), { code: "cl", currency: "CLP" });
    const mxn = parseUbisoftListing(body(br), { code: "mx", currency: "MXN" });

    expect(priced(jpy.offers, "6619637e377f0142317a71c0")).toMatchObject({
      initialMinor: 9790,
      finalMinor: 9790,
    });
    expect(priced(clp.offers, "678a6d7b5d3e5372206a0640")).toMatchObject({ finalMinor: 17999 });
    expect(priced(mxn.offers, "678a6d7b5d3e5372206a0640")).toMatchObject({ finalMinor: 39900 });
  });

  it("writes unavailable only on the store's explicit availability: 0, never from a missing currency", () => {
    const hits = [
      {
        ...fr.hits[0],
        price: { GBP: 7.99 },
        default_price: { GBP: 7.99 },
        promotion_percentage: "",
      },
      { ...fr.hits[1], id: "dddddddddddddddddddddddd" },
      { ...fr.hits[1], id: "dddddddddddddddddddddd00", availability: 0 },
    ];
    const result = parseUbisoftListing(body({ hits, nbHits: 3 }), { code: "gb", currency: "GBP" });

    expect(result.rejected).toEqual([
      { productId: "dddddddddddddddddddddddd", reason: "missing_region_currency" },
    ]);
    expect(
      result.offers.find((offer) => offer.productId === "dddddddddddddddddddddd00")?.status,
    ).toBe("unavailable");
  });

  it("rejects prices it cannot trust instead of guessing", () => {
    const base = fr.hits[0];
    const hits = [
      { ...base, id: "aaaaaaaaaaaaaaaaaaaaaaaa", price: { EUR: 9.999 } },
      {
        ...base,
        id: "bbbbbbbbbbbbbbbbbbbbbbbb",
        price: { EUR: 29.99 },
        default_price: { EUR: 19.99 },
      },
      {
        ...base,
        id: "cccccccccccccccccccccccc",
        price: { EUR: 9.99 },
        default_price: { EUR: 19.99 },
        promotion_percentage: 20,
      },
      { ...base, id: "eeeeeeeeeeeeeeeeeeeeeeee", price: null },
      { ...base, id: "ffffffffffffffffffffffff", default_price: "19.99" },
      { ...base, id: "0000000000000000000000aa", price: {} },
      {
        ...base,
        id: "0000000000000000000000bb",
        price: { USD: 9.99 },
        default_price: { EUR: 19.99, USD: 9.99 },
      },
      { ...base, id: "not-a-catalogue-id" },
    ];
    const result = parseUbisoftListing(body({ hits, nbHits: hits.length }), {
      code: "fr",
      currency: "EUR",
    });

    expect(result.offers).toEqual([]);
    expect(result.rejected.map((r) => [r.productId, r.reason.split(":")[0]])).toEqual([
      ["aaaaaaaaaaaaaaaaaaaaaaaa", "bad_price"],
      ["bbbbbbbbbbbbbbbbbbbbbbbb", "base_below_final"],
      ["cccccccccccccccccccccccc", "discount_mismatch"],
      ["eeeeeeeeeeeeeeeeeeeeeeee", "bad_price_map"],
      ["ffffffffffffffffffffffff", "bad_price_map"],
      ["0000000000000000000000aa", "empty_price_map"],
      ["0000000000000000000000bb", "missing_region_currency"],
      ["not-a-catalogue-id", "bad_id"],
    ]);
  });

  it("fails a slice over the hit cap before anything commits", () => {
    const region = { code: "jp", currency: "JPY" };
    expect(() => parseUbisoftListing(body({ ...jp, nbHits: 1200 }), region)).toThrow(
      "broken_ubisoft:slice_over_cap:3/1200",
    );
  });

  it("fails as broken, never as a block, on a body that is not index JSON or an Algolia error", () => {
    const region = { code: "fr", currency: "EUR" };
    const signal = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return error instanceof FetchFailure ? [error.signal, error.blocked] : error;
      }
    };
    expect(signal(() => parseUbisoftListing("<html>config page</html>", region))).toEqual([
      "broken_ubisoft:not_index_json",
      false,
    ]);
    expect(signal(() => parseUbisoftListing(JSON.stringify({ results: [] }), region))).toEqual([
      "broken_ubisoft:index_shape",
      false,
    ]);
    expect(
      signal(() =>
        parseUbisoftListing(
          JSON.stringify({ message: "Invalid Application-ID or API key", status: 403 }),
          region,
        ),
      ),
    ).toEqual(["broken_ubisoft:Invalid Application-ID or API key", false]);
  });

  it("fails a slice with no valid price in the region's currency, and rejects products missing it", () => {
    const many = (count: number, price: Record<string, number | null>) =>
      Array.from({ length: count }, (_, i) => ({
        ...jp.hits[0],
        id: i.toString(16).padStart(24, "0"),
        price,
        default_price: price,
      }));
    const mx = { code: "mx", currency: "MXN" };
    expect(() =>
      parseUbisoftListing(body({ hits: many(60, { BRL: 9.99 }), nbHits: 60 }), mx),
    ).toThrow("broken_ubisoft:currency_mismatch:mx/MXN");
    const nullMxn = [
      ...many(59, { BRL: 9.99 }),
      { ...many(1, { BRL: 9.99, MXN: null })[0], id: "ffffffffffffffffffffff00" },
    ];
    expect(() => parseUbisoftListing(body({ hits: nullMxn, nbHits: 60 }), mx)).toThrow(
      "broken_ubisoft:currency_mismatch:mx/MXN",
    );

    const sparse = [
      ...many(59, { BRL: 9.99 }),
      { ...many(1, { BRL: 9.99, MXN: 99 })[0], id: "ffffffffffffffffffffff00" },
    ];
    const parsed = parseUbisoftListing(body({ hits: sparse, nbHits: 60 }), mx);
    expect(parsed.offers.map((offer) => offer.status)).toEqual(["priced"]);
    expect(parsed.rejected).toHaveLength(59);
  });
});

describe("classifyUbisoftResponse", () => {
  it("blocks on throttling and errors, and calls a rejected key, a redirect or an unknown page broken", () => {
    expect(classifyUbisoftResponse({ status: 200, body: body(jp) })).toBe("ok");
    expect(
      classifyUbisoftResponse({
        status: 403,
        body: '{"message":"Invalid Application-ID or API key","status":403}',
      }),
    ).toBe("broken");
    expect(classifyUbisoftResponse({ status: 429, body: '{"message":"Too many requests"}' })).toBe(
      "blocked",
    );
    expect(classifyUbisoftResponse({ status: 200, body: "<html>new layout</html>" })).toBe(
      "broken",
    );
    expect(classifyUbisoftResponse({ status: 503, body: "<html>challenge</html>" })).toBe(
      "blocked",
    );
    expect(classifyUbisoftResponse({ status: 200, body: CONFIG_PAGE })).toBe("ok");
    expect(classifyUbisoftResponse({ status: 302, body: "" })).toBe("broken");
  });
});

describe("extractUbisoftSearchConfig", () => {
  it("reads the public search key from a store page", () => {
    expect(extractUbisoftSearchConfig(CONFIG_PAGE)).toEqual({
      appId: "XELY3U4LOD",
      searchKey: FAKE_KEY,
    });
    expect(extractUbisoftSearchConfig("<html></html>")).toBeNull();
  });
});

describe("createUbisoftAdapter", () => {
  it("is a direct store_api listing adapter", () => {
    const adapter = createUbisoftAdapter();
    expect(adapter).toMatchObject({
      store: "ubisoft",
      route: "store_api",
      fetchStep: "direct",
      apiSellable: true,
      mode: "listing",
    });
    expect(adapter.listingPlan({ code: "us", currency: "USD" })).toHaveLength(1);
    expect(adapter.productIdPattern.test("678a6d7b5d3e5372206a0640")).toBe(true);
    expect(adapter.productIdPattern.test("../678a6d7b5d3e5372206a0640")).toBe(false);
    expect(adapter.productUrl("678a6d7b5d3e5372206a0640", "nz")).toBe(
      "https://store.ubisoft.com/anz/678a6d7b5d3e5372206a0640.html",
    );
  });
});

describe("ubisoftCanary", () => {
  const hit = (id: string, price: Record<string, number>) => ({
    ...jp.hits[0],
    id,
    price,
    default_price: price,
  });
  const index = (count: number, price: Record<string, number>, withCanary = true) => {
    const hits = Array.from({ length: count }, (_, i) =>
      hit(i.toString(16).padStart(24, "0"), price),
    );
    if (withCanary) hits.push(hit(UBISOFT_CANARY_PRODUCT, price));
    return body({ hits, nbHits: hits.length });
  };
  const reader = (us: string, latam: string) => {
    const urls: string[] = [];
    const read = async (entry: { url: string }) => {
      urls.push(entry.url);
      if (entry.url === UBISOFT_CONFIG_ENTRY.url) return CONFIG_PAGE;
      return entry.url.includes("production__us_") ? us : latam;
    };
    return { urls, read };
  };

  it("reads the config page and both slices of the US and LATAM indexes once each, and passes on healthy sites", async () => {
    const { urls, read } = reader(index(600, { USD: 9.99 }), index(600, { BRL: 49.99, MXN: 199 }));
    expect(await ubisoftCanary(read)).toEqual({
      failures: [],
      storeCalls: 5,
      productsChecked: 3 * 601,
    });
    expect(urls).toHaveLength(5);
  });

  it("counts distinct products, so repeated SKUs cannot pass a thin index", async () => {
    const repeated = body({
      hits: Array.from({ length: 600 }, () => hit(UBISOFT_CANARY_PRODUCT, { USD: 9.99 })),
      nbHits: 600,
    });
    const { read } = reader(repeated, index(600, { BRL: 49.99, MXN: 199 }));
    expect((await ubisoftCanary(read)).failures).toEqual(["us: only 1 distinct priced products"]);
  });

  it("reports a missing HOT product, and fails on a LATAM index that lost a region's currency", async () => {
    const { read } = reader(index(600, { USD: 9.99 }, false), index(600, { BRL: 49.99, MXN: 199 }));
    expect((await ubisoftCanary(read)).failures).toEqual([
      `us: ${UBISOFT_CANARY_PRODUCT} missing or unpriced`,
    ]);

    const noMxn = reader(index(600, { USD: 9.99 }), index(600, { BRL: 49.99 }));
    await expect(ubisoftCanary(noMxn.read)).rejects.toThrow(
      "broken_ubisoft:currency_mismatch:mx/MXN",
    );
  });

  it("is registered behind the canary gate with a 6 h sweep", () => {
    expect(adapterFor("ubisoft")).toBe(ubisoftAdapter);
    expect(ubisoftAdapter).toMatchObject({ mode: "listing", sweepEveryMs: 6 * 3_600_000 });
  });
});
