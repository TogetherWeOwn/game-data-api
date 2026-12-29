import { describe, expect, it } from "vitest";
import catalogJp from "../fixtures/xbox/displaycatalog-browse-jp.json";
import catalogUs from "../fixtures/xbox/displaycatalog-browse-us.json";
import catalogCanary from "../fixtures/xbox/displaycatalog-browse-us-canary.json";
import allJp from "../fixtures/xbox/emerald-browse-all-jp.json";
import gamepassUs from "../fixtures/xbox/emerald-browse-gamepass-us.json";
import saleUs from "../fixtures/xbox/emerald-browse-onsale-us.json";
import { MALFORMED_PERCENTAGES } from "../raw-giveaways";
import type { PlanEntry } from "../../src/prices/types";
import { xboxAdapter } from "../../src/stores/xbox/adapter";
import {
  parseDisplayCatalog,
  parseEmeraldBrowse,
  parseEmeraldDate,
} from "../../src/stores/xbox/parse";
import {
  displayCatalogUrl,
  emeraldBrowseEntry,
  emeraldEntryPage,
  EMERALD_MAX_PAGES,
  entrySkip,
  nextContinuation,
  fullRefreshRequestCount,
  hotSweepRequestCount,
  xboxMarket,
} from "../../src/stores/xbox/plan";

const US = xboxMarket({ code: "us" });
const JP = xboxMarket({ code: "jp" });

function body(entry: PlanEntry): Record<string, unknown> {
  return JSON.parse(entry.init?.body ?? "{}");
}

/** The saved sale page with its first product at this price. Text, so that no number is rounded. */
function saleAt(listPrice: string, percentage: string | undefined): string {
  const [first, ...rest] = saleUs.productSummaries;
  const [price] = first.specificPrices.purchaseable;
  const purchaseable = [
    { ...price, discountPercentage: undefined, listPrice: "@PRICE@", percentage: "@PERCENTAGE@" },
  ];
  const page = {
    ...saleUs,
    productSummaries: [{ ...first, specificPrices: { purchaseable } }, ...rest],
  };
  return JSON.stringify(page)
    .replace('"@PRICE@"', listPrice)
    .replace(
      ',"percentage":"@PERCENTAGE@"',
      percentage === undefined ? "" : `,"discountPercentage":${percentage}`,
    );
}

