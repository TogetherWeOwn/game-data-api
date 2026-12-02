import { describe, expect, it } from "vitest";
import catalogJp from "../fixtures/xbox/displaycatalog-browse-jp.json";
import catalogUs from "../fixtures/xbox/displaycatalog-browse-us.json";
import catalogCanary from "../fixtures/xbox/displaycatalog-browse-us-canary.json";
import allJp from "../fixtures/xbox/emerald-browse-all-jp.json";
import gamepassUs from "../fixtures/xbox/emerald-browse-gamepass-us.json";
import saleUs from "../fixtures/xbox/emerald-browse-onsale-us.json";
import type { PlanEntry } from "../../src/prices/types";
import { xboxAdapter } from "../../src/stores/xbox/adapter";
import { parseDisplayCatalog, parseEmeraldBrowse, parseEmeraldDate } from "../../src/stores/xbox/parse";
import {
  displayCatalogUrl,
  emeraldBrowseEntry,
  emeraldEntryPage,
  emeraldFollowPages,
  fullSweepRequestCount,
  hotSweepRequestCount,
  xboxMarket,
} from "../../src/stores/xbox/plan";

const US = xboxMarket({ code: "us" });
const JP = xboxMarket({ code: "jp" });

function body(entry: PlanEntry): Record<string, unknown> {
  return JSON.parse(entry.init?.body ?? "{}");
}

describe("Xbox emerald plan", () => {
  it("plans page 0 as a title-sorted POST and later pages from the reported total", () => {
    const first = emeraldBrowseEntry("sale", US, 0);
    expect(first.url).toBe("https://emerald.xboxservices.com/xboxcomfd/browse?locale=en-US");
    expect(first.init?.method).toBe("POST");
    expect(first.init?.headers?.["ms-cv"]).toBeTruthy();
    const filters = JSON.parse(atob(body(first).Filters as string));
    expect(filters).toMatchObject({ orderby: { choices: [{ id: "Title Asc" }] }, Price: { choices: [{ id: "OnSale" }] } });
    expect(body(first).EncodedCT).toBeUndefined();

    const rest = emeraldFollowPages("sale", US, 2769);
    expect(rest).toHaveLength(110);
    expect(rest.at(-1)?.key).toBe("xbox:sale:us:p110");
    expect(JSON.parse(atob(body(rest.at(-1) as PlanEntry).EncodedCT as string))).toEqual({
      HasMore: true,
      SkipCount: 2750,
      TotalCount: 2769,
    });
  });

  it("never plans past the end (emerald wraps to page 0) or a sale sweep where the filter is ignored", () => {
    expect(() => emeraldBrowseEntry("sale", US, 111, 2769)).toThrow(RangeError);
    expect(() => emeraldBrowseEntry("all", US, 1)).toThrow(RangeError);
    expect(() => emeraldBrowseEntry("sale", JP, 0)).toThrow(RangeError);
  });

  it("reads the listing and page back from an entry key", () => {
    expect(emeraldEntryPage(emeraldBrowseEntry("gamepass", US, 3, 1005))).toEqual({ listing: "gamepass", page: 3 });
    expect(emeraldEntryPage({ key: "xbox:canary:dc:9NJ6F163VF8C", url: "https://x" })).toBeNull();
  });

  it("sizes sweeps from listing totals", () => {
    expect(fullSweepRequestCount(18137)).toBe(726);
    expect(hotSweepRequestCount(US, { sale: 2769, gamepass: 1005 })).toBe(111 + 41);
    expect(hotSweepRequestCount(JP, { sale: 0, gamepass: 940 })).toBe(38);
  });
});

describe("Xbox emerald parse", () => {
  it("reads sale price, end date and the listing total", () => {
    const page = parseEmeraldBrowse(JSON.stringify(saleUs), US);
    expect(page.total).toBe(saleUs.channels.BROWSE.totalItems);
    expect(page.productIds).toHaveLength(4);
    expect(page.rejected).toEqual([]);
    expect(page.offers.find((o) => o.productId === "9NJ6F163VF8C")).toEqual({
      productId: "9NJ6F163VF8C",
      status: "priced",
      currency: "USD",
      initialMinor: 6999,
      finalMinor: 3499,
      discountPercent: 50,
      saleEndsAt: Date.UTC(2026, 11, 3, 9, 59, 59),
      meta: { title: "EA SPORTS™ Madden NFL 27", kind: "game" },
    });
  });

  it("puts Game Pass tiers on the offer and leaves included free-to-play products unpriced", () => {
    const page = parseEmeraldBrowse(JSON.stringify(gamepassUs), US);
    const fortnite = page.offers.find((o) => o.productId === "BT5P2X999VH2");
    expect(fortnite).toMatchObject({ status: "no_price", meta: { subscriptions: ["GAME_PASS_ULTIMATE"] } });
    expect(page.offers.find((o) => o.productId === "9NNFG8BQRCXL")?.meta?.subscriptions).toEqual(
      expect.arrayContaining(["GAME_PASS_ULTIMATE", "GAME_PASS_ESSENTIAL", "GAME_PASS_PC"]),
    );
  });

  it("reads yen whole from the en-JP catalog, and bundles", () => {
    const page = parseEmeraldBrowse(JSON.stringify(allJp), JP);
    expect(page.offers[0]).toMatchObject({ currency: "JPY", initialMinor: 1150, finalMinor: 632, discountPercent: 45 });
    expect(page.offers[1]).toMatchObject({ initialMinor: 4400, saleEndsAt: null, meta: { kind: "bundle" } });
  });

  it("rejects a currency that is not the market's, and flags a non-listing body", () => {
    expect(parseEmeraldBrowse(JSON.stringify(allJp), US).rejected[0].reason).toBe("currency_mismatch");
    expect(parseEmeraldBrowse("{}", US).rejected).toEqual([{ productId: "*", reason: "malformed_body" }]);
  });

  it("parses emerald dates and treats year 9998 as open-ended", () => {
    expect(parseEmeraldDate("01/07/2027 09:59:59")).toBe(Date.UTC(2027, 0, 7, 9, 59, 59));
    expect(parseEmeraldDate("12/30/9998 00:00:00")).toBeNull();
    expect(parseEmeraldDate("soon")).toBeNull();
  });
});

