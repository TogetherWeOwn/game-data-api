import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  classifyResponse,
  editionFromName,
  gridKey,
  parseGrid,
  parseProduct,
  productKey,
  PSN_CATEGORIES,
  valueToMinor,
} from "../../../src/stores/psn";
import gridUs from "../../fixtures/psn/grid-en-us-ps5-page1.json";
import gridUsDeals from "../../fixtures/psn/grid-en-us-deals-newhash.json";
import gridDe from "../../fixtures/psn/grid-de-de-deals.json";
import gridJp from "../../fixtures/psn/grid-ja-jp-deals.json";
import prodSale from "../../fixtures/psn/product-en-us-sale.json";
import prodPlusDiscount from "../../fixtures/psn/product-en-us-plus-discount.json";
import prodPlusCatalog from "../../fixtures/psn/product-en-us-plus-catalog.json";
import prodPlusTrial from "../../fixtures/psn/product-en-us-plus-trial.json";
import prodEaTrial from "../../fixtures/psn/product-en-gb-ea-trial.json";
import prodJp from "../../fixtures/psn/product-ja-jp.json";
import prodKr from "../../fixtures/psn/product-ko-kr.json";
import notWhitelisted from "../../fixtures/psn/error-not-whitelisted.json";
import akamai from "../../fixtures/psn/blocked-akamai.html?raw";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-02T12:00:00Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

const ps5 = PSN_CATEGORIES.allPs5Games;
const deals = PSN_CATEGORIES.allDeals;
const byId = <T extends { storeProductId: string }>(xs: T[], id: string) => {
  const x = xs.find((o) => o.storeProductId === id);
  if (!x) throw new Error(`missing ${id}`);
  return x;
};

describe("parseGrid", () => {
  const res = parseGrid(gridKey("US", ps5, 0), gridUs);

  it("parses purchasable products and reports unavailable ones as unpriced", () => {
    expect(res.seen).toBe(7);
    expect(res.parsed).toBe(7);
    const unpriced = res.offers.filter((o) => o.unpriced);
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]).toMatchObject({ priceMinor: 0, basePriceMinor: 0, isFree: false });
  });

  it("normalises a full game with region currency and grouping", () => {
    expect(byId(res.offers, "UP9000-PPSA19249_00-LAUFEY0000000000")).toEqual({
      store: "psn",
      storeProductId: "UP9000-PPSA19249_00-LAUFEY0000000000",
      storeGroupId: "PPSA19249_00",
      title: "God of War Laufey™",
      edition: "Standard",
      kind: "game",
      region: "US",
      currency: "USD",
      priceMinor: 6999,
      basePriceMinor: 6999,
      discountPercent: 0,
      isFree: false,
      memberUpsell: "none",
      url: "https://store.playstation.com/en-us/product/UP9000-PPSA19249_00-LAUFEY0000000000",
    });
  });

  it("labels editions and discounts", () => {
    const dde = byId(res.offers, "UP9000-PPSA19249_00-LAUFEYDDE0000000");
    expect(dde.kind).toBe("edition");
    expect(dde.edition).toBe("Digital Deluxe Edition");
    expect(dde.storeGroupId).toBe("PPSA19249_00");
    const sale = byId(res.offers, "UP6974-PPSA28157_00-0034163356920070");
    expect([sale.priceMinor, sale.basePriceMinor, sale.discountPercent]).toEqual([1274, 1499, 15]);
  });

  it("handles free games and unambiguous PS Plus catalog marks only", () => {
    const free = byId(res.offers, "JB2237-PPSA36732_00-0226709531389211");
    expect([free.isFree, free.priceMinor]).toEqual([true, 0]);
    expect(byId(res.offers, "UP3643-PPSA36332_00-0420289286760563").subscriptions).toEqual([
      "PS_PLUS_EXTRA",
    ]);
    // "Premium" also marks 1-hour trials: left to the product read.
    expect(byId(res.offers, "UB0683-PPSA40965_00-0926715240718183").subscriptions).toBeUndefined();
  });

  it("fans out remaining pages from page 1 only, capped at offset 10,000", () => {
    expect(res.next).toHaveLength(9);
    expect(res.next[0].key).toBe(gridKey("US", ps5, 1000));
    expect(res.next.at(-1)?.key).toBe(gridKey("US", ps5, 9000));
    expect(parseGrid(gridKey("US", ps5, 1000), gridUs).next).toEqual([]);
  });

  it("maps add-ons, virtual currency and other subscriptions", () => {
    const r = parseGrid(gridKey("US", deals, 0), gridUsDeals);
    expect(byId(r.offers, "UP9000-PPSA01317_00-GT7IGC5MWPP10009").kind).toBe("dlc");
    expect(byId(r.offers, "UP9000-PPSA30630_00-STB1500000000000").kind).toBe("currency");
    expect(byId(r.offers, "UP0006-CUSA05770_00-BATTLEFRONTII000").subscriptions).toEqual([
      "EA_PLAY",
    ]);
    expect(byId(r.offers, "UP1004-PPSA03420_00-GTAOSTANDALONE01").subscriptions).toEqual([
      "GTA_PLUS",
    ]);
    const rdr = byId(r.offers, "UP1004-CUSA03041_00-RDR2ULTMEDTNBUND");
    expect([rdr.priceMinor, rdr.basePriceMinor, rdr.discountPercent, rdr.edition]).toEqual([
      1999,
      9999,
      80,
      "Ultimate Edition",
    ]);
  });

  it("parses EUR display prices and localised discount text (de-DE)", () => {
    const r = parseGrid(gridKey("DE", deals, 0), gridDe);
    const fc = byId(r.offers, "UP0006-PPSA34015_00-27ULTIMATEBUNDLE");
    expect([fc.currency, fc.priceMinor, fc.basePriceMinor, fc.discountPercent]).toEqual([
      "EUR",
      5499,
      10999,
      50,
    ]);
    expect(byId(r.offers, "UP2282-PPSA25907_00-0800523305631713").subscriptions).toBeUndefined();
    expect(fc.url).toContain("/de-de/product/");
  });

  it("keeps JPY in whole yen (ja-JP)", () => {
    const r = parseGrid(gridKey("JP", deals, 0), gridJp);
    const kh = byId(r.offers, "JP0082-PPSA35876_00-KHCOLLECTION00JP");
    expect([kh.currency, kh.priceMinor, kh.basePriceMinor, kh.discountPercent]).toEqual([
      "JPY",
      6600,
      11000,
      40,
    ]);
    expect(r.parsed).toBe(r.seen);
  });
});

