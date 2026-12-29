import { describe, expect, it } from "vitest";
import dealsCa from "../fixtures/eshop/algolia-deals-ca.json";
import sliceUs from "../fixtures/eshop/algolia-slice-us.json";
import priceApiGb from "../fixtures/eshop/price-api-gb.json";
import solrDe from "../fixtures/eshop/solr-de-de.json";
import solrGb from "../fixtures/eshop/solr-en-gb.json";
import { ADAPTERS } from "../../src/prices/engine";
import type { PlanEntry } from "../../src/prices/types";
import { MAX_BODY_BYTES } from "../../src/prices/refresh";
import { eshopAdapter } from "../../src/stores/eshop/adapter";
import { HOUR_MS } from "../../src/stores/shared";
import { parseAlgoliaResults, parsePriceApi, parseSolrPage } from "../../src/stores/eshop/parse";
import {
  ALGOLIA_QUERIES_PER_REQUEST,
  algoliaRequests,
  ESHOP_REGIONS,
  priceApiPlan,
  seedSlices,
  SLICE_FACETS,
  sliceFilters,
  sliceFromFilters,
  solrFollowPages,
  solrRequest,
  splitSlice,
  sweepRequestCount,
  type EshopRegion,
  type Slice,
} from "../../src/stores/eshop/plan";
import seeds from "../../src/stores/eshop/seeds.json";

function region(code: string): EshopRegion {
  const found = ESHOP_REGIONS.find((r) => r.code === code);
  if (found === undefined) {
    throw new Error(code);
  }
  return found;
}

const US = region("us");
const CA = region("ca");
const GB = region("gb");
const DE = region("de");
const NOW = Date.UTC(2026, 11, 2, 20, 10);

function multi(result: object, slice: Slice): string {
  const params = new URLSearchParams({
    query: "",
    hitsPerPage: "1000",
    filters: sliceFilters(slice),
  });
  return JSON.stringify({ results: [{ ...result, params: params.toString() }] });
}

const SLICE_5999: Slice = { scope: "all", lo: 5999, hi: 5999, facets: [] };

describe("eShop Algolia slices", () => {
  it("round-trips every slice shape through the filters Algolia echoes back", () => {
    const slices: Slice[] = [
      SLICE_5999,
      { scope: "deals", lo: 0, hi: 999, facets: [] },
      {
        scope: "all",
        lo: 499,
        hi: 499,
        facets: ["E", null, "Nintendo Switch", "Single player", "Role playing"],
      },
      { scope: "all", lo: 0, hi: 0, facets: [null] },
    ];
    for (const slice of slices) {
      expect(sliceFromFilters(sliceFilters(slice))).toEqual(slice);
    }
    expect(sliceFromFilters("topLevelCategory:Games AND evil:1")).toBeNull();
  });

  it("covers products without a facet value with a NOT-all clause", () => {
    expect(sliceFilters({ scope: "all", lo: 499, hi: 499, facets: [null] })).toBe(
      'topLevelCategory:Games AND eshopDetails.regularPrice:4.99 TO 4.99 AND NOT contentRatingCode:"E" AND NOT contentRatingCode:"E10" AND NOT contentRatingCode:"T" AND NOT contentRatingCode:"M" AND NOT contentRatingCode:"RP"',
    );
  });

  it("halves a price range, then cuts a single price by the next facet, then gives up", () => {
    expect(splitSlice({ scope: "all", lo: 0, hi: 999, facets: [] })).toEqual([
      { scope: "all", lo: 0, hi: 499, facets: [] },
      { scope: "all", lo: 500, hi: 999, facets: [] },
    ]);
    const byRating = splitSlice({ scope: "all", lo: 499, hi: 499, facets: [] });
    expect(byRating?.map((s) => s.facets)).toEqual([["E"], ["E10"], ["T"], ["M"], ["RP"], [null]]);
    expect(
      splitSlice({ scope: "all", lo: 499, hi: 499, facets: SLICE_FACETS.map(() => null) }),
    ).toBeNull();
  });

  it("puts at most 3 slices in one multi-query POST", () => {
    const slices = seedSlices(US, "all");
    const plan = algoliaRequests(US, slices);
    expect(plan).toHaveLength(Math.ceil(slices.length / 3));
    const body = JSON.parse(plan[0].init?.body ?? "{}");
    expect(body.requests).toHaveLength(3);
    expect(new URLSearchParams(body.requests[0].params).get("attributesToRetrieve")).toContain(
      "eshopDetails.regularPrice",
    );
    expect(body.requests[0].indexName).toBe("store_all_products_en_us");
    expect(new URLSearchParams(body.requests[0].params).get("hitsPerPage")).toBe("1000");
    expect(plan[0].init?.headers?.["x-algolia-application-id"]).toBe("U3B6GR4UA3");
    expect(() => algoliaRequests(GB, slices)).toThrow(RangeError);
  });

  it("keeps every committed seed row valid for the current facet list", () => {
    for (const [code, scopes] of Object.entries(seeds)) {
      for (const rows of Object.values(scopes)) {
        for (const [lo, hi, facets = []] of rows as [number, number, (string | null)[]?][]) {
          expect(lo, code).toBeLessThanOrEqual(hi);
          expect(facets.length).toBeLessThanOrEqual(SLICE_FACETS.length);
          facets.forEach((value, depth) => {
            if (value !== null) {
              expect(SLICE_FACETS[depth].values).toContain(value);
            }
          });
        }
      }
    }
  });

  it("sizes a sweep from the seeds", () => {
    expect(sweepRequestCount(US, "all")).toBe(Math.ceil(seeds.us.all.length / 3));
    expect(sweepRequestCount(US, "deals")).toBe(Math.ceil(seeds.us.deals.length / 3));
    expect(sweepRequestCount(GB, "all", 34763)).toBe(7);
  });
});

