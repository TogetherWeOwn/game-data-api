import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlanEntry, Region } from "../../../src/prices/types";
import { psnAdapter } from "../../../src/stores/psn/adapter";
import blocked from "../../fixtures/psn/blocked-akamai.html?raw";
import notWhitelisted from "../../fixtures/psn/error-not-whitelisted.json";
import gridDe from "../../fixtures/psn/grid-de-de-deals.json";
import gridUs from "../../fixtures/psn/grid-en-us-ps5-page1.json";
import productPlus from "../../fixtures/psn/product-en-us-plus-discount.json";
import productJp from "../../fixtures/psn/product-ja-jp.json";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-02T12:00:00Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

const LAST = { offset: 0, size: 1000, totalCount: 1, isLast: true };
const asRequested = (fixture: unknown) => {
  const copy = structuredClone(fixture) as {
    data: { categoryGridRetrieve: { pageInfo: Record<string, unknown> } };
  };
  copy.data.categoryGridRetrieve.pageInfo = {
    ...copy.data.categoryGridRetrieve.pageInfo,
    size: 1000,
  };
  return JSON.stringify(copy);
};

const region = (code: string): Region => psnAdapter.regions.find((r) => r.code === code)!;

function entryFor(code: string, i: number): PlanEntry {
  return psnAdapter.listingPlan(region(code))[i];
}

describe("psnAdapter (GAME-PRICE-CORE ListingAdapter)", () => {
  it("plans page 1 of each grid with the GraphQL headers", () => {
    const plan = psnAdapter.listingPlan(region("de"));
    expect(plan).toHaveLength(5);
    for (const e of plan) {
      expect(e.url).toMatch(
        /^https:\/\/web\.np\.playstation\.com\/api\/graphql\/v1\/op\?operationName=categoryGridRetrieve/,
      );
      expect(e.init?.headers).toEqual({
        "content-type": "application/json",
        "x-psn-store-locale-override": "de-DE",
      });
    }
    expect(new Set(plan.map((e) => e.key)).size).toBe(5);
  });

  it("maps grid offers to core offers without sale end; member price only as 'none' or unknown", () => {
    expect(() =>
      psnAdapter.parseListing(JSON.stringify(gridDe), region("de"), entryFor("de", 0)),
    ).toThrow("broken_psn_page_info");
    const res = psnAdapter.parseListing(asRequested(gridDe), region("de"), entryFor("de", 0));
    expect(res.offers.length).toBeGreaterThan(0);
    expect(res.total).toBe(4997);
    expect(res.next).toHaveLength(4);
    for (const o of res.offers) {
      if (o.status !== "priced") continue;
      expect(o.currency).toBe("EUR");
      expect(o.saleEndsAt).toBeUndefined();
      expect(o.member === null || o.member === undefined).toBe(true);
      expect(o.finalMinor).toBeLessThanOrEqual(o.initialMinor);
    }
  });

  it("rejects offers in the wrong currency for the region", () => {
    const res = psnAdapter.parseListing(asRequested(gridUs), region("gb"), entryFor("us", 1));
    expect(res.offers).toHaveLength(0);
    expect(res.rejected).toContainEqual({
      productId: gridUs.data.categoryGridRetrieve.products[0].id,
      reason: "currency_mismatch",
    });
    expect(
      res.rejected.every(
        (r) => r.reason === "currency_mismatch" || r.reason === "unparsed_grid_price",
      ),
    ).toBe(true);

    const mixed = structuredClone(gridUs);
    const grid = mixed.data.categoryGridRetrieve;
    const [dollar, pound] = grid.products;
    pound.price.basePrice = "£39.99";
    pound.price.discountedPrice = "£39.99";
    grid.products = [dollar, pound];
    grid.pageInfo = { ...grid.pageInfo, isLast: true, totalCount: 2 };

    const gb = psnAdapter.parseListing(JSON.stringify(mixed), region("gb"), entryFor("gb", 1));
    expect(gb.offers).toMatchObject([{ productId: pound.id, currency: "GBP", finalMinor: 3999 }]);
    expect(gb.rejected).toEqual([{ productId: dollar.id, reason: "unparsed_grid_price" }]);
  });

  it("maps product reads with explicit sale end and member price", () => {
    const entry = psnAdapter.detailRequest("UP2282-PPSA25907_00-0800523305631713", region("us"));
    const res = psnAdapter.parseDetail(JSON.stringify(productPlus), region("us"), entry);
    expect(res.offers).toHaveLength(1);
    const o = res.offers[0];
    if (o.status !== "priced") throw new Error("expected priced");
    expect(o.saleEndsAt === null || typeof o.saleEndsAt === "number").toBe(true);
    expect(o.member === null || o.member?.program === "PS_PLUS").toBe(true);
  });

  it("reads JPY product prices in whole yen", () => {
    const id = (productJp as { data: { productRetrieve: { id: string } } }).data.productRetrieve.id;
    const entry = psnAdapter.detailRequest(id, region("jp"));
    const o = psnAdapter.parseDetail(JSON.stringify(productJp), region("jp"), entry).offers[0];
    if (o?.status !== "priced") throw new Error("expected priced");
    expect(o).toMatchObject({ currency: "JPY", finalMinor: 9900 });
    expect(o.member).toMatchObject({ program: "PS_PLUS", priceMinor: 8910 });
  });

  it("classifies blocks and retired hashes", () => {
    expect(psnAdapter.classify!({ status: 403, location: null, body: blocked })).toBe("blocked");
    expect(
      psnAdapter.classify!({ status: 400, location: null, body: JSON.stringify(notWhitelisted) }),
    ).toBe("broken");
    expect(
      psnAdapter.classify!({ status: 200, location: null, body: JSON.stringify(gridDe) }),
    ).toBe("ok");
  });
});

