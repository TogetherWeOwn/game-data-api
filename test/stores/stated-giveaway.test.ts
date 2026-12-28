import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { refreshListingEntry } from "../../src/prices/listing";
import { isValidPricedOffer } from "../../src/prices/money";
import type { ListingAdapter, ParseResult, PlanEntry } from "../../src/prices/types";
import { parseListingPage } from "../../src/stores/dreamgame/parse";
import { DREAMGAME_REGIONS } from "../../src/stores/dreamgame/plan";
import { parseSolrPage } from "../../src/stores/eshop/parse";
import { ESHOP_REGIONS } from "../../src/stores/eshop/plan";
import { parseGamebilletProduct } from "../../src/stores/gamebillet/parse";
import { parseIndieGalaPage } from "../../src/stores/indiegala/parse";
import { INDIEGALA_REGIONS, indieGalaFeedEntry } from "../../src/stores/indiegala/plan";
import {
  parseMacGameStoreListing,
  parseMacGameStoreProduct,
} from "../../src/stores/macgamestore/parse";
import { macGameStoreAdapter } from "../../src/stores/macgamestore/adapter";
import { macGameStoreDetailEntry, macGameStorePageEntry } from "../../src/stores/macgamestore/plan";
import { muveOffer, parseMuve } from "../../src/stores/muve/parse";
import { MUVE_REGIONS, muveListingEntry } from "../../src/stores/muve/plan";
import { parsePlanetPlayPage } from "../../src/stores/planetplay/parse";
import { parseTwoGameShard } from "../../src/stores/twogame/parse";
import { twoGameShardEntry } from "../../src/stores/twogame/plan";
import { parseWingamestoreProduct } from "../../src/stores/wingamestore/parse";
import { wingamestoreAdapter } from "../../src/stores/wingamestore/adapter";
import { wingamestoreDetailEntry, wingamestorePageEntry } from "../../src/stores/wingamestore/plan";
import gamebilletPage from "../fixtures/gamebillet/product_hackgu.html?raw";
import indieGalaFeed from "../fixtures/indiegala/page1.xml?raw";
import macListing from "../fixtures/macgamestore/action_p1.html?raw";
import macProduct from "../fixtures/macgamestore/product_4137.html?raw";
import winListing from "../fixtures/wingamestore/all_p1.html?raw";
import winProduct from "../fixtures/wingamestore/product_6398.html?raw";
import { literalsReadAs } from "../raw-giveaways";

/*
 * Each store's own page with its sale price set to zero. A zero is a giveaway only when the store
 * says elsewhere on the page that the whole price is off.
 */

const us = { code: "us", currency: "USD" };
const gb = ESHOP_REGIONS.find(({ code }) => code === "gb")!;
const indieGalaUs = INDIEGALA_REGIONS.find(({ code }) => code === "us")!;
const NOW = Date.parse("2026-12-03T12:00:00Z");

/** Edits a captured page, and fails when the text to edit is not there. */
function edit(page: string, edits: [string, string][]): string {
  return edits.reduce((text, [from, to]) => {
    expect(text).toContain(from);
    return text.replaceAll(from, to);
  }, page);
}

interface Shown {
  /** What the store says is off. Undefined leaves the statement out. */
  off?: string;
  sale?: string;
  dollar?: string;
}

const label = (name: string, off?: string) =>
  off === undefined ? "" : `<span class="${name}">-${off}<i>%</i></span>`;