describe("eShop Algolia parse", () => {
  const page = parseAlgoliaResults(multi(sliceUs, SLICE_5999), US, NOW);
  const byId = new Map(page.offers.map((o) => [o.productId, o]));

  it("reads an active discount with its end date", () => {
    expect(byId.get("70010000112254")).toMatchObject({
      status: "priced",
      currency: "USD",
      initialMinor: 5999,
      finalMinor: 3899,
      discountPercent: 35,
      saleEndsAt: Date.parse("2026-12-17T07:59:59Z"),
    });
  });

  it("reads regular prices, DLC and bundles, and leaves free titles unpriced", () => {
    expect(byId.get("70010000130792")).toMatchObject({
      initialMinor: 5999,
      finalMinor: 5999,
      saleEndsAt: null,
    });
    expect(byId.get("70050000082370")).toMatchObject({ initialMinor: 1999, meta: { kind: "dlc" } });
    expect(byId.get("70070000027899")).toMatchObject({ meta: { kind: "bundle" } });
    expect(byId.get("70010000116685")?.status).toBe("no_price");
    expect(page.rejected).toEqual([]);
    expect(page.next).toEqual([]);
  });

  it("ignores a discount that has not started or has ended", () => {
    const before = parseAlgoliaResults(
      multi(sliceUs, SLICE_5999),
      US,
      Date.parse("2026-12-01T00:00:00Z"),
    );
    expect(before.offers.find((o) => o.productId === "70010000112254")).toMatchObject({
      finalMinor: 5999,
      discountPercent: 0,
    });
    const after = parseAlgoliaResults(
      multi(sliceUs, SLICE_5999),
      US,
      Date.parse("2026-12-18T00:00:00Z"),
    );
    expect(after.offers.find((o) => o.productId === "70010000112254")).toMatchObject({
      finalMinor: 5999,
    });
  });

  it("reads CAD and rejects a currency that is not the region's", () => {
    const deals: Slice = { scope: "deals", lo: 0, hi: 100_000, facets: [] };
    expect(parseAlgoliaResults(multi(dealsCa, deals), CA, NOW).offers[0]).toMatchObject({
      currency: "CAD",
      initialMinor: 11499,
      finalMinor: 8049,
    });
    expect(parseAlgoliaResults(multi(dealsCa, deals), US, NOW).rejected[0].reason).toBe(
      "currency_mismatch",
    );
  });

  it("splits a slice that hit the 1,000-hit cap and keeps its hits", () => {
    const hit = sliceUs.hits[1];
    const capped = { ...sliceUs, nbHits: 3561, hits: Array.from({ length: 1000 }, () => hit) };
    const slice: Slice = { scope: "all", lo: 499, hi: 499, facets: [] };
    const result = parseAlgoliaResults(multi(capped, slice), US, NOW);
    expect(result.next).toEqual([splitSlice(slice)]);
    expect(result.offers).toHaveLength(1000);
  });

  it("fails the page on an overflow no facet can split", () => {
    const hit = sliceUs.hits[1];
    const capped = { ...sliceUs, nbHits: 1001, hits: Array.from({ length: 1000 }, () => hit) };
    const deepest: Slice = { scope: "all", lo: 499, hi: 499, facets: SLICE_FACETS.map(() => null) };
    expect(() => parseAlgoliaResults(multi(capped, deepest), US, NOW)).toThrow(
      expect.objectContaining({ signal: "broken_slice_overflow", blocked: false }),
    );
  });

  it("fails the page, for a retry, when a result holds fewer hits than it reports", () => {
    const short = {
      ...sliceUs,
      nbHits: 600,
      hits: Array.from({ length: 500 }, () => sliceUs.hits[1]),
    };
    expect(() => parseAlgoliaResults(multi(short, SLICE_5999), US, NOW)).toThrow(
      expect.objectContaining({ signal: "short_result", blocked: false }),
    );
  });

  it("counts malformed hits as rejections", () => {
    const withNulls = { ...sliceUs, nbHits: 7, hits: [...sliceUs.hits, null, 3] };
    const page = parseAlgoliaResults(multi(withNulls, SLICE_5999), US, NOW);
    expect(page.rejected.filter((r) => r.reason === "malformed_hit")).toHaveLength(2);
  });

  it("rejects a sale with an unreadable date instead of treating it as open-ended", () => {
    const [onSale, ...rest] = sliceUs.hits;
    const broken = {
      ...onSale,
      eshopDetails: { ...onSale.eshopDetails, discountPriceEnd: "invalid" },
    };
    const page = parseAlgoliaResults(
      multi({ ...sliceUs, hits: [broken, ...rest] }, SLICE_5999),
      US,
      Date.parse("2026-12-18T00:00:00Z"),
    );
    expect(page.rejected).toContainEqual({
      productId: onSale.nsuid,
      reason: "bad_sale_date",
      meta: expect.objectContaining({ title: onSale.title }),
    });
  });

  it("flags a body that is not a multi-query response", () => {
    expect(parseAlgoliaResults("<html>", US, NOW).rejected).toEqual([
      { productId: "*", reason: "malformed_body" },
    ]);
  });
});

