import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { adapterFor } from "../src/prices/engine";
import { computeLows } from "../src/prices/lows";
import {
  decimalTextToMinor,
  displayToMinor,
  hundredthsToMinor,
  isValidPricedOffer,
  majorToMinor,
  MAX_MINOR,
} from "../src/prices/money";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import type { PricedOffer } from "../src/prices/types";
import { priceFields } from "../src/stores/battlenet/parse";
import { parseDiscoverDetail } from "../src/stores/discover/parse";
import { parseEpicFreeGames } from "../src/stores/epic/parse";
import { fortunaOffer, fortunaShownMinor } from "../src/stores/fortuna/parse";
import { parseGamesplanetFeed } from "../src/stores/gamesplanet/parse";
import {
  decimalToMinor as gogDecimalToMinor,
  displayToMinor as gogDisplayToMinor,
  parseGogCatalogPage,
  parseGogPrices,
} from "../src/stores/gog/parse";
import { decimalToMinor, discountPercent, displayPriceToMinor } from "../src/stores/money";
import { parseMuvePrices } from "../src/stores/muve/parse";
import { valueToMinor } from "../src/stores/psn/parse";
import { discountPercent as sharedDiscountPercent, pricedOffer } from "../src/stores/shared";
import discProd from "./fixtures/discover/product-de.json";
import eaGame from "./fixtures/ea/game-battlefield-1-us.json";
import epicFree from "./fixtures/epic/free_games_us.json";
import fanUs from "./fixtures/fanatical/us_full_page0.json";
import ggPage from "./fixtures/gamersgate/games_p1.json";
import gpXml from "./fixtures/gamesplanet/us_feed.xml?raw";
import gmgSlice from "./fixtures/gmg/algolia-us-58000-60000.json";
import gmgPdp from "./fixtures/gmg/pdp-the-blood-of-dawnwalker-pc.html?raw";
import gogFree from "./fixtures/gog/catalog_us_usd_free.json";
import gogUs from "./fixtures/gog/catalog_us_usd_game.json";
import humbleSaleHtml from "./fixtures/humble/product_sale.html?raw";
import igXml from "./fixtures/indiegala/page1.xml?raw";
import jbPage from "./fixtures/joybuggy/page1.json";
import mgsAction from "./fixtures/macgamestore/action_p1.html?raw";
import mgsProd from "./fixtures/macgamestore/product_3221.html?raw";
import muvePrices from "./fixtures/muve/prices-de.json";
import psnGrid from "./fixtures/psn/grid-en-us-ps5-page1.json";
import psnProd from "./fixtures/psn/product-en-us-sale.json";
import steamUs from "./fixtures/steam-appdetails-us.json";
import twoGameUs from "./fixtures/twogame/en-us-shard34.json";
import ubiFr from "./fixtures/ubisoft/listing-fr.json";
import wgsAll from "./fixtures/wingamestore/all_p1.html?raw";
import wgsProd from "./fixtures/wingamestore/product_16105.html?raw";
import xboxDc from "./fixtures/xbox/displaycatalog-browse-us.json";
import { call, createAccount, migrate } from "./helpers";
import { parseRawGiveaway, RAW_GIVEAWAYS } from "./raw-giveaways";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const US = { code: "us", currency: "USD" };
const DE = { code: "de", currency: "EUR" };
const FR = { code: "fr", currency: "EUR" };