describe("Xbox emerald plan", () => {
  const token = (value: object) => btoa(JSON.stringify(value));

  it("plans page 0 as a title-sorted POST with no continuation", () => {
    const first = emeraldBrowseEntry("sale", US);
    expect(first.key).toBe("xbox:sale:us:p0");
    expect(first.url).toBe("https://emerald.xboxservices.com/xboxcomfd/browse?locale=en-US");
    expect(first.init?.method).toBe("POST");
    expect(first.init?.headers?.["ms-cv"]).toBeTruthy();
    const filters = JSON.parse(atob(body(first).Filters as string));
    expect(filters).toMatchObject({
      orderby: { choices: [{ id: "Title Asc" }] },
      Price: { choices: [{ id: "OnSale" }] },
    });
    expect(body(first).EncodedCT).toBeUndefined();
    expect(() => emeraldBrowseEntry("sale", JP)).toThrow(RangeError);
  });

  it("follows emerald's own continuation, whose skip also counts hidden items", () => {
    const ct = token({
      HasMore: true,
      SkipCount: 58,
      TotalCount: 2769,
      PreviousPageProductIds: ["9NJ6F163VF8C"],
    });
    const next = nextContinuation(ct, 1, 29);
    expect(next).toEqual({ page: 2, token: ct });
    if (next === null || typeof next === "string")
      throw new Error(`expected a continuation, got ${next}`);
    const entry = emeraldBrowseEntry("sale", US, next);
    expect(entry.key).toBe("xbox:sale:us:p2");
    expect(body(entry).EncodedCT).toBe(ct);
    expect(entrySkip(entry)).toBe(58);
    expect(entrySkip(emeraldBrowseEntry("sale", US))).toBe(0);
  });

  it("stops at the end, and on a token that would wrap or stand still", () => {
    expect(
      nextContinuation(token({ HasMore: false, SkipCount: 2775, TotalCount: 2769 }), 110, 2750),
    ).toBeNull();
    expect(
      nextContinuation(token({ HasMore: true, SkipCount: 2775, TotalCount: 2769 }), 110, 2750),
    ).toBeNull();
    expect(nextContinuation(undefined, 0, 0)).toBeNull();
    expect(
      nextContinuation(token({ HasMore: true, SkipCount: 25, TotalCount: 2769 }), 5, 125),
    ).toBe("invalid");
    expect(
      nextContinuation(token({ HasMore: true, SkipCount: 125, TotalCount: 2769 }), 5, 125),
    ).toBe("invalid");
    expect(nextContinuation("not base64 json", 0, 0)).toBe("invalid");
    // 1e999 parses to Infinity: not a count.
    expect(
      nextContinuation(btoa('{"HasMore":true,"SkipCount":50,"TotalCount":1e999}'), 1, 25),
    ).toBe("invalid");
    expect(
      nextContinuation(token({ HasMore: true, SkipCount: 50.5, TotalCount: 2769 }), 1, 25),
    ).toBe("invalid");
  });

  it("fails a full page that lost its continuation, and a token with an impossible total", () => {
    const summaries = Array.from({ length: 25 }, (_, i) => ({
      ...saleUs.productSummaries[1],
      productId: `9ZZZZZZZZZ${String(i).padStart(2, "0")}`,
    }));
    const full = (encodedCT?: string) =>
      JSON.stringify({
        channels: {
          BROWSE: {
            products: summaries.map((s) => ({ productId: s.productId })),
            totalItems: 2769,
            encodedCT,
          },
        },
        productSummaries: summaries,
      });
    expect(() =>
      xboxAdapter.parseHotListing(full(undefined), US, emeraldBrowseEntry("sale", US)),
    ).toThrow(expect.objectContaining({ signal: "broken_continuation_invalid" }));
    expect(() =>
      xboxAdapter.parseHotListing(
        full(token({ HasMore: true, SkipCount: 25, TotalCount: -1 })),
        US,
        emeraldBrowseEntry("sale", US),
      ),
    ).toThrow(expect.objectContaining({ signal: "broken_continuation_invalid" }));
    const last = emeraldBrowseEntry("sale", US, {
      page: 110,
      token: token({ HasMore: true, SkipCount: 2750, TotalCount: 2769 }),
    });
    expect(
      xboxAdapter.parseHotListing(
        JSON.stringify({
          ...saleUs,
          channels: { BROWSE: { ...saleUs.channels.BROWSE, encodedCT: undefined } },
        }),
        US,
        last,
      ).next,
    ).toBeUndefined();
  });

  it("fails the page, as broken, at the page cap or on a continuation it cannot follow", () => {
    const ct = token({ HasMore: true, SkipCount: 10_100, TotalCount: 50_000 });
    expect(nextContinuation(ct, EMERALD_MAX_PAGES - 1, 10_000)).toBe("page_cap");
    const atCap = emeraldBrowseEntry("sale", US, {
      page: EMERALD_MAX_PAGES - 1,
      token: token({ HasMore: true, SkipCount: 10_000, TotalCount: 50_000 }),
    });
    const page = (encodedCT: string) =>
      JSON.stringify({ ...saleUs, channels: { BROWSE: { ...saleUs.channels.BROWSE, encodedCT } } });
    expect(() => xboxAdapter.parseHotListing(page(ct), US, atCap)).toThrow(
      expect.objectContaining({ signal: "broken_continuation_page_cap", blocked: false }),
    );
    expect(() =>
      xboxAdapter.parseHotListing(page("garbage"), US, emeraldBrowseEntry("sale", US)),
    ).toThrow(expect.objectContaining({ signal: "broken_continuation_invalid", blocked: false }));
  });

  it("reads the listing and page back from an entry key", () => {
    expect(emeraldEntryPage(emeraldBrowseEntry("gamepass", US))).toEqual({
      listing: "gamepass",
      page: 0,
    });
    expect(emeraldEntryPage({ key: "xbox:canary:dc:9NJ6F163VF8C", url: "https://x" })).toBeNull();
  });

  it("sizes sweeps from listing totals", () => {
    expect(fullRefreshRequestCount(44277)).toBe(443);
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
    expect(fortnite).toMatchObject({
      status: "no_price",
      meta: { subscriptions: ["GAME_PASS_ULTIMATE"] },
    });
    expect(page.offers.find((o) => o.productId === "9NNFG8BQRCXL")?.meta?.subscriptions).toEqual(
      expect.arrayContaining(["GAME_PASS_ULTIMATE", "GAME_PASS_ESSENTIAL", "GAME_PASS_PC"]),
    );
  });

  it("reads yen whole from the en-JP catalog, and bundles", () => {
    const page = parseEmeraldBrowse(JSON.stringify(allJp), JP);
    expect(page.offers[0]).toMatchObject({
      currency: "JPY",
      initialMinor: 1150,
      finalMinor: 632,
      discountPercent: 45,
    });
    expect(page.offers[1]).toMatchObject({
      initialMinor: 4400,
      saleEndsAt: null,
      meta: { kind: "bundle" },
    });
  });

  it("rejects a currency that is not the market's, and flags a non-listing body", () => {
    expect(parseEmeraldBrowse(JSON.stringify(allJp), US).rejected[0].reason).toBe(
      "currency_mismatch",
    );
    expect(parseEmeraldBrowse("{}", US).rejected).toEqual([
      { productId: "*", reason: "malformed_body" },
    ]);
  });

  it("parses emerald dates and treats year 9998 as open-ended", () => {
    expect(parseEmeraldDate("01/07/2027 09:59:59")).toBe(Date.UTC(2027, 0, 7, 9, 59, 59));
    expect(parseEmeraldDate("12/30/9998 00:00:00")).toBeNull();
    expect(parseEmeraldDate("soon")).toBeUndefined();
    expect(parseEmeraldDate(undefined)).toBeUndefined();
    expect(parseEmeraldDate("02/30/2026 10:00:00")).toBeUndefined();
    expect(parseEmeraldDate("13/01/2026 10:00:00")).toBeUndefined();
    // Only the real 9998 sentinel means "no end"; impossible or other far-future dates are unknown.
    expect(parseEmeraldDate("02/30/9998 00:00:00")).toBeUndefined();
    expect(parseEmeraldDate("12/30/9999 00:00:00")).toBeUndefined();
  });

  it("leaves the sale end out when emerald's date is missing, so a known end is kept", () => {
    const [first, ...rest] = saleUs.productSummaries;
    const purchaseable = first.specificPrices.purchaseable.map((p) => ({ ...p, endDateUtc: "" }));
    const body = {
      ...saleUs,
      productSummaries: [
        { ...first, specificPrices: { ...first.specificPrices, purchaseable } },
        ...rest,
      ],
    };
    const offer = parseEmeraldBrowse(JSON.stringify(body), US).offers.find(
      (o) => o.productId === first.productId,
    );
    expect(offer).toMatchObject({ status: "priced" });
    expect(offer).not.toHaveProperty("saleEndsAt");
  });

  it("rejects summaries with a malformed id or an unreadable eligibility", () => {
    const [first, second, ...rest] = saleUs.productSummaries;
    const purchaseable = first.specificPrices.purchaseable.map((p) => ({
      ...p,
      eligibilityInfo: {},
    }));
    const body = {
      ...saleUs,
      productSummaries: [
        { ...second, productId: "not-an-id" },
        { ...first, specificPrices: { ...first.specificPrices, purchaseable } },
        ...rest,
      ],
    };
    const page = parseEmeraldBrowse(JSON.stringify(body), US);
    expect(page.rejected).toEqual([
      { productId: "?", reason: "malformed_summary" },
      { productId: first.productId, reason: "malformed_prices" },
    ]);
  });

  it("counts malformed summaries and price entries as rejections, never as unavailable", () => {
    const [first, second, ...rest] = saleUs.productSummaries;
    const body = {
      ...saleUs,
      productSummaries: [
        { title: "no id" },
        null,
        { ...first, specificPrices: { purchaseable: [null] } },
        second,
        ...rest,
      ],
    };
    const page = parseEmeraldBrowse(JSON.stringify(body), US);
    expect(page.rejected).toEqual([
      { productId: "?", reason: "malformed_summary" },
      { productId: "?", reason: "malformed_summary" },
      { productId: first.productId, reason: "malformed_prices" },
    ]);
    expect(page.offers.find((o) => o.productId === first.productId)).toBeUndefined();
  });
});