describe("eShop Nintendo Europe index", () => {
  it("plans 5,000-doc pages sorted by id, and the rest from numFound", () => {
    const first = new URL(solrRequest(GB, "all", 0).url);
    expect(first.pathname).toBe("/en/select");
    expect(first.searchParams.get("rows")).toBe("5000");
    expect(first.searchParams.get("sort")).toBe("fs_id asc");
    const rest = solrFollowPages(GB, "all", 34763);
    expect(rest).toHaveLength(6);
    expect(new URL(rest[5].url).searchParams.get("start")).toBe("30000");
    expect(new URL(solrRequest(DE, "deals", 0).url).searchParams.get("fq")).toContain(
      "price_has_discount_b:true",
    );
  });

  it("reads GBP prices, skips physical-only docs and leaves free titles unpriced", () => {
    const page = parseSolrPage(JSON.stringify(solrGb), GB);
    expect(page.total).toBe(solrGb.response.numFound);
    const byId = new Map(page.offers.map((o) => [o.productId, o]));
    expect(byId.get("70010000033557")).toMatchObject({
      currency: "GBP",
      initialMinor: 3349,
      finalMinor: 2009,
      discountPercent: 40,
    });
    expect(byId.get("70010000000691")).toMatchObject({
      initialMinor: 1349,
      finalMinor: 1349,
      meta: { edition: "Ultimate Edition" },
    });
    expect(byId.get("70050000000583")).toMatchObject({ initialMinor: 249, meta: { kind: "dlc" } });
    expect(byId.get("70010000000458")?.status).toBe("no_price");
    expect(page.offers).toHaveLength(4);
    expect(page.rejected).toEqual([]);
  });

  it("defers a group doc even when one of its ids is malformed", () => {
    const doc = {
      nsuid_txt: ["70010000000126", "bad"],
      title: "Group",
      type: "GAME",
      price_regular_f: 72.48,
    };
    const page = parseSolrPage(
      JSON.stringify({ response: { numFound: 1, start: 0, docs: [doc] } }),
      GB,
    );
    expect(page.offers).toEqual([]);
    expect(page.deferred).toEqual(["70010000000126"]);
  });

  it("leaves the sale end out of a Solr discount, so the price API's end is kept", () => {
    const page = parseSolrPage(JSON.stringify(solrGb), GB);
    expect(page.offers.find((o) => o.productId === "70010000033557")).not.toHaveProperty(
      "saleEndsAt",
    );
  });

  it("defers multi-nsuid docs, whose price is the group's, to the price API", () => {
    const doc = {
      nsuid_txt: ["70010000000126", "70070000016292"],
      title: "Mario Kart 8 Deluxe",
      type: "GAME",
      price_regular_f: 72.48,
      price_has_discount_b: false,
    };
    const page = parseSolrPage(JSON.stringify({ response: { numFound: 1, docs: [doc] } }), GB);
    expect(page.offers).toEqual([]);
    expect(page.deferred).toEqual(["70010000000126", "70070000016292"]);
  });

  it("reads EUR for Germany", () => {
    expect(parseSolrPage(JSON.stringify(solrDe), DE).offers[0]).toMatchObject({
      currency: "EUR",
      initialMinor: 3999,
      finalMinor: 2399,
    });
  });
});