describe("money and offer boundaries", () => {
  it("rejects empty, malformed, wordy, signed, and sub-minor amounts instead of returning zero", () => {
    for (const bad of ["", "   ", "0x0", -1, 0.001, Number.NaN]) {
      expect(() => decimalToMinor(bad, "USD")).toThrow();
    }
    expect(decimalToMinor("0", "USD")).toBe(0);
    expect(decimalToMinor(0, "USD")).toBe(0);

    for (const bad of [
      "",
      "Error 0",
      "N/A 0",
      "0 items",
      "$0,000",
      "$0.000",
      "$0.004",
      "-$0.00",
      "TBD $0.00",
    ]) {
      expect(displayPriceToMinor(bad, "USD"), bad).toBeNull();
    }
    expect(displayPriceToMinor("$12.99/month", "USD")).toBe(1299);
    expect(displayPriceToMinor("$0.00", "USD")).toBe(0);

    for (const bad of [
      "",
      "Error 0.00",
      "N/A $0.00",
      "Unavailable 0.00",
      "$0,000.00",
      "$1.234.00",
      "-$0.00",
    ]) {
      expect(displayToMinor(bad, "USD"), bad).toBeNull();
    }
    expect(displayToMinor("¥0,000", "JPY")).toBeNull();
    expect(displayToMinor("¥0", "JPY")).toBe(0);
    expect(displayToMinor("1 049,--€", "EUR")).toBe(104900);
    expect(Object.is(majorToMinor(-0, "USD"), 0)).toBe(true);
    expect(majorToMinor(1e-9, "USD")).toBeNull();
    expect(hundredthsToMinor(MAX_MINOR + 1, "JPY")).toBeNull();

    for (const bad of [
      "",
      "-$0.00",
      "-$19.99",
      "Error 0",
      "N/A 0",
      "$0.000",
      "0..00",
      "$1,23.45",
      "00",
    ]) {
      expect(gogDisplayToMinor(bad, "USD"), bad).toBeNull();
    }
    expect(gogDisplayToMinor("0", "USD")).toBe(0);
    expect(gogDisplayToMinor("$0.00", "USD")).toBe(0);
    expect(gogDisplayToMinor("1\u00a0300\u00a0₽", "RUB")).toBe(130000);
  });

  it("rejects a positive decimal too small for a double instead of returning zero", () => {
    const tiny = `0.${"0".repeat(330)}1`;
    expect(Number(tiny)).toBe(0);
    expect(() => decimalToMinor(tiny, "USD")).toThrow();
    expect(() => decimalToMinor(tiny, "JPY")).toThrow();
    expect(decimalToMinor(`0.${"0".repeat(331)}`, "USD")).toBe(0);
    expect(decimalToMinor("19.99", "USD")).toBe(1999);
    expect(decimalTextToMinor(tiny, "USD")).toBeNull();
    expect(gogDecimalToMinor(tiny, "USD")).toBeNull();
    for (const parse of [displayToMinor, displayPriceToMinor, gogDisplayToMinor]) {
      expect(parse(tiny, "USD")).toBeNull();
      expect(parse(`$${tiny}`, "USD")).toBeNull();
    }
  });

  it("reads an amount only when every currency mark belongs to its currency", () => {
    for (const parse of [displayToMinor, displayPriceToMinor, gogDisplayToMinor]) {
      for (const [text, currency] of [
        ["€0.00", "USD"],
        ["0.00 €", "USD"],
        ["R$0.00", "USD"],
        ["C$0.00", "USD"],
        ["¥0.00", "USD"],
        ["GBP 0.00", "USD"],
        ["$0.00 €", "USD"],
        ["€0.00 $", "USD"],
        ["€$0.00", "USD"],
        ["$0.00 EUR", "USD"],
        ["€19.99", "USD"],
        ["$19.99 €", "USD"],
        ["$0.00", "GBP"],
        ["$0,00", "EUR"],
        ["$0,00", "BRL"],
        ["$0", "JPY"],
        ["A$19.99", "CAD"],
      ]) {
        expect(parse(text, currency), `${text} as ${currency}`).toBeNull();
      }
      for (const [text, currency, minor] of [
        ["$0.00", "USD", 0],
        ["US$19.99", "USD", 1999],
        ["$0.00 USD", "USD", 0],
        ["£0.00", "GBP", 0],
        ["0,00 €", "EUR", 0],
        ["R$ 59,90", "BRL", 5990],
        ["CDN$ 79.99", "CAD", 7999],
        ["$79.99", "CAD", 7999],
        ["A$19.99", "AUD", 1999],
        ["149,00 zł", "PLN", 14900],
        ["¥ 2,633", "JPY", 2633],
        ["100円", "JPY", 100],
        ["¥19.00", "CNY", 1900],
        ["19,00 руб.", "RUB", 1900],
      ] as const) {
        expect(parse(text, currency), `${text} as ${currency}`).toBe(minor);
      }
    }
    for (const parse of [displayToMinor, displayPriceToMinor]) {
      for (const [text, currency, minor] of [
        ["79,000원", "KRW", 79000],
        ["₩79,000", "KRW", 79000],
        ["NT$2,610.00", "TWD", 261000],
        ["149,00 kr.", "DKK", 14900],
        ["CHF 12.50", "CHF", 1250],
        ["S/.19.90", "PEN", 1990],
      ] as const) {
        expect(parse(text, currency), `${text} as ${currency}`).toBe(minor);
      }
    }
  });

  it("requires explicit free confirmation in pricedOffer and never reports 100% off for positive prices", () => {
    expect(pricedOffer("p1", "USD", 0, null, {})).toBe("unconfirmed_free_price");
    expect(pricedOffer("p1", "USD", 19.99, { major: 0 }, {})).toBe("unconfirmed_free_price");
    expect(pricedOffer("p1", "USD", 19.99, { major: 0 }, {}, { allowFree: true })).toMatchObject({
      status: "priced",
      initialMinor: 1999,
      finalMinor: 0,
      discountPercent: 100,
    });
    expect(sharedDiscountPercent(10000, 1)).toBe(99);
    expect(sharedDiscountPercent(10000, 0)).toBe(100);
    expect(discountPercent(1, 10000)).toBe(99);
    expect(discountPercent(0, 10000)).toBe(100);
  });

  it("validates PricedOffer invariants in isValidPricedOffer", () => {
    const base: PricedOffer = {
      productId: "p1",
      status: "priced",
      currency: "USD",
      initialMinor: 1999,
      finalMinor: 999,
      discountPercent: 50,
    };
    expect(isValidPricedOffer(base)).toBe(true);
    expect(isValidPricedOffer({ ...base, finalMinor: 0, discountPercent: 100 })).toBe(true);
    expect(
      isValidPricedOffer({ ...base, initialMinor: 0, finalMinor: 0, discountPercent: 0 }),
    ).toBe(true);
    for (const invalid of [
      { ...base, currency: "XXX" },
      { ...base, finalMinor: 0, discountPercent: 0 },
      { ...base, finalMinor: 0, discountPercent: 99 },
      { ...base, initialMinor: 0, finalMinor: 0, discountPercent: 30 },
      { ...base, finalMinor: 1, discountPercent: 100 },
      { ...base, finalMinor: 1999, discountPercent: 10 },
      { ...base, finalMinor: 2500 },
      { ...base, finalMinor: -1 },
      { ...base, initialMinor: MAX_MINOR + 1 },
      { ...base, saleEndsAt: -5 },
      { ...base, member: { program: "", priceMinor: 500, endsAt: null } },
      { ...base, member: { program: "PLUS", priceMinor: 999, endsAt: null } },
      { ...base, member: { program: "PLUS", priceMinor: 500, endsAt: 0 } },
    ]) {
      expect(isValidPricedOffer(invalid)).toBe(false);
    }
  });
});

