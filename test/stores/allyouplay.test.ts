import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { PlanEntry, Region } from "../../src/prices/types";
import { allyouplayAdapter, allyouplayCanary, classifyAllyouplay } from "../../src/stores/allyouplay/adapter";
import { parseHits, parseKeyResponse, parseQueries } from "../../src/stores/allyouplay/parse";
import {
  ALLYOUPLAY_KEY_URL,
  ALLYOUPLAY_QUERIES_URL,
  ALLYOUPLAY_REGIONS,
  QUERIES_PER_REQUEST,
  SLICE_TOP,
  SLICE_WIDTH,
  queryEntries,
  queryParams,
  sliceOf,
  sweepSlices,
} from "../../src/stores/allyouplay/plan";
import key from "../fixtures/allyouplay/key.json";
import usFullQ0 from "../fixtures/allyouplay/us_full_q0.json";

// Live fixtures from 2026-12-03: the config's key is replaced by a dummy, and one id slice's
// page 0 is trimmed to a hit of each kind (USD prices only).

const region = (code: string): Region => ALLYOUPLAY_REGIONS.find((candidate) => candidate.code === code)!;
const us = region("us");
const keyBody = JSON.stringify(key);
const sliceEntry = (lo: number): PlanEntry =>
  queryEntries(us, "full", key.SecuredApiKey, [{ lo, hi: lo + SLICE_WIDTH, page: 0 }, { lo: lo + SLICE_WIDTH, hi: lo + 2 * SLICE_WIDTH, page: 0 }], (index) => `q${index}`)[0];

describe("allyouplay plan", () => {
  it("starts every sweep with a key read on the home line, and reads Algolia directly", () => {
    expect(allyouplayAdapter.listingPlan(us)).toEqual([{ key: "allyouplay:us:full:key", url: ALLYOUPLAY_KEY_URL }]);
    expect(allyouplayAdapter.hotListingPlan!(region("pl"))).toEqual([{ key: "allyouplay:pl:hot:key", url: ALLYOUPLAY_KEY_URL }]);
    expect(allyouplayAdapter.readsDirectly!({ key: "allyouplay:us:full:key", url: ALLYOUPLAY_KEY_URL })).toBe(false);
    expect(allyouplayAdapter.readsDirectly!(sliceEntry(0))).toBe(true);
  });

  it("cuts ids into contiguous slices no wider than Algolia's reach, ending open", () => {
    const slices = sweepSlices();
    expect(slices).toHaveLength(SLICE_TOP / SLICE_WIDTH + 1);
    for (let index = 1; index < slices.length; index += 1) expect(slices[index].lo).toBe(slices[index - 1].hi);
    expect(slices.slice(0, -1).every((slice) => slice.hi - slice.lo <= 1000)).toBe(true);
    expect(slices.at(-1)!.hi).toBe(2_147_483_647);
  });

  it("round-trips a slice and filters by category, country, currency and sale", () => {
    const params = queryParams(region("gb"), "hot", { lo: 5000, hi: 6000, page: 2 });
    expect(sliceOf(params)).toEqual({ lo: 5000, hi: 6000, page: 2 });
    const search = new URLSearchParams(params);
    expect(JSON.parse(search.get("facetFilters")!)).toEqual([["categories:PC", "categories:XBOX", "categories:Bundle"], "sellableCountries:GB"]);
    expect(JSON.parse(search.get("numericFilters")!)).toEqual(["id>=5000", "id<6000", "prices.GBP.discountPercentage>0"]);
    expect(search.get("attributesToRetrieve")).toContain("prices.GBP");
    expect(JSON.parse(new URLSearchParams(queryParams(us, "full", { lo: 0, hi: 1, page: 0 })).get("numericFilters")!)).toHaveLength(2);
  });

  it("sends the site's Referer and the key, 20 queries a request", () => {
    const { next } = allyouplayAdapter.parseListing(keyBody, us, allyouplayAdapter.listingPlan(us)[0]);
    expect(next).toHaveLength(Math.ceil(sweepSlices().length / QUERIES_PER_REQUEST));
    expect(next!.map((entry) => entry.key)).toEqual(next!.map((_, index) => `allyouplay:us:full:q${index}`));
    expect(next![0]).toMatchObject({
      url: ALLYOUPLAY_QUERIES_URL,
      init: { method: "POST", headers: { Referer: "https://allyouplay.com/", "x-algolia-api-key": key.SecuredApiKey } },
    });
    expect((JSON.parse(next![0].init!.body!) as { requests: unknown[] }).requests).toHaveLength(QUERIES_PER_REQUEST);
  });

  it("rejects a config without a key", () => {
    expect(() => parseKeyResponse(JSON.stringify({ ...key, SecuredApiKey: "" }))).toThrow(/without a key/);
    expect(() => parseKeyResponse("<html>")).toThrow(/not JSON/);
  });
});

