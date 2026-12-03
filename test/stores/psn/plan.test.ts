import { describe, expect, it } from "vitest";
import { gridKey, gridPlan, gridRequest, parseKey, productRequests, PSN_CATEGORIES, PSN_HASHES } from "../../../src/stores/psn";

describe("PSN plan", () => {
  it("builds a persisted-query grid request with the locale header", () => {
    const r = gridRequest("de", PSN_CATEGORIES.allDeals, 2000);
    const u = new URL(r.url);
    expect(u.origin + u.pathname).toBe("https://web.np.playstation.com/api/graphql/v1/op");
    expect(u.searchParams.get("operationName")).toBe("categoryGridRetrieve");
    expect(JSON.parse(u.searchParams.get("variables") ?? "")).toEqual({
      id: PSN_CATEGORIES.allDeals,
      pageArgs: { size: 1000, offset: 2000 },
      sortBy: null,
      filterBy: [],
      facetOptions: [],
    });
    expect(JSON.parse(u.searchParams.get("extensions") ?? "").persistedQuery.sha256Hash).toBe(PSN_HASHES.categoryGridRetrieve[0]);
    expect(r.headers).toEqual({ "content-type": "application/json", "x-psn-store-locale-override": "de-DE" });
    expect(r.key).toBe(gridKey("DE", PSN_CATEGORIES.allDeals, 2000));
  });

  it("plans every page up to the 10,000 offset cap", () => {
    expect(gridPlan("US", PSN_CATEGORIES.allDeals, 5254)).toHaveLength(6);
    expect(gridPlan("US", PSN_CATEGORIES.allPs4Games, 10000)).toHaveLength(10);
    expect(gridPlan("US", PSN_CATEGORIES.allPs4Games, 25000)).toHaveLength(10);
    expect(gridPlan("US", PSN_CATEGORIES.allDeals)).toHaveLength(1);
    const sorted = gridPlan("US", PSN_CATEGORIES.allPs4Games, 10000, { name: "productReleaseDate", isAscending: true });
    expect(parseKey(sorted[1].key)).toEqual({
      type: "grid",
      region: "US",
      categoryId: PSN_CATEGORIES.allPs4Games,
      offset: 1000,
      sort: { name: "productReleaseDate", isAscending: true },
    });
  });

  it("builds one product request per changed id", () => {
    const rs = productRequests("JP", ["JP0082-PPSA35876_00-KHCOLLECTION00JP"]);
    expect(rs).toHaveLength(1);
    expect(JSON.parse(new URL(rs[0].url).searchParams.get("variables") ?? "")).toEqual({ productId: "JP0082-PPSA35876_00-KHCOLLECTION00JP" });
    expect(parseKey(rs[0].key)).toEqual({ type: "product", region: "JP", productId: "JP0082-PPSA35876_00-KHCOLLECTION00JP" });
  });

  it("rejects unsupported regions", () => {
    expect(() => gridRequest("XX", PSN_CATEGORIES.allDeals)).toThrow(/unsupported/);
  });
});