describe("store parser zero-price safety and giveaway preservation", () => {
  it("guards Steam, GOG, Epic, PSN, Battle.net, EA, and Ubisoft while preserving giveaways", () => {
    const badSteam = structuredClone(steamUs);
    Object.assign(badSteam["1091500"].data.price_overview, {
      initial: 1999,
      final: 0,
      discount_percent: 99,
      initial_formatted: "$19.99",
      final_formatted: "$0.00",
    });
    expect(steamAdapter.parseBatch(JSON.stringify(badSteam), ["1091500"], US).rejected).toEqual([
      { productId: "1091500", reason: "inconsistent_discount" },
    ]);

    const foreignSteam = structuredClone(steamUs);
    Object.assign(foreignSteam["1091500"].data.price_overview, {
      initial: 1999,
      final: 0,
      discount_percent: 100,
      initial_formatted: "$19.99",
      final_formatted: "$0.00 €",
    });
    expect(steamAdapter.parseBatch(JSON.stringify(foreignSteam), ["1091500"], US)).toMatchObject({
      offers: [],
      rejected: [{ productId: "1091500", reason: "formatted_final_mismatch" }],
    });

    const gogBad = structuredClone(gogUs);
    gogBad.products = [gogBad.products[0]];
    gogBad.products[0].price.final = "$0.00";
    gogBad.products[0].price.finalMoney.amount = "0.00";
    gogBad.products[0].price.finalMoney.discount = "9.99";
    gogBad.products[0].price.discount = null;
    expect(parseGogCatalogPage(JSON.stringify(gogBad), US).rejected).toEqual([
      { productId: "1207658787", reason: "unconfirmed_free_price" },
    ]);

    const gogBadDiscountAmt = structuredClone(gogUs);
    gogBadDiscountAmt.products = [gogBadDiscountAmt.products[0]];
    gogBadDiscountAmt.products[0].price.finalMoney.discount = "1.00";
    expect(parseGogCatalogPage(JSON.stringify(gogBadDiscountAmt), US).rejected).toEqual([
      { productId: "1207658787", reason: "discount_mismatch" },
    ]);

    const gogBadPct = structuredClone(gogUs);
    gogBadPct.products = [gogBadPct.products[0]];
    gogBadPct.products[0].price.discount = "-100%";
    expect(parseGogCatalogPage(JSON.stringify(gogBadPct), US).rejected).toEqual([
      { productId: "1207658787", reason: "discount_mismatch" },
    ]);

    const gogFreeBadDisc = {
      ...gogFree,
      products: [
        { ...gogFree.products[0], price: { ...gogFree.products[0].price, discount: "-100%" } },
      ],
    };
    expect(parseGogCatalogPage(JSON.stringify(gogFreeBadDisc), US).rejected).toEqual([
      { productId: "1749944763", reason: "discount_mismatch" },
    ]);

    const gogGiveaway = structuredClone(gogUs);
    gogGiveaway.products = [gogGiveaway.products[0]];
    gogGiveaway.products[0].price.final = "$0.00";
    gogGiveaway.products[0].price.finalMoney.amount = "0.00";
    gogGiveaway.products[0].price.finalMoney.discount = "9.99";
    gogGiveaway.products[0].price.discount = "-100%";
    expect(parseGogCatalogPage(JSON.stringify(gogGiveaway), US).offers[0]).toMatchObject({
      status: "priced",
      initialMinor: 999,
      finalMinor: 0,
      discountPercent: 100,
    });
    expect(
      parseGogPrices(
        JSON.stringify({
          _embedded: {
            items: [
              {
                _embedded: {
                  product: { id: 1 },
                  prices: [
                    { currency: { code: "USD" }, basePrice: "500 USD", finalPrice: "900 USD" },
                  ],
                },
              },
            ],
          },
        }),
        US,
      ).size,
    ).toBe(0);

    gogGiveaway.products[0].price.final = "€0.00";
    expect(parseGogCatalogPage(JSON.stringify(gogGiveaway), US)).toMatchObject({
      offers: [],
      rejected: [{ productId: "1207658787", reason: "display_mismatch" }],
    });

    const epicForeign = structuredClone(epicFree);
    epicForeign.data.Catalog.searchStore.elements[1].price.totalPrice.fmtPrice.discountPrice =
      "€0.00";
    expect(
      parseEpicFreeGames(JSON.stringify(epicForeign), US, NOW).rejected.map((r) => r.reason),
    ).toContain("display_mismatch");

    const epicBad = structuredClone(epicFree);
    epicBad.data.Catalog.searchStore.elements[1].price.totalPrice.discount = 0;
    expect(
      parseEpicFreeGames(JSON.stringify(epicBad), US, NOW).rejected.map((r) => r.reason),
    ).toContain("discount_mismatch");

    const epicNoDisc = structuredClone(epicFree);
    delete (
      epicNoDisc.data.Catalog.searchStore.elements[1].price.totalPrice as { discount?: number }
    ).discount;
    expect(
      parseEpicFreeGames(JSON.stringify(epicNoDisc), US, NOW).rejected.map((r) => r.reason),
    ).toContain("unconfirmed_free_price");

    const epicBadBaseDisp = structuredClone(epicFree);
    epicBadBaseDisp.data.Catalog.searchStore.elements[1].price.totalPrice.fmtPrice.originalPrice =
      "$99.99";
    expect(
      parseEpicFreeGames(JSON.stringify(epicBadBaseDisp), US, NOW).rejected.map((r) => r.reason),
    ).toContain("display_mismatch");

    expect(valueToMinor(0, "Unavailable", "USD")).toBeNull();
    expect(valueToMinor(0, "", "USD")).toBeNull();
    expect(valueToMinor(0, null, "USD")).toBeNull();
    expect(valueToMinor(0, "Free", "USD")).toBe(0);
    expect(valueToMinor(0, "Included", "USD")).toBe(0);

    const psnAdapter = adapterFor("psn")!;
    if (psnAdapter.mode === "listing") {
      const psnBadGrid = {
        data: {
          categoryGridRetrieve: {
            ...psnGrid.data.categoryGridRetrieve,
            products: [
              {
                ...psnGrid.data.categoryGridRetrieve.products[0],
                price: {
                  isFree: false,
                  basePrice: "$0.00",
                  discountedPrice: "$0.00",
                  discountText: null,
                  upsellServiceBranding: ["NONE"],
                },
              },
            ],
          },
        },
      };
      expect(
        psnAdapter.parseListing(JSON.stringify(psnBadGrid), US, {
          key: "psn:grid:US:44d8bb20-653e-431e-8ad0-c0a365f68d2f:0",
          url: "https://psn",
        }).offers,
      ).toEqual([]);
    }

    const psnBadProd = structuredClone(psnProd);
    const cta = psnBadProd.data.productRetrieve.webctas.find((c) => c.type === "ADD_TO_CART")!;
    cta.price.discountedValue = 0;
    cta.price.discountedPrice = "$0.00";
    cta.price.discountText = "-50%";
    if (psnAdapter.mode === "listing") {
      const entry = psnAdapter.detailRequest!(psnBadProd.data.productRetrieve.id, US);
      expect(psnAdapter.parseDetail!(JSON.stringify(psnBadProd), US, entry, NOW).rejected).toEqual([
        {
          productId: psnBadProd.data.productRetrieve.id,
          reason: "unconfirmed_free_price",
          priceOnly: true,
        },
      ]);
    }

    expect(
      priceFields({
        currency: "USD",
        raw: 0,
        fullAmount: "Unavailable",
        discountAmount: "Unavailable",
      }),
    ).toBe("invalid");
    expect(priceFields({ currency: "USD", raw: 0, fullAmount: "Free" })).toMatchObject({
      priceMinor: 0,
      isFree: true,
    });

    const eaBad = structuredClone(eaGame);
    const eaEd = eaBad.platformDetails[0].editions[0];
    if ("price" in eaEd) eaEd.price.displayTotalWithDiscount = "Error 0.00";
    const eaAdapter = adapterFor("ea")!;
    if (eaAdapter.mode === "listing") {
      const eaEntry = eaAdapter.detailRequest!("battlefield/battlefield-1", US);
      expect(eaAdapter.parseDetail!(JSON.stringify(eaBad), US, eaEntry, NOW).rejected).toHaveLength(
        1,
      );
    }

    const ubiGiveaway = structuredClone(ubiFr);
    ubiGiveaway.hits = [ubiGiveaway.hits[0]];
    ubiGiveaway.nbHits = 1;
    ubiGiveaway.hits[0].availability = 1;
    ubiGiveaway.hits[0].default_price = { EUR: 29.99 };
    ubiGiveaway.hits[0].price = { EUR: 0 };
    ubiGiveaway.hits[0].promotion_percentage = 100;
    const ubiAdapter = adapterFor("ubisoft")!;
    if (ubiAdapter.mode === "listing") {
      const res = ubiAdapter.parseListing(JSON.stringify(ubiGiveaway), FR, {
        key: "ubisoft:fr:games",
        url: "https://store.ubisoft.com",
      });
      expect(res.offers[0]).toMatchObject({
        status: "priced",
        initialMinor: 2999,
        finalMinor: 0,
        discountPercent: 100,
      });

      const ubiCorrupt = structuredClone(ubiGiveaway);
      ubiCorrupt.hits[0].promotion_percentage = 0;
      const bad = ubiAdapter.parseListing(JSON.stringify(ubiCorrupt), FR, {
        key: "ubisoft:fr:games",
        url: "https://store.ubisoft.com",
      });
      expect(bad.offers).toEqual([]);
      expect(bad.rejected[0].reason).toBe("unconfirmed_free_price");
    }
  });

  it.each(Object.keys(RAW_GIVEAWAYS))(
    "reads a JSON price that rounds to zero as malformed, not free, for %s",
    (store) => {
      const adapter = adapterFor(store)!;
      const id = RAW_GIVEAWAYS[store].id(1);
      const read = (sale: string) => {
        const { offers, rejected } = parseRawGiveaway(adapter, id, sale, NOW);
        return {
          offer: offers.find((offer) => offer.productId === id),
          rejected: rejected.some((entry) => entry.productId === id),
        };
      };
      for (const sale of [
        "1e-400",
        "1E-400",
        "-1e-400",
        `0.${"0".repeat(330)}1`,
        `0.${"0".repeat(200)}1e-200`,
        "0.0000000001",
      ]) {
        expect(JSON.parse(`[${sale}]`)[0], sale).toBeCloseTo(0);
        expect(read(sale), sale).toEqual({ offer: undefined, rejected: true });
      }
      for (const sale of ["0", "0.00", "0e-400", `0.${"0".repeat(330)}`]) {
        expect(read(sale).offer, sale).toMatchObject({
          status: "priced",
          initialMinor: 1999,
          finalMinor: 0,
          discountPercent: 100,
        });
      }
    },
  );

  it("guards reseller and retail store parsers against unconfirmed zeroes and expired giveaways", () => {
    const deSku = (doc: typeof discProd) =>
      doc.sellableProductDetail.skus.find((s) => s.availableCountries.includes("DE"))!;
    const discAdapter = adapterFor("discover")!;
    const discEntry =
      discAdapter.mode === "listing"
        ? discAdapter.detailRequest!("test-slug", DE, {
            productUuid: discProd.sellableProductDetail.productId,
          })
        : { key: "", url: "" };
    const discBad = structuredClone(discProd);
    deSku(discBad).pricing.finalPrice = 0;
    deSku(discBad).pricing.discount = 30;
    expect(parseDiscoverDetail(JSON.stringify(discBad), DE, discEntry, NOW).rejected).toHaveLength(
      1,
    );

    const discExp = structuredClone(discProd);
    deSku(discExp).pricing.price = 1499;
    deSku(discExp).pricing.finalPrice = 0;
    deSku(discExp).pricing.discount = 100;
    deSku(discExp).pricing.promotionEndDate = "2026-12-01T00:00:00Z";
    expect(
      parseDiscoverDetail(JSON.stringify(discExp), DE, discEntry, NOW).offers[0],
    ).toMatchObject({
      status: "priced",
      initialMinor: 1499,
      finalMinor: 1499,
      discountPercent: 0,
    });

    const discFree = structuredClone(discExp);
    deSku(discFree).pricing.promotionEndDate = "2026-12-10T00:00:00Z";
    expect(
      parseDiscoverDetail(JSON.stringify(discFree), DE, discEntry, NOW).offers[0],
    ).toMatchObject({
      status: "priced",
      initialMinor: 1499,
      finalMinor: 0,
      discountPercent: 100,
    });

    expect(fortunaShownMinor(0.001, "USD")).toBeNull();
    expect(fortunaShownMinor(0.001, "JPY")).toBeNull();
    expect(
      fortunaOffer(
        { currency_code: "USD", base_srp: 19.99, discounted_srp: 0, discount_rate: 20 },
        { id: "f1", title: "F1" },
        US,
      ),
    ).toBe("unconfirmed_free_price");
    expect(
      fortunaOffer(
        { currency_code: "USD", base_srp: 19.99, discounted_srp: null, discount_rate: 50 },
        { id: "f1", title: "F1" },
        US,
      ),
    ).toBe("unreadable sale price");
    expect(
      fortunaOffer(
        { currency_code: "USD", base_srp: 19.99, discounted_srp: 0, discount_rate: 100 },
        { id: "f1", title: "F1" },
        US,
      ),
    ).toMatchObject({ status: "priced", finalMinor: 0, discountPercent: 100 });

    const ggBad = structuredClone(ggPage);
    ggBad.catalog = [
      { ...ggBad.catalog[0], raw_price: "0.00", price: "$ 0.00", discount_percent: 0 },
    ];
    const ggAdapter = adapterFor("gamersgate")!;
    if (ggAdapter.mode === "listing") {
      expect(
        ggAdapter.parseListing(JSON.stringify(ggBad), US, {
          key: "gamersgate:us:full:p1",
          url: "https://www.gamersgate.com/api/games/?page=1",
        }).offers,
      ).toEqual([]);
    }

    const wgsAdapter = adapterFor("wingamestore")!;
    if (wgsAdapter.mode === "listing") {
      const wgsEntry = wgsAdapter.detailRequest!("16105", US);
      const wgsBlank = wgsProd.replace(/"price":\s*"[^"]+"/, '"price": ""');
      expect(wgsAdapter.parseDetail!(wgsBlank, US, wgsEntry, NOW).offers).toEqual([]);
      const wgsListZero = wgsAll.replace(/<em><i>\$<\/i>[0-9.]+<\/em>/, "<em><i>$</i>0.00</em>");
      const wgsList = wgsAdapter.parseListing(wgsListZero, US, {
        key: "wingamestore:us:full:p1",
        url: "https://www.wingamestore.com/listing/all/?newmaxitems=100&page=1",
      });
      expect(wgsList.offers.filter((o) => o.status === "priced" && o.finalMinor === 0)).toEqual([]);
    }

    const fanBad = structuredClone(fanUs);
    const hit = fanBad.body.results[0].hits.find((h) => h.fullPrice?.USD && h.fullPrice.USD > 0)!;
    fanBad.body.results[0].hits = [{ ...structuredClone(hit), price: { USD: 0 }, on_sale: false }];
    const fanAdapter = adapterFor("fanatical")!;
    if (fanAdapter.mode === "listing") {
      const fanParsed = fanAdapter.parseListing(
        JSON.stringify(fanBad.body),
        US,
        fanBad.entry as never,
      );
      const fanId = `${hit.type}/${hit.slug}`;
      expect(fanParsed.offers.find((o) => o.productId === fanId)).toBeUndefined();
      expect(fanParsed.rejected).toContainEqual({
        productId: fanId,
        reason: "unconfirmed_free_price",
      });
    }

    const humBad = humbleSaleHtml
      .replace(/\\"currentPrice\\":\{[^}]*\\"centAmount\\":[0-9]+/, (m) =>
        m.replace(/[0-9]+$/, "0"),
      )
      .replace(/\\"isSale\\":true/, '\\"isSale\\":false');
    const humAdapter = adapterFor("humble")!;
    if (humAdapter.mode === "listing") {
      const res = humAdapter.parseListing(humBad, US, {
        key: "humble:us:product:sale",
        url: "https://www.humblebundle.com/store",
      });
      expect(res.offers.filter((o) => o.status === "priced" && o.finalMinor === 0)).toEqual([]);
    }

    const gmgAdapter = adapterFor("gmg")!;
    if (gmgAdapter.mode === "listing") {
      const gmgZero = structuredClone(gmgSlice);
      gmgZero.hits = [gmgZero.hits[0]];
      gmgZero.nbHits = 1;
      gmgZero.hits[0].Regions!.US!.Rrp = 29.99;
      gmgZero.hits[0].Regions!.US!.Drp = 0;
      expect(
        gmgAdapter.parseListing(JSON.stringify(gmgZero), US, {
          key: "gmg:us:ids:58000-60000",
          url: "https://algolia.net",
        }).offers,
      ).toEqual([]);
      const pdpZero = gmgPdp
        .replace(/"Price":\s*[0-9.]+/, '"Price":0')
        .replace(/"OldPrice":\s*[0-9.]+/, '"OldPrice":49.99');
      expect(
        gmgAdapter.parseDetail!(
          pdpZero,
          US,
          gmgAdapter.detailRequest!("the-blood-of-dawnwalker-pc", US),
          NOW,
        ).offers,
      ).toEqual([]);
    }

    const tgAdapter = adapterFor("2game")!;
    if (tgAdapter.mode === "listing") {
      const firstId = "0f576434-7492-443f-82c5-2068431abd7c";
      const pricedEntry = structuredClone(twoGameUs.prices.parents[firstId]);
      pricedEntry.choices = [pricedEntry.choices[0]];
      pricedEntry.choices[0].segments[0].price = "0.00";
      pricedEntry.choices[0].segments[0].compareAt = "19.99";
      const tgZero = {
        ...twoGameUs,
        prices: { ...twoGameUs.prices, parents: { [firstId]: pricedEntry } },
      };
      expect(
        tgAdapter.parseListing(
          JSON.stringify(tgZero),
          US,
          {
            key: "2game:us:shard:34",
            url: `https://2game.com/api/prices/en-us/${twoGameUs.release}/34`,
          },
          NOW,
        ).offers,
      ).toEqual([]);
    }

    const gpReg = adapterFor("gamesplanet")!.regions[0];
    const gpZero = parseGamesplanetFeed(
      gpXml.replace(/<price>[^<]+<\/price>/, "<price>0.00</price>"),
      gpReg as never,
    );
    expect(gpZero.offers.filter((o) => o.status === "priced" && o.finalMinor === 0)).toEqual([]);

    const igAdapter = adapterFor("indiegala")!;
    if (igAdapter.mode === "listing") {
      const igZero = igAdapter.parseListing(
        igXml.replace(
          /<discountPriceUSD>[^<]+<\/discountPriceUSD>/,
          "<discountPriceUSD>0.00</discountPriceUSD>",
        ),
        US,
        { key: "indiegala:us:page:1", url: "https://www.indiegala.com/store_games_rss?page=1" },
        NOW,
      );
      expect(igZero.offers.filter((o) => o.status === "priced" && o.finalMinor === 0)).toEqual([]);
    }

    const mgsAdapter = adapterFor("macgamestore")!;
    if (mgsAdapter.mode === "listing") {
      const mgsZero = mgsProd
        .replace(/"price":\s*"[^"]+"/, '"price": "0.00"')
        .replace(/<i>\$<\/i>[0-9.]+/, "<i>$</i>0.00");
      expect(
        mgsAdapter.parseDetail!(mgsZero, US, mgsAdapter.detailRequest!("3221", US), NOW).offers,
      ).toEqual([]);
      const mgsListZero = mgsAction.replace(/<i>\$<\/i>[0-9.]+/, "<i>$</i>0.00");
      const mgsList = mgsAdapter.parseListing(mgsListZero, US, {
        key: "macgamestore:us:cat:1:1",
        url: "https://www.macgamestore.com/category/1/Action/?page=1&orderby=title",
      });
      expect(mgsList.offers.filter((o) => o.status === "priced" && o.finalMinor === 0)).toEqual([]);
    }

    const jbAdapter = adapterFor("joybuggy")!;
    if (jbAdapter.mode === "listing") {
      const jbZero = [
        {
          ...structuredClone(jbPage[0]),
          isActive: true,
          gn_stock: 10,
          region: "US",
          price: 29.99,
          isSaleActive: true,
          salePrice: 0,
        },
      ];
      expect(
        jbAdapter.parseListing(JSON.stringify(jbZero), US, {
          key: "joybuggy:us:page:1",
          url: "https://www.joybuggy.com/api/products?page=1",
        }).offers,
      ).toEqual([]);
    }

    const xboxAdapter = adapterFor("xbox")!;
    if (xboxAdapter.mode === "batch") {
      const xboxZero = structuredClone(xboxDc);
      const prod = xboxZero.Products.find((p) =>
        p.DisplaySkuAvailabilities?.some((s) =>
          s.Availabilities?.some((a) => (a.OrderManagementData?.Price?.MSRP ?? 0) > 0),
        ),
      )!;
      const cloned = structuredClone(prod);
      for (const s of cloned.DisplaySkuAvailabilities) {
        for (const a of s.Availabilities ?? []) {
          if (a.OrderManagementData?.Price && a.OrderManagementData.Price.MSRP > 0) {
            a.OrderManagementData.Price.ListPrice = 0;
          }
        }
      }
      expect(
        xboxAdapter.parseBatch(JSON.stringify({ Products: [cloned] }), [cloned.ProductId], US)
          .offers,
      ).toEqual([]);
    }

    const sku = String(muvePrices.data[0].sku);
    const muveZero = {
      ...muvePrices,
      data: [{ ...muvePrices.data[0], has_special_price: true, special_price: "0.00" }],
    };
    expect(
      parseMuvePrices(JSON.stringify(muveZero), DE, {
        key: "muve:de:prices:1",
        url: "https://muve.de",
        known: { [sku]: { id: sku, title: "M", slug: "m" } },
      } as never).offers,
    ).toEqual([]);
  });
});