describe("allyouplay parse", () => {
  it("prices from the currency's own amounts, never from hasDiscount", () => {
    const parsed = parseQueries(JSON.stringify(usFullQ0), us, sliceEntry(36000), "full");
    expect(parsed.rejected).toEqual([]);
    expect(parsed.total).toBe(266);
    const byId = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
    expect(byId.get("36033")).toMatchObject({ status: "priced", currency: "USD", initialMinor: 2999, finalMinor: 223, discountPercent: 93 });
    expect(byId.get("36033")).not.toHaveProperty("saleEndsAt");
    expect(byId.get("36000")).toMatchObject({ status: "priced", initialMinor: 6999, finalMinor: 6999, discountPercent: 0, saleEndsAt: null });
    expect(byId.get("36157")).toMatchObject({ status: "no_price" });
    expect([...byId.values()].every((offer) => offer.meta?.slug && offer.meta.title)).toBe(true);
    expect(new Set([...byId.values()].map((offer) => offer.meta?.kind))).toEqual(new Set(["game", "dlc"]));
  });

  it("asks for each slice's further pages, keyed by the slice", () => {
    const parsed = parseQueries(JSON.stringify(usFullQ0), us, sliceEntry(36000), "full");
    expect(parsed.next.map((entry) => entry.key)).toEqual(["allyouplay:us:full:s36000"]);
    const pages = (JSON.parse(parsed.next[0].init!.body!) as { requests: { params: string }[] }).requests.map((request) => sliceOf(request.params));
    expect(pages).toEqual([1, 2, 3, 4, 5].map((page) => ({ lo: 36000, hi: 37000, page })));
    expect(parsed.next[0].init!.headers!["x-algolia-api-key"]).toBe(key.SecuredApiKey);
    // A further page reports no slice total and asks for nothing more.
    const hit = usFullQ0.results[0].hits[0];
    const furtherBody = { results: pages.map((slice) => ({ hits: [hit], nbHits: 250, nbPages: 6, page: slice.page })) };
    const further = parseQueries(JSON.stringify(furtherBody), us, parsed.next[0], "full");
    expect(further.total).toBeUndefined();
    expect(further.next).toEqual([]);
    // A page the slice's count says holds hits, answered empty, fails the read.
    const empty = { results: pages.map((slice) => ({ hits: [], nbHits: 266, nbPages: 6, page: slice.page })) };
    expect(() => parseQueries(JSON.stringify(empty), us, parsed.next[0], "full")).toThrow(/slice 36000 page 1 empty with 266 hits/);
  });

  it("marks a slice over the hit cap and out-of-stock or inconsistent records", () => {
    const over = { results: [{ hits: [usFullQ0.results[0].hits[0]], nbHits: 1200, page: 0 }, { hits: [], nbHits: 0, page: 0 }] };
    expect(parseQueries(JSON.stringify(over), us, sliceEntry(0), "full").rejected).toEqual([{ productId: "slice:0-1000", reason: "over_cap_200_unreachable" }]);
    const hit = usFullQ0.results[0].hits[0];
    const usd = { ...hit.prices.USD };
    const parsed = parseHits(
      [
        { ...hit, isOutOfStock: true },
        { ...hit, id: 2, prices: { USD: { ...usd, currencyCode: "EUR" } } },
        { ...hit, id: 3, prices: { USD: { ...usd, price: 1.005 } } },
        { ...hit, id: "x" },
      ],
      us,
    );
    expect(parsed.offers).toEqual([expect.objectContaining({ productId: String(hit.id), status: "unavailable" })]);
    expect(parsed.rejected.map((entry) => entry.reason)).toEqual(["currency_mismatch", "inexact_minor_units", "bad_id"]);
  });

  it("throws on a response that does not match its request", () => {
    expect(() => parseQueries(JSON.stringify({ results: [] }), us, sliceEntry(0), "full")).toThrow(/does not match/);
  });
});

describe("allyouplay registration and canary", () => {
  it("is registered as a home-line store API behind its canary", () => {
    expect(adapterFor("allyouplay")).toBe(allyouplayAdapter);
    // Scheduled through the collector; the prices themselves are read by the Worker.
    expect(allyouplayAdapter).toMatchObject({ route: "store_api", fetchStep: "home_proxy", priceFetchStep: "direct", apiSellable: true });
    expect(allyouplayAdapter.productUrl("36033", "us", "aragami-2")).toBe("https://allyouplay.com/aragami-2");
  });

  it("classifies Cloudflare blocks and Algolia key errors", () => {
    expect(classifyAllyouplay({ status: 200, location: null, body: keyBody })).toBe("ok");
    expect(classifyAllyouplay({ status: 403, location: null, body: "<html><title>Attention Required! | Cloudflare</title>" })).toBe("blocked");
    expect(classifyAllyouplay({ status: 200, location: null, body: "<html>challenge</html>" })).toBe("blocked");
    expect(classifyAllyouplay({ status: 403, location: null, body: '{"message":"Method not allowed with this referer"}' })).toBe("broken");
  });

  const discounted = usFullQ0.results[0].hits[0];
  const page = Array.from({ length: 50 }, (_, index) => ({ ...discounted, id: 1000 + index }));
  const reader = (results: unknown[]) => async (entry: PlanEntry) => (entry.url === ALLYOUPLAY_KEY_URL ? keyBody : JSON.stringify({ results }));

  it("passes on a full discounted page and a full US page", async () => {
    const result = await allyouplayCanary(reader([{ hits: page, nbHits: 1417, page: 0 }, { hits: page, nbHits: 6388, page: 0 }]));
    expect(result).toEqual({ failures: [], storeCalls: 2, productsChecked: 100 });
  });

  it("fails on a thin page, a thin listing, a wrong page or a rejected entry", async () => {
    const thin = await allyouplayCanary(reader([{ hits: [discounted, { ...discounted, id: "x" }], nbHits: 2, page: 0 }, { hits: [], nbHits: 6388, page: 0 }]));
    expect(thin.failures).toEqual([
      "discounted: only 2 products in the index",
      "discounted: only 1 priced products on page 1",
      "discounted: 1 rejected: bad_id",
      "US: only 0 priced products on page 1",
    ]);
    const wrongPage = await allyouplayCanary(reader([{ hits: page, nbHits: 1417, page: 3 }, { hits: page, nbHits: 10, page: 0 }]));
    expect(wrongPage.failures).toEqual(["discounted: not the page asked for", "US: only 10 products in the index"]);
  });
});