describe("psnAdapter product ids and URLs", () => {
  it("accepts every product id in the fixtures and rejects others", () => {
    const ids = [
      "UP0002-CUSA08829_00-CODMWTHEGAME0001",
      "JP0367-PPSA31245_00-00EDF62DXEDITION",
      "EP9001-PPSA01316_00-GT7STD0000000PS5",
    ];
    for (const id of ids) expect(psnAdapter.productIdPattern.test(id)).toBe(true);
    for (const id of [
      "730",
      "UP0002-CUSA08829_00",
      "UP0006-PPSA34015_00-27ULTIMATEBUNDLE-E003",
      "../x",
    ]) {
      expect(psnAdapter.productIdPattern.test(id)).toBe(false);
    }
  });

  it("links the store's own product page in the region's locale", () => {
    expect(psnAdapter.productUrl("UP0002-CUSA08829_00-CODMWTHEGAME0001", "jp")).toBe(
      "https://store.playstation.com/ja-jp/product/UP0002-CUSA08829_00-CODMWTHEGAME0001",
    );
  });
});

describe("psnAdapter hardening (T0 security review on a5c2228)", () => {
  const us = () => region("us");
  const deals = entryFor("us", 0);
  const page = (products: unknown[], pageInfo: unknown) =>
    JSON.stringify({ data: { categoryGridRetrieve: { products, pageInfo } } });
  const product = (id: string, price: Record<string, unknown>, upsell: unknown = ["NONE"]) => ({
    id,
    name: "Test Game",
    storeDisplayClassification: "FULL_GAME",
    price: { isFree: false, serviceBranding: ["NONE"], upsellServiceBranding: upsell, ...price },
  });
  const ID = "UP0000-CUSA00000_00-TESTGAME00000001";

  it("pages from validated pageInfo only", () => {
    const ok = psnAdapter.parseListing(
      page([], { offset: 0, size: 1000, totalCount: 2500, isLast: false }),
      us(),
      deals,
    );
    expect(ok.next).toHaveLength(2);
    const one = [product(ID, { basePrice: "$9.99", discountedPrice: "$9.99" })];
    for (const bad of [
      null,
      { offset: 0, size: 0, totalCount: 5000, isLast: false },
      { offset: 0, size: 1, totalCount: 5000, isLast: false },
      { offset: 0, size: 1000.5, totalCount: 5000, isLast: false },
      { offset: 0, size: 1000, totalCount: "5000", isLast: false },
      { offset: 1000, size: 1000, totalCount: 5000, isLast: false },
    ]) {
      expect(() => psnAdapter.parseListing(page(one, bad), us(), deals)).toThrow(
        "broken_psn_page_info",
      );
    }
  });

  it("reads at most one page worth of products", () => {
    const many = Array.from({ length: 1500 }, (_, i) =>
      product(`UP0000-CUSA00000_00-T${String(i).padStart(15, "0")}`, {
        basePrice: "$9.99",
        discountedPrice: "$9.99",
      }),
    );
    expect(psnAdapter.parseListing(page(many, LAST), us(), deals).offers).toHaveLength(1000);
  });

  it("rejects bad ids, negative, foreign and fractional amounts", () => {
    const res = psnAdapter.parseListing(
      page(
        [
          product("../../etc", { basePrice: "$9.99", discountedPrice: "$9.99" }),
          product(ID, { basePrice: "-€5,00", discountedPrice: "-€5,00" }),
          product("UP0000-CUSA00000_00-TESTGAME00000002", {
            basePrice: "€59,99",
            discountedPrice: "€59,99",
          }),
          product("UP0000-CUSA00000_00-TESTGAME00000003", {
            basePrice: "$9.99",
            discountedPrice: "$9.99",
          }),
        ],
        LAST,
      ),
      us(),
      deals,
    );
    expect(res.offers.map((o) => o.productId)).toEqual(["UP0000-CUSA00000_00-TESTGAME00000003"]);
    expect(res.rejected.map((r) => r.reason).sort()).toEqual([
      "bad_product_id",
      "unparsed_grid_price",
      "unparsed_grid_price",
    ]);
  });

  it("rejects a product read that answers for a different product", () => {
    const asked = psnAdapter.detailRequest(ID, us());
    const res = psnAdapter.parseDetail(JSON.stringify(productPlus), us(), asked);
    expect(res.offers).toEqual([]);
    expect(res.rejected).toEqual([{ productId: ID, reason: "product_id_mismatch" }]);
  });

  it("rejects fractional or negative numeric prices on product reads", () => {
    const id = (productPlus as { data: { productRetrieve: { id: string } } }).data.productRetrieve
      .id;
    const entry = psnAdapter.detailRequest(id, us());
    for (const bad of [14.99, -100, 1e20]) {
      const body = structuredClone(productPlus) as {
        data: { productRetrieve: { webctas: { price: Record<string, unknown> }[] } };
      };
      for (const c of body.data.productRetrieve.webctas) {
        c.price.basePriceValue = bad;
        c.price.discountedValue = bad;
      }
      const res = psnAdapter.parseDetail(JSON.stringify(body), us(), entry);
      expect(res.offers).toEqual([]);
    }
  });

  it("asks for a product read of every grid upsell but plain NONE on full sweeps only, and clears absent member prices", () => {
    const body = page(
      [
        product(ID, { basePrice: "$9.99", discountedPrice: "$9.99", upsellText: "Save 10%" }, [
          "PS_PLUS",
        ]),
        product("UP0000-CUSA00000_00-TESTGAME00000002", {
          basePrice: "$9.99",
          discountedPrice: "$9.99",
        }),
        product(
          "UP0000-CUSA00000_00-TESTGAME00000003",
          { basePrice: "$9.99", discountedPrice: "$9.99", upsellText: "Extra" },
          ["PS_PLUS"],
        ),
      ],
      LAST,
    );
    const full = psnAdapter.parseListing(body, us(), deals);
    // A catalog tier ("Extra") can replace an earlier member discount, so it is re-read too.
    expect(full.detailIds).toEqual([ID, "UP0000-CUSA00000_00-TESTGAME00000003"]);
    const members = Object.fromEntries(
      full.offers.map((o) => [o.productId, o.status === "priced" ? o.member : "x"]),
    );
    expect(members).toEqual({
      [ID]: undefined,
      "UP0000-CUSA00000_00-TESTGAME00000002": null,
      "UP0000-CUSA00000_00-TESTGAME00000003": undefined,
    });
    expect(psnAdapter.parseHotListing!(body, us(), deals).detailIds).toBeUndefined();
  });

  it("keeps the edition regex bounded on long titles", () => {
    const long = product(ID, { basePrice: "$9.99", discountedPrice: "$9.99" });
    long.name = "a ".repeat(140);
    const started = Date.now();
    psnAdapter.parseListing(page([long], LAST), us(), deals);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe("member-price detail reads", () => {
  it("are asked for from the deals grid only", () => {
    const body = JSON.stringify({
      data: {
        categoryGridRetrieve: {
          products: [
            {
              id: "UP0000-CUSA00000_00-TESTGAME00000001",
              name: "Test Game",
              storeDisplayClassification: "FULL_GAME",
              price: {
                basePrice: "$9.99",
                discountedPrice: "$9.99",
                serviceBranding: ["NONE"],
                upsellServiceBranding: ["PS_PLUS"],
                upsellText: "Save 10%",
              },
            },
          ],
          pageInfo: LAST,
        },
      },
    });
    const plan = psnAdapter.listingPlan(region("us"));
    expect(psnAdapter.parseListing(body, region("us"), plan[0]).detailIds).toEqual([
      "UP0000-CUSA00000_00-TESTGAME00000001",
    ]);
    expect(psnAdapter.parseListing(body, region("us"), plan[1]).detailIds).toBeUndefined();
  });
});

describe("T0 general review on a5c2228: reproductions", () => {
  const us = () => region("us");
  type Body = {
    data: {
      productRetrieve: { id: string; webctas: { type: string; price: Record<string, unknown> }[] };
    };
  };

  it("uses the display amount when the numeric discounted value is missing", async () => {
    const sale = structuredClone(
      (await import("../../fixtures/psn/product-en-us-sale.json")).default,
    ) as Body;
    for (const c of sale.data.productRetrieve.webctas) delete c.price.discountedValue;
    const e = psnAdapter.detailRequest(sale.data.productRetrieve.id, us());
    expect(psnAdapter.parseDetail(JSON.stringify(sale), us(), e).offers[0]).toMatchObject({
      initialMinor: 5999,
      finalMinor: 1499,
      discountPercent: 75,
    });
  });

  it("never records a $0 member price when the member amount is missing", () => {
    const plus = structuredClone(productPlus) as Body;
    for (const c of plus.data.productRetrieve.webctas) delete c.price.discountedValue;
    const e = psnAdapter.detailRequest(plus.data.productRetrieve.id, us());
    const o = psnAdapter.parseDetail(JSON.stringify(plus), us(), e).offers[0];
    if (o?.status !== "priced") throw new Error("expected priced");
    expect(o.member).toMatchObject({ program: "PS_PLUS", priceMinor: 2549 });
  });

  it("rejects a claimed discount whose amount cannot be established", () => {
    const sale = structuredClone(productPlus) as Body;
    const buy = sale.data.productRetrieve.webctas.find((c) => c.type === "ADD_TO_CART")!;
    delete buy.price.discountedValue;
    delete buy.price.discountedPrice;
    buy.price.discountText = "-50%";
    const e = psnAdapter.detailRequest(sale.data.productRetrieve.id, us());
    expect(psnAdapter.parseDetail(JSON.stringify(sale), us(), e).offers).toEqual([]);
  });

  it("reports a valid product with no purchase option as no_price, not a parse failure", () => {
    const plus = structuredClone(productPlus) as Body;
    plus.data.productRetrieve.webctas = plus.data.productRetrieve.webctas.filter(
      (c) => c.type !== "ADD_TO_CART",
    );
    const e = psnAdapter.detailRequest(plus.data.productRetrieve.id, us());
    const res = psnAdapter.parseDetail(JSON.stringify(plus), us(), e);
    expect(res.offers).toMatchObject([{ status: "no_price" }]);
    expect(res.rejected).toEqual([]);
  });

  it("rejects price ranges and signed amounts in display strings", () => {
    const body = (base: string, now: string) =>
      JSON.stringify({
        data: {
          categoryGridRetrieve: {
            products: [
              {
                id: "UP0000-CUSA00000_00-TESTGAME00000001",
                name: "T",
                storeDisplayClassification: "FULL_GAME",
                price: { basePrice: base, discountedPrice: now, upsellServiceBranding: ["NONE"] },
              },
            ],
            pageInfo: LAST,
          },
        },
      });
    for (const [base, now] of [
      ["$10.00–$20.00", "$10.00–$20.00"],
      ["-$19.99", "-$19.99"],
      ["$19.99", "$9.99 - $5.00"],
    ]) {
      expect(
        psnAdapter
          .parseListing(body(base, now), us(), entryFor("us", 0))
          .offers.filter((o) => o.status === "priced"),
      ).toEqual([]);
    }
  });
});