describe("parseProduct", () => {
  it("reads numeric prices, currency and sale end", () => {
    const [o] = parseProduct(productKey("US", "UP0002-CUSA08829_00-CODMWTHEGAME0001"), prodSale, {
      kind: "game",
    }).offers;
    expect(o).toMatchObject({
      storeProductId: "UP0002-CUSA08829_00-CODMWTHEGAME0001",
      currency: "USD",
      priceMinor: 1499,
      basePriceMinor: 5999,
      discountPercent: 75,
      saleEndsAt: new Date(1797321540000).toISOString(),
      kind: "game",
    });
    expect(o.subscriptions).toBeUndefined();
    expect(o.subscriptionPriceMinor).toBeUndefined();
  });

  it("reads the PS Plus member price", () => {
    const [o] = parseProduct(
      productKey("US", "UP2282-PPSA25907_00-0800523305631713"),
      prodPlusDiscount,
    ).offers;
    expect([o.priceMinor, o.basePriceMinor, o.discountPercent, o.subscriptionPriceMinor]).toEqual([
      2999, 2999, 0, 2549,
    ]);
    expect(o.saleEndsAt).toBeUndefined();
  });

  it("marks PS Plus Extra catalog inclusion and ignores trials", () => {
    const [cat] = parseProduct(
      productKey("US", "UP3643-PPSA36332_00-0420289286760563"),
      prodPlusCatalog,
    ).offers;
    expect(cat.subscriptions).toEqual(["PS_PLUS_EXTRA"]);
    expect([cat.priceMinor, cat.isFree]).toEqual([1499, false]);
    const [trial] = parseProduct(
      productKey("US", "UB0683-PPSA40965_00-0926715240718183"),
      prodPlusTrial,
    ).offers;
    expect(trial.subscriptions).toBeUndefined();
    expect(trial.priceMinor).toBe(599);
    const [ea] = parseProduct(
      productKey("GB", "UP0006-PPSA34015_00-27ULTIMATEBUNDLE"),
      prodEaTrial,
    ).offers;
    expect([ea.currency, ea.priceMinor, ea.basePriceMinor, ea.subscriptions]).toEqual([
      "GBP",
      4999,
      9999,
      undefined,
    ]);
  });

  it.each<[shown: string | null, tiers: string[] | undefined]>([
    ["Included", ["PS_PLUS_EXTRA"]],
    ["Im Abo enthalten", ["PS_PLUS_EXTRA"]],
    ["구독 지원", ["PS_PLUS_EXTRA"]],
    [null, ["PS_PLUS_EXTRA"]],
    ["$0.00", ["PS_PLUS_EXTRA"]],
    ["$7.49", undefined],
    ["R$0.00", undefined],
    ["$７.４９", undefined],
    ["$٧.٤٩", undefined],
    ["$--", undefined],
    ["--円", undefined],
    ["--원", undefined],
  ])("reads the tiers of an offer with value 0 that shows %s", (shown, tiers) => {
    const page = structuredClone(prodPlusCatalog);
    const { price } = page.data.productRetrieve.webctas.find(
      (c) => c.type === "UPSELL_PS_PLUS_GAME_CATALOG",
    )!;
    Object.assign(price, { discountedValue: 0, discountedPrice: shown });
    const [game] = parseProduct(
      productKey("US", "UP3643-PPSA36332_00-0420289286760563"),
      page,
    ).offers;
    expect([game.priceMinor, game.subscriptions]).toEqual([1499, tiers]);
  });

  it("uses zero-decimal minor units for JPY and KRW", () => {
    const [jp] = parseProduct(
      productKey("JP", "JP0367-PPSA31245_00-00EDF62DXEDITION"),
      prodJp,
    ).offers;
    expect([jp.currency, jp.priceMinor, jp.subscriptionPriceMinor]).toEqual(["JPY", 9900, 8910]);
    const [kr] = parseProduct(
      productKey("KR", "EP1439-PPSA36395_00-0801025643898279"),
      prodKr,
    ).offers;
    expect([kr.currency, kr.priceMinor, kr.subscriptionPriceMinor]).toEqual(["KRW", 79000, 71100]);
  });

  it("returns a parse miss when the product is missing", () => {
    expect(parseProduct(productKey("US", "X"), { data: { productRetrieve: null } })).toEqual({
      offers: [],
      next: [],
      seen: 1,
      parsed: 0,
    });
  });
});