describe("Xbox giveaways", () => {
  const id = saleUs.productSummaries[0].productId;
  const read = (listPrice: string, percentage: string | undefined) => {
    const { offers, rejected } = parseEmeraldBrowse(saleAt(listPrice, percentage), US);
    return {
      offer: offers.find((offer) => offer.productId === id),
      rejected: rejected.filter((entry) => entry.productId === id),
    };
  };

  it.each([
    ["0", "100"],
    ["0.0", "100.0"],
    ["0", "1e2"],
  ])("keeps a zero price of %s with a stated discount of %s", (listPrice, percentage) => {
    expect(read(listPrice, percentage)).toMatchObject({
      offer: { status: "priced", initialMinor: 3999, finalMinor: 0, discountPercent: 100 },
      rejected: [],
    });
  });

  it.each([
    undefined,
    "null",
    '"100"',
    "true",
    "0",
    "50.012505",
    "99",
    "99.99999999999999999",
    "100.00000000000000000001",
    ...MALFORMED_PERCENTAGES,
  ])("rejects a zero price with a stated discount of %s", (percentage) => {
    expect(read("0", percentage)).toEqual({
      offer: undefined,
      rejected: [{ productId: id, reason: "unconfirmed_free_price" }],
    });
  });

  it.each([
    ["1e-400", "inexact_minor_units"],
    ["-0.01", "inexact_minor_units"],
    ["null", "non_numeric_price"],
    ['""', "non_numeric_price"],
    ['"0"', "non_numeric_price"],
  ])("rejects a price of %s even with a stated discount of 100", (listPrice, reason) => {
    expect(read(listPrice, "100")).toEqual({
      offer: undefined,
      rejected: [{ productId: id, reason }],
    });
  });

  it("does not let one product's discount confirm a member-only or displaycatalog zero", () => {
    const page = JSON.parse(saleAt("0", "100"));
    page.productSummaries[0].specificPrices.purchaseable[0].eligibilityInfo.eligibility =
      "GamePass";
    expect(
      parseEmeraldBrowse(JSON.stringify(page), US).offers.find((offer) => offer.productId === id),
    ).toMatchObject({ status: "unavailable" });

    const product = structuredClone(catalogCanary.Products[0]);
    for (const sku of product.DisplaySkuAvailabilities)
      for (const { OrderManagementData } of sku.Availabilities)
        if (OrderManagementData.Price.MSRP > 0) OrderManagementData.Price.ListPrice = 0;
    expect(
      parseDisplayCatalog(JSON.stringify({ Products: [product] }), [product.ProductId], US),
    ).toEqual({
      offers: [],
      rejected: [{ productId: product.ProductId, reason: "unconfirmed_free_price" }],
    });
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
    expect(byId.get("9NJ6F163VF8C")).toMatchObject({
      initialMinor: 6999,
      finalMinor: 3499,
      discountPercent: 50,
    });
    expect(byId.get("9NJ6F163VF8C")).not.toHaveProperty("saleEndsAt");
    expect(byId.get("9PN8DW2WTFF8")).toHaveProperty("saleEndsAt", null);
    expect(byId.get("9PN8DW2WTFF8")).toMatchObject({
      initialMinor: 9999,
      meta: { edition: "Ultimate Edition" },
    });
  });

  it("never takes a $0 claim the store leaves out of Browse for the public offer", () => {
    const madden = catalogUs.Products.find((p) => p.ProductId === "9NJ6F163VF8C")!;
    const rows = madden.DisplaySkuAvailabilities.flatMap((sku) => sku.Availabilities);
    const isClaim = ({ Actions, OrderManagementData: { Price } }: (typeof rows)[number]) =>
      Actions.includes("Purchase") && Price.MSRP === 0;
    const claims = rows.filter(isClaim);
    expect(claims.map((row) => row.Actions)).toEqual([
      ["Details", "Purchase", "Curate"],
      ["Details", "Fulfill", "Purchase"],
    ]);
    const parse = (Availabilities: object[]) =>
      parseDisplayCatalog(
        JSON.stringify({
          Products: [{ ...madden, DisplaySkuAvailabilities: [{ Availabilities }] }],
        }),
        [madden.ProductId],
        US,
      );
    const wrongMarket = structuredClone(claims[0]);
    wrongMarket.OrderManagementData.Price.CurrencyCode = "EUR";
    expect(parse([wrongMarket])).toMatchObject({
      offers: [],
      rejected: [{ reason: "currency_mismatch" }],
    });
    expect(parse(claims)).toMatchObject({ offers: [{ status: "unavailable" }], rejected: [] });
    expect(parse([...claims, ...rows.filter((row) => !isClaim(row))]).offers).toMatchObject([
      { status: "priced", initialMinor: 6999, finalMinor: 3499 },
    ]);
    // Actions recorded for Fortnite and Warzone, which are free to everyone.
    const free = {
      ...claims[0],
      Actions: ["Details", "Purchase", "Browse", "Curate", "Redeem"],
    };
    expect(parse([...claims, free]).offers).toMatchObject([{ status: "no_price" }]);
  });

  it("marks DLC and bundles, and reports delisted and missing products as unavailable", () => {
    expect(byId.get("BQW8C3BW2FR8")).toMatchObject({ initialMinor: 2999, meta: { kind: "dlc" } });
    expect(byId.get("9NSRPC2SQW5Q")).toMatchObject({ finalMinor: 5999, meta: { kind: "bundle" } });
    expect(byId.get("9PNJXVCVWD4K")?.status).toBe("unavailable");
    expect(byId.get("9ZZZZZZZZZZZ")).toEqual({ productId: "9ZZZZZZZZZZZ", status: "unavailable" });
    expect(rejected).toEqual([]);
  });

  it("rejects a product without its availability structure instead of calling it unavailable", () => {
    const products = [
      { ProductId: "9NJ6F163VF8C" },
      {
        ProductId: "9PN8DW2WTFF8",
        DisplaySkuAvailabilities: [{ Availabilities: [{ Actions: ["Purchase"] }] }],
      },
      { ProductId: "BQW8C3BW2FR8", DisplaySkuAvailabilities: [{}] },
    ];
    const result = parseDisplayCatalog(
      JSON.stringify({ Products: products }),
      products.map((p) => p.ProductId),
      US,
    );
    expect(result.offers).toEqual([]);
    expect(result.rejected).toEqual([
      { productId: "9NJ6F163VF8C", reason: "malformed_availabilities" },
      { productId: "9PN8DW2WTFF8", reason: "malformed_price" },
      { productId: "BQW8C3BW2FR8", reason: "malformed_availabilities" },
    ]);
  });

  it("rejects every requested id when a record cannot be identified", () => {
    const madden = catalogUs.Products.find((p) => p.ProductId === "9NJ6F163VF8C");
    const result = parseDisplayCatalog(
      JSON.stringify({ Products: [madden, { ProductKind: "Game" }] }),
      ["9NJ6F163VF8C", "9PN8DW2WTFF8"],
      US,
    );
    expect(result.offers).toEqual([]);
    expect(result.rejected.map((r) => r.reason)).toEqual(["malformed_body", "malformed_body"]);
  });

  it("rejects the whole batch when a record carries an empty or malformed id", () => {
    const madden = catalogUs.Products.find((p) => p.ProductId === "9NJ6F163VF8C");
    for (const ProductId of ["", "9nj6f163vf8c", "NOT-AN-ID"]) {
      const body = JSON.stringify({ Products: [madden, { ...madden, ProductId }] });
      const result = parseDisplayCatalog(body, ["9NJ6F163VF8C", "9PN8DW2WTFF8"], US);
      expect(result.offers, ProductId).toEqual([]);
      expect(result.rejected.map((r) => r.reason)).toEqual(["malformed_body", "malformed_body"]);
    }
  });

  it("rejects actions that are not strings", () => {
    const product = {
      ProductId: "9NJ6F163VF8C",
      DisplaySkuAvailabilities: [
        { Availabilities: [{ Actions: [1, null], OrderManagementData: { Price: {} } }] },
      ],
    };
    expect(
      parseDisplayCatalog(JSON.stringify({ Products: [product] }), ["9NJ6F163VF8C"], US).rejected,
    ).toEqual([{ productId: "9NJ6F163VF8C", reason: "malformed_availabilities" }]);
  });

  it("ignores products it did not ask for and repeats", () => {
    const madden = catalogUs.Products.find((p) => p.ProductId === "9NJ6F163VF8C");
    const gta = catalogUs.Products.find((p) => p.ProductId === "9PN8DW2WTFF8");
    const body = JSON.stringify({
      Products: [gta, madden, { ...madden, DisplaySkuAvailabilities: [] }],
    });
    const result = parseDisplayCatalog(body, ["9NJ6F163VF8C"], US);
    expect(result.offers).toHaveLength(1);
    expect(result.offers[0]).toMatchObject({ productId: "9NJ6F163VF8C", finalMinor: 3499 });
  });

  it("keeps yen whole and rejects a body that is not a catalog response", () => {
    const jp = parseDisplayCatalog(JSON.stringify(catalogJp), ["9NJ6F163VF8C"], JP);
    expect(jp.offers.find((o) => o.productId === "9NJ6F163VF8C")).toMatchObject({
      initialMinor: 9800,
      finalMinor: 4900,
    });
    expect(parseDisplayCatalog("<html>Access Denied</html>", ["A"], US).rejected).toEqual([
      { productId: "A", reason: "malformed_body" },
    ]);
  });
});