describe("storage, read, and consumer boundaries (D1 + HTTP + MCP)", () => {
  let apiKey = "";
  let keyId = "";

  beforeAll(async () => {
    await migrate();
    const account = await createAccount({ name: "Zero Guard Consumer", plan: "pro" });
    apiKey = account.key;
    keyId = account.keyId;
  });

  it("blocks malformed zero offers in applyOffers while delivering genuine giveaways to REST, MCP, and alerts", async () => {
    const now = Date.now();
    const baselineAt = now - 60_000;
    const badGameId = "b1000000-0000-4000-8000-000000000001";
    const freeGameId = "b1000000-0000-4000-8000-000000000002";
    const corruptReadGameId = "b1000000-0000-4000-8000-000000000003";

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES (?1, 'zg-paid', 'Paid Game', 'paid game', 'igdb', '{}')",
      ).bind(badGameId),
      env.DB.prepare(
        "INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES (?1, 'zg-free', 'Giveaway Game', 'giveaway game', 'igdb', '{}')",
      ).bind(freeGameId),
      env.DB.prepare(
        "INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES (?1, 'zg-corrupt', 'Corrupt Row Game', 'corrupt row game', 'igdb', '{}')",
      ).bind(corruptReadGameId),
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '770001', ?1)",
      ).bind(badGameId),
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '770002', ?1)",
      ).bind(freeGameId),
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '770003', ?1)",
      ).bind(corruptReadGameId),
      env.DB.prepare(
        `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at, low_currency, low_minor, low_since)
         VALUES ('steam', '770001', 'us', 'priced', 'USD', 2999, 2999, 0, 'base-1', ?1, 'store_api', 'direct', 1, 'base', ?1, 'USD', 2999, ?1)`,
      ).bind(baselineAt),
      env.DB.prepare(
        `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at, low_currency, low_minor, low_since)
         VALUES ('steam', '770002', 'us', 'priced', 'USD', 1999, 1999, 0, 'base-2', ?1, 'store_api', 'direct', 1, 'base', ?1, 'USD', 1999, ?1)`,
      ).bind(baselineAt),
      env.DB.prepare(
        `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
         VALUES ('steam', '770003', 'us', 'priced', 'XXX', 1000, 0, 0, 'base-3', ?1, 'store_api', 'direct', 1, 'base', ?1)`,
      ).bind(baselineAt),
      env.DB.prepare(
        "INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, created_at, verified_at) VALUES ('zg-alert', ?1, 'https://example.test/hook', 'secret', 'chal', '', 'steam', 'us', 'USD', 50, ?2, ?2)",
      ).bind(keyId, baselineAt),
    ]);

    const applied = await applyOffers(env, steamAdapter, {
      region: "us",
      checkKey: "steam:us:zg",
      offers: [
        {
          productId: "770001",
          status: "priced",
          currency: "USD",
          initialMinor: 2999,
          finalMinor: 0,
          discountPercent: 0,
        },
        {
          productId: "770002",
          status: "priced",
          currency: "USD",
          initialMinor: 1999,
          finalMinor: 0,
          discountPercent: 100,
        },
      ],
      unconfirmedIds: [],
      rawResponses: [{ url: "https://store.steampowered.com/api/appdetails", body: "{}" }],
      bodyHash: "zg-hash",
      fetchedAt: now,
    });
    expect(applied.changedProductIds).toEqual(["770002"]);

    const drops = await env.DB.prepare(
      "SELECT product_id, final_minor FROM price_alert_drops WHERE store = 'steam' AND product_id IN ('770001', '770002')",
    ).all<{ product_id: string; final_minor: number }>();
    expect(drops.results).toEqual([{ product_id: "770002", final_minor: 0 }]);

    const badResp = await call(`/v1/games/${badGameId}/prices?region=us`, {
      key: apiKey,
      origin: `https://${crypto.randomUUID()}.test`,
    });
    const badJson = await badResp.json<{
      data: { offers: { status: string; price: { finalMinor: number } | null }[] };
    }>();
    expect(badJson.data.offers[0]).toMatchObject({ status: "priced", price: { finalMinor: 2999 } });

    const freeResp = await call(`/v1/games/${freeGameId}/prices?region=us`, {
      key: apiKey,
      origin: `https://${crypto.randomUUID()}.test`,
    });
    const freeJson = await freeResp.json<{
      data: {
        offers: { status: string; price: { finalMinor: number; discountPercent: number } | null }[];
      };
    }>();
    expect(freeJson.data.offers[0]).toMatchObject({
      status: "priced",
      price: { finalMinor: 0, discountPercent: 100 },
    });

    const corruptResp = await call(`/v1/games/${corruptReadGameId}/prices?region=us`, {
      key: apiKey,
      origin: `https://${crypto.randomUUID()}.test`,
    });
    const corruptJson = await corruptResp.json<{
      data: { offers: { status: string; price: null }[] };
    }>();
    expect(corruptJson.data.offers[0]).toMatchObject({ status: "no_price", price: null });

    const dealsResp = await call("/v1/deals?store=steam&region=us&limit=50", {
      key: apiKey,
      origin: `https://${crypto.randomUUID()}.test`,
    });
    const dealsJson = await dealsResp.json<{
      items: { productId: string; price: { finalMinor: number } }[];
    }>();
    expect(dealsJson.items.some((i) => i.productId === "770001")).toBe(false);
    expect(dealsJson.items.some((i) => i.productId === "770002" && i.price.finalMinor === 0)).toBe(
      true,
    );

    const mcpResp = await call("/mcp", {
      method: "POST",
      key: apiKey,
      origin: "https://game-data-api.test",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_deals", arguments: { store: "steam", region: "us", limit: 50 } },
      }),
    });
    expect(mcpResp.status).toBe(200);
    const mcpJson = await mcpResp.json<{ result: { content: { text: string }[] } }>();
    const mcpDeals = JSON.parse(mcpJson.result.content[0].text) as {
      items: { productId: string }[];
    };
    expect(mcpDeals.items.some((i) => i.productId === "770001")).toBe(false);
    expect(mcpDeals.items.some((i) => i.productId === "770002")).toBe(true);

    const lows = computeLows(
      [
        { observed_at: baselineAt, status: "priced", currency: "USD", final_minor: 1999 },
        { observed_at: now, status: "priced", currency: "USD", final_minor: -1 },
      ],
      "USD",
      now,
    );
    expect(lows?.allTime?.finalMinor).toBe(1999);
  });

  it("keeps a product's last confirmation when storage refuses its next price", async () => {
    const productId = "770004";
    const paidAt = Date.now() - 60_000;
    const read = (finalMinor: number, fetchedAt: number) =>
      applyOffers(env, steamAdapter, {
        region: "us",
        checkKey: "steam:us:zg-confirmed",
        offers: [
          {
            productId,
            status: "priced",
            currency: "USD",
            initialMinor: 2999,
            finalMinor,
            discountPercent: 0,
          },
        ],
        unconfirmedIds: [],
        rawResponses: [],
        bodyHash: `zg-confirmed-${finalMinor}`,
        fetchedAt,
      });
    await read(2999, paidAt);
    await read(0, paidAt + 30_000);

    const check = await env.DB.prepare(
      "SELECT confirmed, last_success_at FROM price_check WHERE check_key = 'steam:us:zg-confirmed'",
    ).first<{ confirmed: string; last_success_at: number }>();
    expect(JSON.parse(check!.confirmed)).toEqual({ [productId]: paidAt });
    expect(check!.last_success_at).toBe(paidAt + 30_000);
  });
});