describe("eShop price API (home line)", () => {
  const requested = priceApiGb.prices.map(({ title_id }) => String(title_id));
  it("plans 50 nsuids per request and refuses anything else", () => {
    const ids = Array.from({ length: 120 }, (_, i) => `700100000${String(i).padStart(5, "0")}`);
    const plan = priceApiPlan(GB, ids);
    expect(plan).toHaveLength(3);
    const url = new URL(plan[0].url);
    expect(url.host).toBe("api.ec.nintendo.com");
    expect(url.searchParams.get("country")).toBe("GB");
    expect(url.searchParams.get("ids")?.split(",")).toHaveLength(50);
    expect(() => priceApiPlan(GB, ["1,2"])).toThrow(RangeError);
    expect(() => priceApiPlan(US, ids)).toThrow(RangeError);
  });

  it("reads the sale end date and marks unknown titles unavailable", () => {
    const result = parsePriceApi(JSON.stringify(priceApiGb), GB, NOW, requested);
    expect(result.offers).toEqual([
      { productId: "70010000096829", status: "unavailable" },
      {
        productId: "70010000033557",
        status: "priced",
        currency: "GBP",
        initialMinor: 3349,
        finalMinor: 2009,
        discountPercent: 40,
        saleEndsAt: Date.parse("2026-12-06T23:59:59Z"),
      },
    ]);
  });

  it("rejects a price API sale with an unreadable date", () => {
    const [, onSale] = priceApiGb.prices;
    const broken = {
      ...priceApiGb,
      prices: [
        { ...onSale, discount_price: { ...onSale.discount_price, end_datetime: "invalid" } },
      ],
    };
    expect(parsePriceApi(JSON.stringify(broken), GB, NOW, requested).rejected).toEqual([
      { productId: "70010000033557", reason: "bad_sale_date" },
    ]);
  });

  it("unwraps the browser's JSON viewer", () => {
    const wrapped = `<html><body><pre>${JSON.stringify(priceApiGb).replaceAll('"', "&quot;")}</pre></body></html>`;
    expect(parsePriceApi(wrapped, GB, NOW, requested).offers).toHaveLength(2);
    expect(parsePriceApi("<html>Access Denied</html>", GB, NOW, requested).rejected[0].reason).toBe(
      "malformed_body",
    );
  });

  it("rejects the wrong market, mixed currency and repeated requested IDs", () => {
    const [notFound, onSale] = priceApiGb.prices;
    expect(parsePriceApi(JSON.stringify(priceApiGb), DE, NOW, requested).rejected).toEqual([
      { productId: "*", reason: "wrong_price_market" },
    ]);
    const wrongCurrency = {
      ...onSale,
      discount_price: { ...onSale.discount_price, currency: "EUR" },
    };
    const body = JSON.stringify({
      ...priceApiGb,
      prices: [wrongCurrency, notFound, notFound, { ...onSale, title_id: 70010000000001 }],
    });
    expect(parsePriceApi(body, GB, NOW, requested)).toEqual({
      offers: [],
      rejected: [
        { productId: "70010000033557", reason: "currency_mismatch" },
        { productId: "70010000096829", reason: "duplicate_id" },
      ],
    });
  });
});