/** A captured listing page with only its first product, as product `id`. */
function listingPage(html: string, id: string, { off, sale = "0.00", dollar = "$" }: Shown) {
  const start = html.indexOf('<li id="searchpage1-prod-1"');
  const item = html
    .slice(start, html.indexOf("</li>", start) + 5)
    .replace(/\/product\/\d+\//, `/product/${id}/`)
    .replace(/<span class="percentoff">-\d+<i>%<\/i><\/span>/, "")
    .replace(
      /<span class="price"><em><i>\$<\/i>[\d.]+<\/em>/,
      `${label("percentoff", off)}<span class="price"><em><i>${dollar}</i>${sale}</em>`,
    );
  expect(item).toContain(`<i>${dollar}</i>${sale}</em>`);
  const last = html.indexOf("</li>", html.lastIndexOf('<li id="searchpage1-prod-')) + 5;
  return (html.slice(0, start) + item + html.slice(last)).replace(
    />[\d,]+ MATCHING/,
    ">1 MATCHING",
  );
}

const readMacListing = (shown: Shown): ParseResult =>
  parseMacGameStoreListing(
    listingPage(macListing, "4137", shown),
    us,
    macGameStorePageEntry(us, 1, 1),
  );

const winPage = ({ off, sale = "0.00", dollar = "$" }: Shown): string =>
  edit(winProduct, [
    ['<span class="save">-86<i>%</i></span>', label("save", off)],
    ["<em><i>$</i>1.09</em>", `<em><i>${dollar}</i>${sale}</em>`],
    ['"price":"1.09"', `"price":"${sale}"`],
  ]);

const macPage = ({ off, sale = "0.00", dollar = "$" }: Shown): string =>
  edit(macProduct, [
    ['<span class="save">-90<i>%</i></span>', label("save", off)],
    ["<em><i>$</i>0.99</em>", `<em><i>${dollar}</i>${sale}</em>`],
    ['"price":"0.99"', `"price":"${sale}"`],
  ]);

const STORES: Record<string, (shown: Shown) => ParseResult> = {
  dreamgame: ({ off, sale = "0.00", dollar = "$" }) => {
    const model = {
      PagingFilteringContext: { PageNumber: 1, PageSize: 24, TotalItems: 1, TotalPages: 1 },
      Products: [
        {
          Id: "2".repeat(24),
          ProductPrice: {
            Price: `${dollar}${sale}`,
            PriceValue: Number(sale),
            OldPrice: "$19.99",
            OldPriceValue: 19.99,
            Discount: off,
          },
        },
      ],
    };
    return parseListingPage(
      `<script>this.Model = ${JSON.stringify(model)};</script>`,
      DREAMGAME_REGIONS[0],
      "hot",
      1,
    );
  },
  gamebillet: ({ off, sale = "0.00", dollar = "$" }) =>
    parseGamebilletProduct(
      edit(gamebilletPage, [
        ["<ins>-92%</ins>", off === undefined ? "" : `<ins>-${off}%</ins>`],
        ["<span>$4.21</span>", `<span>${dollar}${sale}</span>`],
      ]),
      us,
      { key: "gamebillet:us:product:hackgu", url: "https://www.gamebillet.com/hackgu" },
    ),
  "gamebillet summary": ({ off, sale = "0.00", dollar = "$" }) =>
    parseGamebilletProduct(
      gamebilletPage
        .replace("<ins>-92%</ins>", "")
        .replace(
          "<span>$4.21</span>",
          `<div class="product-price-summary"><span class="current-price">${dollar}${sale}</span>` +
            (off === undefined
              ? ""
              : `<del class="previous-price">$49.99</del><span class="discount-badge">-${off}%</span>`) +
            `</div><div class="product-activation__status"><span class="product-activation__indicator"></span><span>Activates in United States</span></div>`,
        ),
      us,
      { key: "gamebillet:us:product:hackgu", url: "https://www.gamebillet.com/hackgu" },
    ),
  wingamestore: (shown) =>
    parseWingamestoreProduct(winPage(shown), us, wingamestoreDetailEntry("6398", us)),
  macgamestore: (shown) =>
    parseMacGameStoreProduct(macPage(shown), us, macGameStoreDetailEntry("4137", us)),
  indiegala: ({ off, sale = "0.00", dollar = "$" }) => {
    const start = indieGalaFeed.indexOf("<item>", indieGalaFeed.indexOf("1001640") - 1500);
    const end = indieGalaFeed.indexOf("</item>", start) + 7;
    const item = indieGalaFeed
      .slice(start, end)
      .replace(
        /<discountPercentUSD>[^<]*<\/discountPercentUSD>/,
        off === undefined ? "" : `<discountPercentUSD>${off}</discountPercentUSD>`,
      )
      .replace(
        /<discountPriceUSD>[^<]*<\/discountPriceUSD>/,
        dollar === "$" ? `<discountPriceUSD>${sale}</discountPriceUSD>` : "",
      );
    return parseIndieGalaPage(
      indieGalaFeed.slice(0, start) + item + indieGalaFeed.slice(end),
      indieGalaUs,
      indieGalaFeedEntry(indieGalaUs, 1),
      NOW,
    );
  },
  muve: ({ off, sale = "0.00", dollar = "$" }) => {
    const offer = muveOffer(
      {
        price: "19.99",
        has_special_price: true,
        special_price: `${dollar === "$" ? "" : dollar}${sale}`,
        promo_badge: off === undefined ? null : `${off}%`,
      },
      { id: "78501" },
      us,
    );
    return typeof offer === "string"
      ? { offers: [], rejected: [{ productId: "78501", reason: offer }] }
      : { offers: [offer], rejected: [] };
  },
};

const isFree = ({ offers }: ParseResult) =>
  offers.some((offer) => offer.status === "priced" && offer.finalMinor === 0);

describe.each(Object.keys(STORES))("a zero price at %s", (store) => {
  const read = STORES[store];

  it("is a giveaway when the store says 100% off", () => {
    const { offers } = read({ off: "100" });
    expect(
      offers.find((offer) => offer.status === "priced" && offer.finalMinor === 0),
    ).toMatchObject({ discountPercent: 100, initialMinor: expect.any(Number) });
    expect(offers.every((offer) => offer.status !== "priced" || isValidPricedOffer(offer))).toBe(
      true,
    );
  });

  it.each([undefined, "0", "10", "99", "1000", "1100", "0.100", "99.99", "-100", "100 0", "1OO"])(
    "is not a giveaway when the store says %s off",
    (off) => {
      expect(isFree(read({ off }))).toBe(false);
    },
  );

  it("is not a giveaway in another currency or without an amount", () => {
    expect(isFree(read({ off: "100", dollar: "€" }))).toBe(false);
    expect(isFree(read({ off: "100", sale: "" }))).toBe(false);
  });
});

const TWO_STEP: {
  adapter: ListingAdapter;
  id: string;
  list: PlanEntry;
  html: string;
  page: (shown: Shown) => string;
}[] = [
  {
    adapter: wingamestoreAdapter,
    id: "6398",
    list: wingamestorePageEntry(us, "full", 1),
    html: winListing,
    page: winPage,
  },
  {
    adapter: macGameStoreAdapter,
    id: "4137",
    list: macGameStorePageEntry(us, 1, 1),
    html: macListing,
    page: macPage,
  },
];

describe.each(TWO_STEP)("a giveaway at $adapter.store", ({ adapter, id, list, html, page }) => {
  const { store } = adapter;
  beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

  /** Reads the listing, then the product page if the listing asked for it. */
  async function sweep(at: number, shown: Shown) {
    const serve = (body: string) => async () => new Response(body, { status: 200 });
    const { details } = await refreshListingEntry(
      env,
      adapter,
      {
        kind: "price.listing",
        store,
        region: "us",
        entry: list,
        sweep: "full",
        sweepAt: at,
        first: true,
      },
      serve(listingPage(html, id, shown)),
      () => at,
    );
    for (const entry of details)
      await refreshListingEntry(
        env,
        adapter,
        { kind: "price.detail", store, region: "us", entry, sweepAt: at, requestedAt: at + 1 },
        serve(page(shown)),
        () => at + 60_000,
      );
    const row = await env.DB.prepare(
      "SELECT final_minor FROM price_current WHERE store = ?1 AND region = 'us' AND product_id = ?2",
    )
      .bind(store, id)
      .first<number>("final_minor");
    const state = await env.DB.prepare("SELECT state FROM store_health WHERE store = ?1")
      .bind(store)
      .first<string>("state");
    return { reads: details.length, price: row, paused: state === "blocked" };
  }

  it("is stored from the product page, and ends with the next paid price", async () => {
    const day = 86_400_000;
    expect(await sweep(NOW, { off: "50", sale: "4.99" })).toEqual({
      reads: 1,
      price: 499,
      paused: false,
    });
    expect(await sweep(NOW + day, { off: "100" })).toEqual({ reads: 1, price: 0, paused: false });
    expect(await sweep(NOW + 2 * day, { off: "50", sale: "4.99" })).toEqual({
      reads: 1,
      price: 499,
      paused: false,
    });
  });
});

it("keeps a MacGameStore listing change to zero only with its 100% label", () => {
  expect(isFree(readMacListing({ off: "100" }))).toBe(true);
  for (const shown of [{}, { off: "10" }, { off: "1000" }, { off: "100", dollar: "€" }])
    expect(isFree(readMacListing(shown)), JSON.stringify(shown)).toBe(false);
});

it("does not read two discount labels as 100% off", () => {
  const twice = '<span class="save">-100<i>%</i></span><span class="save">-10<i>%</i></span>';
  const win = edit(winProduct, [
    ['<span class="save">-86<i>%</i></span>', twice],
    ["<em><i>$</i>1.09</em>", "<em><i>$</i>0.00</em>"],
    ['"price":"1.09"', '"price":"0.00"'],
  ]);
  const mac = edit(macProduct, [
    ['<span class="save">-90<i>%</i></span>', twice],
    ["<em><i>$</i>0.99</em>", "<em><i>$</i>0.00</em>"],
    ['"price":"0.99"', '"price":"0.00"'],
  ]);
  expect(isFree(parseWingamestoreProduct(win, us, wingamestoreDetailEntry("6398", us)))).toBe(
    false,
  );
  expect(isFree(parseMacGameStoreProduct(mac, us, macGameStoreDetailEntry("4137", us)))).toBe(
    false,
  );
});

const readEshop = (percentage: string, sale = "0.0") =>
  parseSolrPage(
    `{"response":{"numFound":1,"start":0,"docs":[{"nsuid_txt":["70010000000126"],"title":"Game","type":"GAME","price_regular_f":19.99,"price_discounted_f":${sale},"price_has_discount_b":true,"price_discount_percentage_f":${percentage}}]}}`,
    gb,
  );

const readPlanetPlay = (off: string, currency = "USD") =>
  parsePlanetPlayPage(
    `{"assets":[{"id":"6a03f3555be65ffd36ed445b","title":"Game","assetType":"game","price":19.99,"discountedPrice":0,"discount":{"value":${off}},"currency":"${currency}"}],"filters":{}}`,
    us,
  );

const HUNDRED = literalsReadAs(100);

describe("a zero price confirmed by a JSON number", () => {
  it.each(HUNDRED.exact)("is a giveaway at the eShop at %s%%", (percentage) => {
    expect(isFree(readEshop(percentage))).toBe(true);
  });

  it.each([...HUNDRED.rounded, "99", "101", "null", '"100"', "true"])(
    "is not a giveaway at the eShop at %s%%",
    (percentage) => {
      expect(isFree(readEshop(percentage))).toBe(false);
    },
  );

  it("does not make a missing eShop sale price free", () => {
    expect(isFree(readEshop("100", "null"))).toBe(false);
  });

  it.each(["19.99", "19.990", "1999e-2"])("is a giveaway at PlanetPlay at %s off", (off) => {
    expect(isFree(readPlanetPlay(off))).toBe(true);
    expect(isFree(readPlanetPlay(off, "EUR"))).toBe(false);
  });

  it.each([
    "0",
    "19.98",
    "20",
    "100",
    "-19.99",
    "19.98999999999999999999",
    "19.99000000000000000001",
    "null",
    '"19.99"',
  ])("is not a giveaway at PlanetPlay at %s off", (off) => {
    expect(isFree(readPlanetPlay(off))).toBe(false);
  });
});

describe("a regular price of zero", () => {
  const readMuve = (listed: string, record: string) => {
    const de = MUVE_REGIONS.find(({ code }) => code === "de")!;
    const meta = '"meta":{"regional":{"country":"DE","currency":"EUR"}}';
    const list = parseMuve(
      `{${meta},"pagination":{"pages":1,"count":1},"data":[{"sku":"102","name":"Game","on_stock":true,"final_price":${listed}}]}`,
      de,
      muveListingEntry(de),
      "page",
      1,
    );
    const [prices] = list.next!;
    return parseMuve(`{${meta},"data":[{"sku":"102",${record}}]}`, de, prices, "prices", 1);
  };
  const readTwoGame = (segment: string) => {
    const now = NOW / 1000;
    const release = "a".repeat(64);
    const window = `"from":${now - 60},"until":${now + 3600}`;
    return parseTwoGameShard(
      `{"release":"${release}","prices":{"status":"ok","scope":{"store":"US","currency":"USD"},"release":{"manifestSha256":"${release}","generatedAt":${now - 60},"horizonUntil":${now + 3600}},"parents":{"ztorm-10045":{"parentId":"ztorm-10045","status":"priced","choices":[{"childId":"ztorm:10045","segments":[{${window},${segment}}]}]}}}}`,
      us,
      twoGameShardEntry(us, release, 0),
      NOW,
    );
  };
  const readPlanet = (prices: string, currency = "USD") =>
    parsePlanetPlayPage(
      `{"assets":[{"id":"6a03f3555be65ffd36ed445b","title":"Game","assetType":"game",${prices},"currency":"${currency}"}],"filters":{}}`,
      us,
    );

  it("stays free when two of the store's statements agree", () => {
    const free = { status: "priced", initialMinor: 0, finalMinor: 0, discountPercent: 0 };
    expect(readMuve('"0.00"', '"price":"0.00","has_special_price":false').offers).toMatchObject([
      free,
    ]);
    expect(readPlanet('"price":0,"discountedPrice":0').offers).toMatchObject([free]);
  });

  it.each([
    ["Muve lists a price", () => readMuve('"9.99"', '"price":"0.00","has_special_price":false')],
    ["Muve lists no amount", () => readMuve('"free"', '"price":"0.00","has_special_price":false')],
    [
      "Muve has a sale",
      () => readMuve('"0.00"', '"price":"0.00","has_special_price":true,"special_price":"0.00"'),
    ],
    ["Muve sends no price", () => readMuve('"0.00"', '"price":null,"has_special_price":false')],
    ["2Game leaves the regular price out", () => readTwoGame('"price":"0.00"')],
    ["2Game has no sale", () => readTwoGame('"price":"0.00","compareAt":null')],
    ["2Game repeats the zero", () => readTwoGame('"price":"0.00","compareAt":"0.00"')],
    ["2Game has a sale to zero", () => readTwoGame('"price":"0.00","compareAt":"19.99"')],
    ["2Game sends no price", () => readTwoGame('"price":null,"compareAt":null')],
    ["PlanetPlay sends one price", () => readPlanet('"price":0,"discountedPrice":null')],
    ["PlanetPlay sends the other price", () => readPlanet('"price":null,"discountedPrice":0')],
    [
      "PlanetPlay states a discount",
      () => readPlanet('"price":0,"discountedPrice":0,"discount":{"value":5}'),
    ],
    ["PlanetPlay rounds to zero", () => readPlanet('"price":1e-400,"discountedPrice":0')],
    ["PlanetPlay uses another currency", () => readPlanet('"price":0,"discountedPrice":0', "EUR")],
  ])("is not free when %s", (_case, read) => {
    expect(isFree(read())).toBe(false);
  });
});
