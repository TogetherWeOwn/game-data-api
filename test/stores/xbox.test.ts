import { describe, expect, it } from "vitest";
import catalogJp from "../fixtures/xbox/displaycatalog-browse-jp.json";
import catalogUs from "../fixtures/xbox/displaycatalog-browse-us.json";
import gamepassUs from "../fixtures/xbox/emerald-browse-gamepass-us.json";
import saleUs from "../fixtures/xbox/emerald-browse-onsale-us.json";
import { parseDisplayCatalog, parseEmeraldBrowse, parseEmeraldDate } from "../../src/stores/xbox/parse";
import {
  displayCatalogPlan,
  displayCatalogUrl,
  emeraldBrowseRequest,
  emeraldFollowPages,
  fullRefreshRequestCount,
  XBOX_MARKETS,
  type XboxMarket,
} from "../../src/stores/xbox/plan";

function market(code: string): XboxMarket {
  const found = XBOX_MARKETS.find((m) => m.code === code);
  if (found === undefined) {
    throw new Error(code);
  }
  return found;
}

const US = market("us");
const JP = market("jp");

describe("Xbox displaycatalog plan", () => {
  it("builds one browse-template GET per 100 sorted, de-duplicated ids", () => {
    const ids = Array.from({ length: 250 }, (_, i) => `9N${String(i).padStart(10, "0")}`);
    const plan = displayCatalogPlan([...ids, ids[0]].reverse(), US);
    expect(plan).toHaveLength(3);
    expect(plan[0].key).toBe("xbox:dc:us:9N0000000000");
    const url = new URL(plan[0].url);
    expect(url.searchParams.get("bigIds")?.split(",")).toHaveLength(100);
    expect(url.searchParams.get("market")).toBe("US");
    expect(url.searchParams.get("languages")).toBe("en-US");
    expect(url.searchParams.get("fieldsTemplate")).toBe("browse");
  });

  it("refuses ids that are not store product ids", () => {
    expect(() => displayCatalogUrl(["9NJ6F163VF8C", "bad id&x=1"], US)).toThrow(RangeError);
    expect(() => displayCatalogUrl([], US)).toThrow(RangeError);
  });
});

describe("Xbox displaycatalog parse", () => {
  const ids = [...catalogUs.Products.map((p) => p.ProductId), "9ZZZZZZZZZZZ"];
  const { offers, rejected } = parseDisplayCatalog(JSON.stringify(catalogUs), ids, US);
  const byId = new Map(offers.map((o) => [o.productId, o]));

  it("reads a regular price in USD minor units with its edition", () => {
    expect(byId.get("9PN8DW2WTFF8")).toEqual({
      productId: "9PN8DW2WTFF8",
      status: "priced",
      currency: "USD",
      initialMinor: 9999,
      finalMinor: 9999,
      discountPercent: 0,
      saleEndsAt: null,
      meta: { title: "Grand Theft Auto VI: Ultimate Edition", kind: "game", edition: "Ultimate Edition" },
    });
  });

  it("takes the public sale price, not the member-only EA Play offer listed after it", () => {
    expect(byId.get("9NJ6F163VF8C")).toMatchObject({ initialMinor: 6999, finalMinor: 3499, discountPercent: 50 });
  });

  it("marks DLC and bundles", () => {
    expect(byId.get("BQW8C3BW2FR8")).toMatchObject({ initialMinor: 2999, meta: { kind: "dlc" } });
    expect(byId.get("9NNPQ6D98DW8")).toMatchObject({ meta: { kind: "dlc" } });
    expect(byId.get("9NSRPC2SQW5Q")).toMatchObject({ initialMinor: 9999, finalMinor: 5999, meta: { kind: "bundle" } });
  });

  it("reports delisted and missing products as unavailable", () => {
    expect(byId.get("9PNJXVCVWD4K")?.status).toBe("unavailable");
    expect(byId.get("9N20M6109NXV")?.status).toBe("unavailable");
    expect(byId.get("9ZZZZZZZZZZZ")).toEqual({ productId: "9ZZZZZZZZZZZ", status: "unavailable" });
    expect(rejected).toEqual([]);
  });

  it("keeps yen whole (exponent 0)", () => {
    const jp = parseDisplayCatalog(JSON.stringify(catalogJp), ["9PN8DW2WTFF8", "9NJ6F163VF8C"], JP);
    expect(jp.offers.find((o) => o.productId === "9PN8DW2WTFF8")).toMatchObject({
      currency: "JPY",
      initialMinor: 12280,
      finalMinor: 12280,
    });
    expect(jp.offers.find((o) => o.productId === "9NJ6F163VF8C")).toMatchObject({ initialMinor: 9800, finalMinor: 4900 });
  });

  it("rejects a currency that is not the market's", () => {
    const result = parseDisplayCatalog(JSON.stringify(catalogJp), ["9PN8DW2WTFF8"], US);
    expect(result.rejected).toContainEqual({ productId: "9PN8DW2WTFF8", reason: "currency_mismatch" });
  });

  it("rejects every requested id on a malformed body", () => {
    expect(parseDisplayCatalog("<html>Access Denied</html>", ["A", "B"], US).rejected).toEqual([
      { productId: "A", reason: "malformed_body" },
      { productId: "B", reason: "malformed_body" },
    ]);
  });

  it("charges the list price when it exceeds MSRP", () => {
    const body = JSON.stringify({
      Products: [
        {
          ProductId: "9AAAAAAAAAAA",
          ProductKind: "Game",
          LocalizedProperties: [{ ProductTitle: "X" }],
          DisplaySkuAvailabilities: [
            {
              Availabilities: [
                { Actions: ["Purchase"], OrderManagementData: { Price: { CurrencyCode: "USD", ListPrice: 24.99, MSRP: 19.99 } } },
              ],
            },
          ],
        },
      ],
    });
    expect(parseDisplayCatalog(body, ["9AAAAAAAAAAA"], US).offers[0]).toMatchObject({
      initialMinor: 2499,
      finalMinor: 2499,
      discountPercent: 0,
    });
  });
});