describe("eShop adapter", () => {
  it("sweeps Algolia regions by seed slices and Solr regions from page 0", () => {
    expect(eshopAdapter.listingPlan(US)).toHaveLength(Math.ceil(seeds.us.all.length / 3));
    expect(eshopAdapter.hotListingPlan?.(US)).toHaveLength(Math.ceil(seeds.us.deals.length / 3));
    expect(eshopAdapter.listingPlan(GB).map((e) => e.key)).toEqual(["eshop:all:gb:p0"]);
    expect(eshopAdapter.hotListingPlan?.(DE).map((e) => e.key)).toEqual(["eshop:deals:de:p0"]);
  });

  it("plans Solr pages after page 0 only, and splits overflowing Algolia slices into new requests", () => {
    const first = eshopAdapter.parseListing(
      solrPage(12000, 0, 5000),
      GB,
      solrRequest(GB, "all", 0),
    );
    expect(first.next?.map((e) => e.key)).toEqual(["eshop:all:gb:p1", "eshop:all:gb:p2"]);
    expect(
      eshopAdapter.parseListing(solrPage(12000, 5000, 5000), GB, solrRequest(GB, "all", 1)).next,
    ).toBeUndefined();

    const hit = sliceUs.hits[1];
    const slice: Slice = { scope: "all", lo: 499, hi: 499, facets: [] };
    const capped = multi(
      { ...sliceUs, nbHits: 3561, hits: Array.from({ length: 1000 }, () => hit) },
      slice,
    );
    const split = eshopAdapter.parseListing(capped, US, algoliaRequests(US, [slice])[0]);
    expect(split.next?.map((e) => JSON.parse(e.init?.body ?? "{}").requests.length)).toEqual([
      3, 3,
    ]);
  });

  it("fails a Solr page that starts elsewhere or is short, so later pages cannot shift", () => {
    expect(() =>
      eshopAdapter.parseListing(solrPage(12000, 0, 4000), GB, solrRequest(GB, "all", 0)),
    ).toThrow(expect.objectContaining({ signal: "short_page" }));
    expect(() =>
      eshopAdapter.parseListing(solrPage(12000, 5000, 5000), GB, solrRequest(GB, "all", 0)),
    ).toThrow(expect.objectContaining({ signal: "short_page" }));
    expect(() =>
      eshopAdapter.parseListing(solrPage(12000, 10000, 2000), GB, solrRequest(GB, "all", 2)),
    ).not.toThrow();
  });

  it("reads a valid Solr page with nothing to price as a success, not an empty page", () => {
    const groups = {
      response: {
        numFound: 2,
        start: 0,
        docs: [
          {
            nsuid_txt: ["70010000000126", "70070000016292"],
            title: "Bundle",
            type: "GAME",
            price_regular_f: 72.48,
          },
          { title: "Physical only", type: "GAME", price_regular_f: 49.99 },
        ],
      },
    };
    const single = { nsuid_txt: ["70010000000001"], title: "Single", type: "GAME" };
    const cases = [
      {
        name: "only skipped documents",
        extra: [],
        expected: { offers: [], rejected: [], total: undefined, confirmedEmpty: true },
      },
      {
        name: "a rejected price among skipped documents",
        extra: [{ ...single, price_regular_f: "49.99" }],
        expected: {
          offers: [],
          rejected: [{ productId: "70010000000001", reason: "non_numeric_price" }],
          total: 3,
          confirmedEmpty: undefined,
        },
      },
      {
        name: "a free title among skipped documents",
        extra: [{ ...single, price_regular_f: 0 }],
        expected: {
          offers: [
            {
              productId: "70010000000001",
              status: "no_price",
              meta: { title: "Single", kind: "game" },
            },
          ],
          rejected: [],
          total: 3,
          confirmedEmpty: undefined,
        },
      },
    ];
    for (const { name, extra, expected } of cases) {
      const docs = [...groups.response.docs, ...extra];
      const result = eshopAdapter.parseListing(
        JSON.stringify({ response: { numFound: docs.length, start: 0, docs } }),
        GB,
        solrRequest(GB, "all", 0),
      );
      expect(
        {
          offers: result.offers,
          rejected: result.rejected,
          total: result.total,
          confirmedEmpty: result.confirmedEmpty,
        },
        name,
      ).toEqual(expected);
    }
  });

  it("links to Nintendo's own product pages", () => {
    expect(eshopAdapter.productUrl("70010000130792", "us")).toBe(
      "https://www.nintendo.com/us/store/products/70010000130792/",
    );
    expect(eshopAdapter.productUrl("70010000096829", "ca")).toBe(
      "https://www.nintendo.com/en-ca/store/products/70010000096829/",
    );
    expect(eshopAdapter.productUrl("70010000033557", "de")).toBe(
      "https://ec.nintendo.com/DE/de/titles/70010000033557",
    );
    expect(eshopAdapter.productIdPattern.test("70010000033557")).toBe(true);
  });

  it("passes the canary when both sale listings parse and hold discounts, and fails on a block page", async () => {
    const ok = await eshopAdapter.canary(
      async (entry) =>
        entry.url.includes("algolia")
          ? echo(entry, sliceUs)
          : JSON.stringify({
              response: { numFound: 1, start: 0, docs: solrGb.response.docs.slice(0, 1) },
            }),
      NOW,
    );
    expect(ok.failures).toEqual([]);
    expect(ok.storeCalls).toBe(2);

    const blocked = await eshopAdapter.canary(async () => "<html>Access Denied</html>", NOW);
    expect(blocked.failures).toEqual(["us deals parse rate 0/1", "gb deals parse rate 0/1"]);
  });

  it("passes the canary when the deals page also lists one game at two prices", async () => {
    const [sale] = solrGb.response.docs;
    const disputed = { ...sale, nsuid_txt: ["70010000990001"] };
    const docs = [sale, disputed, { ...disputed, price_has_discount_b: false }];
    const result = await eshopAdapter.canary(
      async (entry) =>
        entry.url.includes("algolia")
          ? echo(entry, sliceUs)
          : JSON.stringify({ response: { numFound: docs.length, start: 0, docs } }),
      NOW,
    );
    expect(result.failures).toEqual([]);
  });

  it("fails the canary when the only discounts are DLC", async () => {
    const dlcOnly = sliceUs.hits.map((hit) => ({ ...hit, dlcType: "Individual" }));
    const result = await eshopAdapter.canary(
      async (entry) =>
        entry.url.includes("algolia")
          ? echo(entry, { ...sliceUs, hits: dlcOnly })
          : JSON.stringify({
              response: {
                numFound: 1,
                start: 0,
                docs: [{ ...solrGb.response.docs[0], type: "DLC" }],
              },
            }),
      NOW,
    );
    expect(result.failures).toEqual([
      "us deals listing has no discounted game",
      "gb deals listing has no discounted game",
    ]);
  });

  it("is registered with real cadences (no import-order NaN)", () => {
    expect(ADAPTERS.eshop).toBe(eshopAdapter);
    expect(eshopAdapter.sweepEveryMs).toBe(6 * HOUR_MS);
    expect(eshopAdapter.hotSweepEveryMs).toBe(3 * HOUR_MS);
  });

  it("keeps the largest planned Algolia response under the runner's read limit", () => {
    const hit = {
      nsuid: "70010000000000",
      objectID: "7100000000",
      title: "ゲ".repeat(200),
      dlcType: "ROM Bundle",
      eshopDetails: {
        regularPrice: 99.99,
        discountPrice: 49.99,
        discountPriceStart: "2026-11-19T08:00:00Z",
        discountPriceEnd: "2026-12-03T07:59:59Z",
        currency: "USD",
        isPurchasable: true,
      },
    };
    const result = {
      ...sliceUs,
      nbHits: 1000,
      hits: Array.from({ length: 1000 }, () => hit),
      params: "x".repeat(2000),
    };
    const body = JSON.stringify({
      results: Array.from({ length: ALGOLIA_QUERIES_PER_REQUEST }, () => result),
    });
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(MAX_BODY_BYTES);
  });

  it("fails a request whose results do not match the slices it asked for", () => {
    const [entry] = algoliaRequests(US, seedSlices(US, "all"));
    const full = JSON.parse(echo(entry, sliceUs)) as { results: object[] };
    const dropped = JSON.stringify({ results: full.results.slice(1) });
    expect(() => eshopAdapter.parseListing(dropped, US, entry)).toThrow(
      expect.objectContaining({ signal: "short_result" }),
    );
    expect(() => eshopAdapter.parseListing(JSON.stringify({ results: [] }), US, entry)).toThrow(
      expect.objectContaining({ signal: "short_result" }),
    );
    expect(
      eshopAdapter.parseListing(echo(entry, sliceUs), US, entry).offers.length,
    ).toBeGreaterThan(0);
  });

  it("reports no total on a follow-up Solr page that runs past a shrinking total", () => {
    const result = eshopAdapter.parseListing(
      solrPage(9999, 10000, 0),
      GB,
      solrRequest(GB, "all", 2),
    );
    expect(result.offers).toEqual([]);
    expect(result.total).toBeUndefined();
    expect(result.confirmedEmpty).toBe(true);
  });

  it("reads further US deals requests until one holds a discounted game", async () => {
    const regular = sliceUs.hits.filter((hit) => !hit.eshopDetails?.discountPrice);
    const reads: string[] = [];
    const result = await eshopAdapter.canary(async (entry) => {
      reads.push(entry.key);
      if (!entry.url.includes("algolia")) {
        return JSON.stringify({
          response: { numFound: 1, start: 0, docs: solrGb.response.docs.slice(0, 1) },
        });
      }
      const last =
        reads.filter((key) => key.startsWith("eshop:deals:us")).length ===
        eshopAdapter.hotListingPlan(US).length;
      return echo(entry, last ? sliceUs : { ...sliceUs, nbHits: regular.length, hits: regular });
    }, NOW);
    expect(result.failures).toEqual([]);
    expect(result.storeCalls).toBe(eshopAdapter.hotListingPlan(US).length + 1);
  });

  it("refuses to plan Solr pages from an impossible total", () => {
    const huge = JSON.stringify({
      response: { ...JSON.parse(solrPage(10, 0, 5000)).response, numFound: 1_000_000_000 },
    });
    expect(() => eshopAdapter.parseListing(huge, GB, solrRequest(GB, "all", 0))).toThrow(
      expect.objectContaining({ signal: "broken_solr_total", blocked: false }),
    );
  });

  it("fails the canary, without throwing, on a short probe", async () => {
    const result = await eshopAdapter.canary(
      async (entry) =>
        entry.url.includes("algolia") ? JSON.stringify({ results: [] }) : solrPage(12000, 0, 10),
      NOW,
    );
    expect(result.failures).toEqual(["us deals short_result", "gb deals short_page"]);
  });

  it("covers every price and every facet value in the committed seeds", () => {
    for (const [code, scopes] of Object.entries(seeds)) {
      for (const [scope, rows] of Object.entries(scopes)) {
        const slices = (rows as [number, number, (string | null)[]?][]).map(
          ([lo, hi, facets = []]) => ({ lo, hi, facets }),
        );
        expect(seedCovers(slices), `${code} ${scope}`).toBe(true);
      }
    }
  });
});