describe("Xbox displaycatalog (canary cross-check)", () => {
  const ids = [...catalogUs.Products.map((p) => p.ProductId), "9ZZZZZZZZZZZ"];
  const { offers, rejected } = parseDisplayCatalog(JSON.stringify(catalogUs), ids, US);
  const byId = new Map(offers.map((o) => [o.productId, o]));

  it("builds a browse-template GET and refuses ids that are not store product ids", () => {
    const url = new URL(displayCatalogUrl(["9NJ6F163VF8C"], US));
    expect(url.searchParams.get("fieldsTemplate")).toBe("browse");
    expect(url.searchParams.get("market")).toBe("US");
    expect(() => displayCatalogUrl(["9NJ6F163VF8C", "bad id&x=1"], US)).toThrow(RangeError);
    expect(() => displayCatalogUrl([], US)).toThrow(RangeError);
  });

  it("takes the public price, not the member-only EA Play offer listed after it", () => {
    expect(byId.get("9NJ6F163VF8C")).toMatchObject({ initialMinor: 6999, finalMinor: 3499, discountPercent: 50 });
    expect(byId.get("9PN8DW2WTFF8")).toMatchObject({ initialMinor: 9999, meta: { edition: "Ultimate Edition" } });
  });

  it("marks DLC and bundles, and reports delisted and missing products as unavailable", () => {
    expect(byId.get("BQW8C3BW2FR8")).toMatchObject({ initialMinor: 2999, meta: { kind: "dlc" } });
    expect(byId.get("9NSRPC2SQW5Q")).toMatchObject({ finalMinor: 5999, meta: { kind: "bundle" } });
    expect(byId.get("9PNJXVCVWD4K")?.status).toBe("unavailable");
    expect(byId.get("9ZZZZZZZZZZZ")).toEqual({ productId: "9ZZZZZZZZZZZ", status: "unavailable" });
    expect(rejected).toEqual([]);
  });

  it("keeps yen whole and rejects a body that is not a catalog response", () => {
    const jp = parseDisplayCatalog(JSON.stringify(catalogJp), ["9NJ6F163VF8C"], JP);
    expect(jp.offers.find((o) => o.productId === "9NJ6F163VF8C")).toMatchObject({ initialMinor: 9800, finalMinor: 4900 });
    expect(parseDisplayCatalog("<html>Access Denied</html>", ["A"], US).rejected).toEqual([
      { productId: "A", reason: "malformed_body" },
    ]);
  });
});

describe("Xbox adapter", () => {
  it("sweeps the full catalog and plans the remaining pages from page 0", () => {
    const [first] = xboxAdapter.listingPlan(US);
    expect(first.key).toBe("xbox:all:us:p0");
    const result = xboxAdapter.parseListing(JSON.stringify(allJp), JP, xboxAdapter.listingPlan(JP)[0]);
    expect(result.next).toHaveLength(Math.ceil(17746 / 25) - 1);
    expect(result.next?.[0].key).toBe("xbox:all:jp:p1");
    // A follow-up page does not plan more pages.
    expect(xboxAdapter.parseListing(JSON.stringify(allJp), JP, result.next?.[0] as PlanEntry).next).toBeUndefined();
  });

  it("runs the HOT sweep on sales and Game Pass, without the sale listing where emerald ignores it", () => {
    expect(xboxAdapter.hotListingPlan?.(US).map((e) => e.key)).toEqual(["xbox:sale:us:p0", "xbox:gamepass:us:p0"]);
    expect(xboxAdapter.hotListingPlan?.(JP).map((e) => e.key)).toEqual(["xbox:gamepass:jp:p0"]);
  });

  it("links to xbox.com's own product page in the market's locale", () => {
    expect(xboxAdapter.productUrl("9NJ6F163VF8C", "jp")).toBe("https://www.xbox.com/ja-JP/games/store/_/9NJ6F163VF8C");
    expect(xboxAdapter.productIdPattern.test("9NJ6F163VF8C")).toBe(true);
  });

  it("passes the canary when the sale listing and displaycatalog agree", async () => {
    const reads: string[] = [];
    const result = await xboxAdapter.canary(async (entry) => {
      reads.push(entry.key);
      return entry.url.includes("displaycatalog") ? JSON.stringify(catalogCanary) : JSON.stringify(saleUs);
    }, 0);
    expect(reads).toEqual(["xbox:sale:us:p0", "xbox:canary:dc:9P8RQH67TTT1"]);
    expect(result).toEqual({ failures: [], storeCalls: 2, productsChecked: 5 });
  });

  it("fails the canary when displaycatalog disagrees with the listing", async () => {
    const result = await xboxAdapter.canary(
      async (entry) => (entry.url.includes("displaycatalog") ? JSON.stringify(catalogUs) : JSON.stringify(saleUs)),
      0,
    );
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^9P8RQH67TTT1: listing 3999\/1999/);
  });

  it("fails the canary on an empty or broken listing", async () => {
    const result = await xboxAdapter.canary(async () => "{}", 0);
    expect(result.failures).toEqual(["sale listing returned no products", "sale listing has no discounted product"]);
  });
});