describe("Xbox emerald listing", () => {
  it("plans page 0 as a POST and later pages from the reported total", () => {
    const first = emeraldBrowseRequest("sale", US, 0);
    expect(first.url).toBe("https://emerald.xboxservices.com/xboxcomfd/browse?locale=en-US");
    expect(first.init?.method).toBe("POST");
    expect(first.init?.headers["ms-cv"]).toBeTruthy();
    const body = JSON.parse(first.init?.body ?? "{}");
    expect(JSON.parse(atob(body.Filters))).toMatchObject({ Price: { choices: [{ id: "OnSale" }] } });
    expect(body.EncodedCT).toBeUndefined();

    const rest = emeraldFollowPages("sale", US, 2769);
    expect(rest).toHaveLength(110);
    expect(rest.at(-1)?.key).toBe("xbox:sale:us:p110");
    const ct = JSON.parse(atob(JSON.parse(rest.at(-1)?.init?.body ?? "{}").EncodedCT));
    expect(ct).toEqual({ HasMore: true, SkipCount: 2750, TotalCount: 2769 });
  });

  it("never plans past the end, where emerald wraps to page 0", () => {
    expect(() => emeraldBrowseRequest("sale", US, 111, 2769)).toThrow(RangeError);
    expect(() => emeraldBrowseRequest("sale", US, 1)).toThrow(RangeError);
    expect(() => emeraldBrowseRequest("sale", JP, 0)).toThrow(RangeError);
  });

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

  it("reads Game Pass tiers and leaves included free-to-play products unpriced", () => {
    const page = parseEmeraldBrowse(JSON.stringify(gamepassUs), US);
    expect(page.subscriptions).toContainEqual({ productId: "BT5P2X999VH2", passes: ["Game Pass Ultimate"] });
    expect(page.subscriptions.find((s) => s.productId === "9NNFG8BQRCXL")?.passes).toEqual(
      expect.arrayContaining(["Game Pass Ultimate", "Game Pass Essential", "Game Pass for PC"]),
    );
    expect(page.offers.find((o) => o.productId === "BT5P2X999VH2")?.status).toBe("no_price");
  });

  it("flags a non-listing body", () => {
    expect(parseEmeraldBrowse("{}", US).rejected).toEqual([{ productId: "*", reason: "malformed_body" }]);
  });

  it("parses emerald dates and treats year 9998 as open-ended", () => {
    expect(parseEmeraldDate("01/07/2027 09:59:59")).toBe(Date.UTC(2027, 0, 7, 9, 59, 59));
    expect(parseEmeraldDate("12/30/9998 00:00:00")).toBeNull();
    expect(parseEmeraldDate("soon")).toBeNull();
  });
});

describe("Xbox full refresh size", () => {
  it("counts displaycatalog batches plus both listings where emerald serves the market", () => {
    expect(fullRefreshRequestCount(18137, US, { sale: 2769, gamepass: 1005 })).toBe(182 + 111 + 41);
    expect(fullRefreshRequestCount(18137, JP, { sale: 0, gamepass: 0 })).toBe(182);
  });
});