describe("helpers", () => {
  it("takes API values only when the display shows exactly the same amount in the region's currency", () => {
    expect(valueToMinor(6999, "$69.99", "USD")).toBe(6999);
    expect(valueToMinor(9900, "¥9,900", "JPY")).toBe(9900);
    expect(valueToMinor(34990, "R$ 349,90", "BRL")).toBe(34990);
    expect(valueToMinor(0, "Included", "USD")).toBe(0);
    expect(valueToMinor(1299, "$0.13", "USD")).toBeNull();
    expect(valueToMinor(1299, "R$0.13", "USD")).toBeNull();
    expect(valueToMinor(1299, "A$12.99", "USD")).toBeNull();
    expect(valueToMinor(1299, "€12,99", "USD")).toBeNull();
    expect(valueToMinor(1499, "¥１,４９９", "JPY")).toBe(1499);
    expect(valueToMinor(1499, "１，４９９円", "JPY")).toBe(1499);
    expect(valueToMinor(1499, "＄１４．９９", "USD")).toBe(1499);
    expect(valueToMinor(1499, "¥７,４９９", "JPY")).toBeNull();
    expect(valueToMinor(1499, "¥１４,９９", "JPY")).toBeNull();
    expect(valueToMinor(1499, "－¥１,４９９", "JPY")).toBeNull();
  });

  it("extracts edition labels", () => {
    expect(editionFromName("Backrooms Level X - Deluxe Edition", "edition")).toBe("Deluxe Edition");
    expect(editionFromName("Mycopunk", "game")).toBe("Standard");
    expect(editionFromName("Power Pack", "dlc")).toBeUndefined();
  });
});

describe("classifyResponse", () => {
  it("classifies live shapes", () => {
    expect(classifyResponse(200, JSON.stringify(gridUs))).toBe("ok");
    expect(classifyResponse(200, JSON.stringify(prodSale))).toBe("ok");
    const grid = (products: unknown[], pageInfo?: unknown) =>
      JSON.stringify({ data: { categoryGridRetrieve: { products, pageInfo } } });
    expect(classifyResponse(200, grid([], { offset: 0, totalCount: 0 }))).toBe("empty");
    expect(
      classifyResponse(200, grid([], { offset: 2000, size: 1000, totalCount: 1500, isLast: true })),
    ).toBe("ok");
    expect(classifyResponse(200, grid([], { offset: 0, totalCount: 5000 }))).toBe("blocked");
    expect(classifyResponse(200, grid([]))).toBe("blocked");
    expect(classifyResponse(200, JSON.stringify({ data: 42 }))).toBe("broken");
    expect(classifyResponse(200, "[]")).toBe("broken");
    expect(classifyResponse(400, JSON.stringify(notWhitelisted))).toBe("broken");
  });

  it("flags blocks", () => {
    expect(classifyResponse(200, akamai)).toBe("blocked");
    expect(classifyResponse(403, "")).toBe("blocked");
    expect(classifyResponse(429, "{}")).toBe("blocked");
    expect(classifyResponse(302, "", "https://my.account.sony.com/central/signin/")).toBe(
      "blocked",
    );
    expect(
      classifyResponse(302, JSON.stringify(gridUs), "https://web.np.playstation.com/elsewhere"),
    ).toBe("broken");
    expect(
      classifyResponse(
        200,
        JSON.stringify({ data: { productRetrieve: { id: "x", name: "Captcha Challenge" } } }),
      ),
    ).toBe("ok");
  });
});