function seedCovers(slices: { lo: number; hi: number; facets: (string | null)[] }[]): boolean {
  const ranges = new Map<string, (string | null)[][]>();
  for (const { lo, hi, facets } of slices) {
    const key = `${lo}-${hi}`;
    ranges.set(key, [...(ranges.get(key) ?? []), facets]);
  }
  const sorted = [...ranges.keys()]
    .map((k) => k.split("-").map(Number))
    .sort((a, b) => a[0] - b[0]);
  let next = 0;
  for (const [lo, hi] of sorted) {
    if (lo !== next) return false;
    next = hi + 1;
  }
  if (next !== 100_001) return false;
  const covers = (paths: (string | null)[][], depth: number): boolean => {
    if (paths.some((p) => p.length === depth)) return paths.length === 1;
    const values = [...SLICE_FACETS[depth].values, null];
    return values.every((value) => {
      const children = paths.filter((p) => p[depth] === value);
      return children.length > 0 && covers(children, depth + 1);
    });
  };
  return [...ranges.values()].every((paths) => covers(paths, 0));
}

function echo(entry: PlanEntry, result: object): string {
  const requests = (JSON.parse(entry.init?.body ?? "{}") as { requests: { params: string }[] })
    .requests;
  return JSON.stringify({
    results: requests.map((request) => ({ ...result, params: request.params })),
  });
}

function solrPage(numFound: number, start: number, count: number): string {
  const template = solrGb.response.docs[1];
  const docs = Array.from({ length: count }, (_, i) => ({
    ...template,
    nsuid_txt: [`7001${String(start + i).padStart(10, "0")}`],
  }));
  return JSON.stringify({ response: { numFound, start, docs } });
}