describe("Xbox adapter", () => {
  it("prices products through displaycatalog in batches of 100", () => {
    expect(xboxAdapter.mode).toBe("batch");
    expect(xboxAdapter.maxBatch).toBe(100);
    const url = new URL(
      xboxAdapter.batchUrl(["9NJ6F163VF8C", "9PN8DW2WTFF8"], { code: "gb", currency: "GBP" }),
    );
    expect(url.host).toBe("displaycatalog.mp.microsoft.com");
    expect(url.searchParams.get("market")).toBe("GB");
    const parsed = xboxAdapter.parseBatch(JSON.stringify(catalogUs), ["9NJ6F163VF8C"], {
      code: "us",
      currency: "USD",
    });
    expect(parsed.offers.find((o) => o.productId === "9NJ6F163VF8C")).toMatchObject({
      finalMinor: 3499,
    });
  });

  it("chains HOT listing pages through emerald's continuation", () => {
    const first = xboxAdapter.hotListingPlan(JP)[0];
    expect(first.key).toBe("xbox:gamepass:jp:p0");
    const result = xboxAdapter.parseHotListing(JSON.stringify(allJp), JP, first);
    expect(result.next?.map((e) => e.key)).toEqual(["xbox:gamepass:jp:p1"]);
    expect(body(result.next?.[0] as PlanEntry).EncodedCT).toBe(allJp.channels.BROWSE.encodedCT);
    expect(() =>
      xboxAdapter.parseHotListing(JSON.stringify(allJp), JP, result.next?.[0] as PlanEntry),
    ).toThrow(expect.objectContaining({ signal: "broken_continuation_invalid" }));
  });

  it("runs the HOT sweep on sales and Game Pass, without the sale listing where emerald ignores it", () => {
    expect(xboxAdapter.hotListingPlan(US).map((e) => e.key)).toEqual([
      "xbox:sale:us:p0",
      "xbox:gamepass:us:p0",
    ]);
    expect(xboxAdapter.hotListingPlan(JP).map((e) => e.key)).toEqual(["xbox:gamepass:jp:p0"]);
  });

  it("links to xbox.com's own product page in the market's locale", () => {
    expect(xboxAdapter.productUrl("9NJ6F163VF8C", "jp")).toBe(
      "https://www.xbox.com/ja-JP/games/store/_/9NJ6F163VF8C",
    );
    expect(xboxAdapter.productIdPattern.test("9NJ6F163VF8C")).toBe(true);
  });

  it("passes the canary when the sale listing and displaycatalog agree", async () => {
    const reads: string[] = [];
    const result = await xboxAdapter.canary(async (entry) => {
      reads.push(entry.key);
      return entry.url.includes("displaycatalog")
        ? JSON.stringify(catalogCanary)
        : JSON.stringify(saleUs);
    });
    expect(reads).toEqual(["xbox:sale:us:p0", "xbox:canary:dc:9P8RQH67TTT1"]);
    expect(result).toEqual({ failures: [], storeCalls: 2, productsChecked: 5 });
  });

  describe("canary for a listing with a giveaway", () => {
    const [first, second] = saleUs.productSummaries.map(({ productId, specificPrices }) => {
      const [{ listPrice, msrp }] = specificPrices.purchaseable;
      return { productId, listPrice, msrp };
    });
    const catalogOf = (products: (typeof first)[]) =>
      JSON.stringify({
        Products: products.map(({ productId, listPrice, msrp }) => ({
          ProductId: productId,
          DisplaySkuAvailabilities: [
            {
              Availabilities: [
                {
                  Actions: ["Details", "Purchase", "Browse"],
                  OrderManagementData: {
                    Price: { CurrencyCode: "USD", ListPrice: listPrice, MSRP: msrp },
                  },
                },
              ],
            },
          ],
        })),
      });
    const run = async (listing: string, catalog: (typeof first)[]) => {
      const reads: string[] = [];
      const { failures } = await xboxAdapter.canary(async (entry) => {
        reads.push(entry.url);
        return entry.url.includes("displaycatalog") ? catalogOf(catalog) : listing;
      });
      expect(reads).toHaveLength(2);
      return { failures, ids: new URL(reads[1]).searchParams.get("bigIds")?.split(",") };
    };
    const free = (product: typeof first) => ({ ...product, listPrice: 0 });
    const secondFree = JSON.stringify({
      ...saleUs,
      productSummaries: saleUs.productSummaries.map((summary, index) => {
        const [price] = summary.specificPrices.purchaseable;
        const purchaseable = [{ ...price, listPrice: 0, discountPercentage: 100 }];
        return index === 1 ? { ...summary, specificPrices: { purchaseable } } : summary;
      }),
    });

    it("passes when displaycatalog also sells it for nothing", async () => {
      expect(await run(saleAt("0", "100"), [free(first)])).toEqual({
        failures: [],
        ids: [first.productId],
      });
      expect(await run(secondFree, [first, free(second)])).toEqual({
        failures: [],
        ids: [first.productId, second.productId],
      });
    });

    it("fails when displaycatalog quotes a price, another regular price or no price", async () => {
      const at = `${first.productId}: listing ${Math.round(first.msrp * 100)}/0, displaycatalog `;
      for (const quote of [first, { ...free(first), msrp: 10 }, { ...free(first), msrp: 0 }]) {
        const { failures } = await run(saleAt("0", "100"), [quote]);
        expect(failures).toEqual([expect.stringContaining(at)]);
      }
      expect((await run(saleAt("0", "100"), [])).failures).toEqual([expect.stringContaining(at)]);
    });

    it("fails when displaycatalog quotes a price for a giveaway further down", async () => {
      const { failures } = await run(secondFree, [first, second]);
      expect(failures).toEqual([expect.stringMatching(`^${second.productId}: listing \\d+/0`)]);
    });
  });

  it("fails the canary when displaycatalog disagrees with the listing", async () => {
    const result = await xboxAdapter.canary(async (entry) =>
      entry.url.includes("displaycatalog") ? JSON.stringify(catalogUs) : JSON.stringify(saleUs),
    );
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^9P8RQH67TTT1: listing 3999\/1999/);
  });

  it("fails the canary on an empty or broken listing", async () => {
    const result = await xboxAdapter.canary(async () => "{}");
    expect(result.failures).toEqual([
      "sale listing returned no products",
      "sale listing has no discounted product",
    ]);
  });
});
