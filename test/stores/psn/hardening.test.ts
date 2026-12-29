import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Offer, Region } from "../../../src/prices/types";
import { psnAdapter } from "../../../src/stores/psn/adapter";
import productPlus from "../../fixtures/psn/product-en-us-plus-discount.json";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-02T12:00:00Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

const us: Region = psnAdapter.regions.find((r) => r.code === "us")!;
const ID = productPlus.data.productRetrieve.id;
const LAST = { offset: 0, size: 1000, totalCount: 1, isLast: true };
const GRID_ID = "UP0000-CUSA00000_00-TESTGAME00000001";

type Cta = { type: string; price: Record<string, unknown> };
function product(edit: (ctas: Cta[], prod: Record<string, unknown>) => void = () => {}) {
  const body = structuredClone(productPlus) as unknown as {
    data: { productRetrieve: Record<string, unknown> & { webctas: Cta[] } };
  };
  edit(body.data.productRetrieve.webctas, body.data.productRetrieve);
  return psnAdapter.parseDetail(JSON.stringify(body), us, psnAdapter.detailRequest(ID, us));
}
const buy = (ctas: Cta[]) => ctas.find((c) => c.type === "ADD_TO_CART")!.price;
const plus = (ctas: Cta[]) => ctas.find((c) => c.type === "UPSELL_PS_PLUS_DISCOUNT")!.price;
const priced = (offers: Offer[]) =>
  offers.filter((o): o is Extract<Offer, { status: "priced" }> => o.status === "priced");

function grid(price: Record<string, unknown> | null) {
  const body = JSON.stringify({
    data: {
      categoryGridRetrieve: {
        pageInfo: LAST,
        products: [
          { id: GRID_ID, name: "Test Game", storeDisplayClassification: "FULL_GAME", price },
        ],
      },
    },
  });
  return psnAdapter.parseListing(body, us, psnAdapter.listingPlan(us)[0]);
}

describe("PSN product reads", () => {
  it("reads the fixture with its member price", () => {
    const [o] = priced(product().offers);
    expect(o).toMatchObject({ finalMinor: 2999, member: { program: "PS_PLUS", priceMinor: 2549 } });
  });

  it("rejects missing, malformed and oversized CTA lists instead of clearing the price", () => {
    for (const edit of [
      (_: Cta[], p: Record<string, unknown>) => delete p.webctas,
      (_: Cta[], p: Record<string, unknown>) => (p.webctas = { 0: {} }),
      (_: Cta[], p: Record<string, unknown>) =>
        (p.webctas = Array.from({ length: 21 }, () => ({ type: "ADD_TO_CART", price: null }))),
      (c: Cta[]) => c.push(null as unknown as Cta),
    ]) {
      const res = product(edit);
      expect(res.offers).toEqual([]);
      expect(res.rejected).toEqual([{ productId: ID, reason: "malformed_ctas" }]);
    }
  });

  it("treats a complete list with no purchase option as listed without a price", () => {
    const res = product((_, p) => (p.webctas = []));
    expect(res.offers).toMatchObject([{ productId: ID, status: "no_price" }]);
  });

  it("rejects a numeric amount whose display is in another currency", () => {
    const res = product((c) =>
      Object.assign(buy(c), {
        basePriceValue: 1299,
        basePrice: "€0.13",
        discountedValue: 1299,
        discountedPrice: "€0.13",
      }),
    );
    expect(res.offers).toEqual([]);
  });

  it("rejects a sale price above the base instead of clamping it", () => {
    const res = product((c) =>
      Object.assign(buy(c), { discountedValue: 3999, discountedPrice: "$39.99" }),
    );
    expect(res.offers).toEqual([]);
  });

  it.each([
    { value: 99, display: "$0.99", percent: 1 },
    { value: 100, display: "$1.00", percent: 0 },
    { value: 101, display: "$1.01", percent: null },
  ])(
    "validates $display against a 100-cent base without clamping",
    ({ value, display, percent }) => {
      const res = product((c) =>
        Object.assign(buy(c), {
          basePriceValue: 100,
          basePrice: "$1.00",
          discountedValue: value,
          discountedPrice: display,
          discountText: null,
        }),
      );
      if (percent === null) {
        expect(res.offers).toEqual([]);
        expect(res.rejected).toEqual([{ productId: ID, reason: "invalid_amount" }]);
      } else {
        expect(res.rejected).toEqual([]);
        expect(res.offers).toMatchObject([
          {
            productId: ID,
            status: "priced",
            currency: "USD",
            initialMinor: 100,
            finalMinor: value,
            discountPercent: percent,
          },
        ]);
      }
    },
  );

  it("rejects a free flag that contradicts a shown price", () => {
    const res = product((c) => Object.assign(buy(c), { isFree: true }));
    expect(res.offers).toEqual([]);
    expect(res.rejected).toMatchObject([{ reason: "free_with_price" }]);
  });

  it("keeps the stored member price when the member offer's amount is unreadable", () => {
    const [o] = priced(
      product((c) => {
        const p = plus(c);
        delete p.discountedValue;
        delete p.discountedPrice;
      }).offers,
    );
    expect(o.member).toBeUndefined();
  });

  it.each([
    ["$0.00", 0, "-50%"],
    ["$0.00", undefined, "-50%"],
    ["$０.００", undefined, "-50%"],
    ["Free", 0, "-50%"],
    ["$0.00", 0, null],
    ["$0.00", 0, "-1100%"],
    ["$0.00", 0, "-100% extra"],
  ])(
    "keeps the stored member price when a member zero of %s (%s) states %s",
    (discountedPrice, discountedValue, discountText) => {
      const [o] = priced(
        product((c) => Object.assign(plus(c), { discountedPrice, discountedValue, discountText }))
          .offers,
      );
      expect(o).toMatchObject({ finalMinor: 2999, initialMinor: 2999 });
      expect(o.member).toBeUndefined();
    },
  );

  it.each([
    ["$0.00", 0],
    ["$０.００", undefined],
    ["Free", 0],
  ])("reads a member giveaway of %s (%s) at -100%%", (discountedPrice, discountedValue) => {
    const [o] = priced(
      product((c) =>
        Object.assign(plus(c), { discountedPrice, discountedValue, discountText: "-100%" }),
      ).offers,
    );
    expect(o).toMatchObject({ finalMinor: 2999, member: { program: "PS_PLUS", priceMinor: 0 } });
  });

  it("clears a member price whose end has passed", () => {
    const [o] = priced(product((c) => (plus(c).endTime = "1000000000000")).offers);
    expect(o.member).toBeNull();
  });
});

describe("PSN grid entries", () => {
  it("rejects an entry without a price object rather than skipping it silently", () => {
    expect(grid(null).rejected).toEqual([{ productId: GRID_ID, reason: "no_price_object" }]);
  });

  it("reads the explicit 'Unavailable' state as listed without a price", () => {
    expect(
      grid({ isFree: false, basePrice: "Unavailable", discountedPrice: "Unavailable" }).offers,
    ).toMatchObject([{ status: "no_price" }]);
  });

  it("rejects missing or contradictory price fields instead of clearing the price", () => {
    for (const price of [
      { isFree: false, basePrice: null, discountedPrice: null },
      { isFree: false, basePrice: "", discountedPrice: "" },
      { isFree: false, basePrice: "Unavailable", discountedPrice: "$9.99" },
      { isFree: true, basePrice: "$19.99", discountedPrice: "$19.99" },
      { isFree: false, basePrice: "$9.99", discountedPrice: "$19.99" },
      { isFree: false, basePrice: "$10 20", discountedPrice: "$10 20" },
      { isFree: false, basePrice: "+$19.99", discountedPrice: "+$19.99" },
    ]) {
      const res = grid(price);
      expect(res.offers, JSON.stringify(price)).toEqual([]);
      expect(res.rejected).toHaveLength(1);
    }
  });

  it("still reads free games", () => {
    expect(grid({ isFree: true, basePrice: "Free", discountedPrice: "Free" }).offers).toMatchObject(
      [{ status: "no_price" }],
    );
  });
});

describe("PSN T0 round-3 blockers", () => {
  it("never reads an unverified grid label as 'not for sale', and needs a shown label or zero for free", () => {
    const unknown = grid({
      isFree: false,
      basePrice: "Nicht verfügbar",
      discountedPrice: "Nicht verfügbar",
    });
    expect(unknown.offers).toEqual([]);
    expect(unknown.rejected).toEqual([]);
    for (const price of [
      { isFree: true },
      { isFree: true, basePrice: "", discountedPrice: "" },
      { isFree: true, basePrice: null, discountedPrice: null },
    ]) {
      expect(grid(price).offers, JSON.stringify(price)).toEqual([]);
    }
    expect(
      grid({ isFree: true, basePrice: "$0.00", discountedPrice: "$0.00" }).offers,
    ).toMatchObject([{ status: "no_price" }]);
  });

  it("rejects a purchase CTA without a complete price, and unknown CTA types", () => {
    const noPrice = product(
      (c) => ((c.find((x) => x.type === "ADD_TO_CART") as { price: unknown }).price = null),
    );
    expect(noPrice.offers).toEqual([]);
    expect(noPrice.rejected).toMatchObject([{ reason: "incomplete_purchase_cta" }]);
    const renamed = product((c) => (c.find((x) => x.type === "ADD_TO_CART")!.type = "BUY_NOW_V2"));
    expect(renamed.rejected).toMatchObject([{ reason: "unrecognized_cta" }]);
  });

  it("rejects a product answer that came with GraphQL errors", () => {
    const body = structuredClone(productPlus) as Record<string, unknown>;
    body.errors = [
      { message: "price service unavailable", path: ["productRetrieve", "webctas", 1, "price"] },
    ];
    const res = psnAdapter.parseDetail(JSON.stringify(body), us, psnAdapter.detailRequest(ID, us));
    expect(res.offers).toEqual([]);
    expect(res.rejected).toMatchObject([{ reason: "graphql_errors" }]);
  });

  it("never takes a member CTA without branding as the public price, and keeps the stored member price", () => {
    const [o] = priced(product((c) => (plus(c).serviceBranding = null)).offers);
    expect(o).toMatchObject({ finalMinor: 2999, initialMinor: 2999 });
    expect(o.member).toBeUndefined();
  });

  it("keeps the stored member price when the member CTA has no price object or another currency", () => {
    const missing = priced(
      product(
        (c) =>
          ((c.find((x) => x.type === "UPSELL_PS_PLUS_DISCOUNT") as { price: unknown }).price =
            null),
      ).offers,
    );
    expect(missing[0].member).toBeUndefined();
    const foreign = priced(
      product((c) => Object.assign(plus(c), { currencyCode: "EUR", discountedPrice: "€25,49" }))
        .offers,
    );
    expect(foreign[0].member).toBeUndefined();
  });

  it("rejects a USD value beside a display of another amount, without rescaling", () => {
    const res = product((c) =>
      Object.assign(buy(c), { basePrice: "$0.30", discountedPrice: "$0.30" }),
    );
    expect(res.offers).toEqual([]);
  });

  it("accepts a low-price discount shown a little off its amounts, and derives the percentage", () => {
    const res = product((c) =>
      Object.assign(buy(c), {
        basePriceValue: 25,
        basePrice: "$0.25",
        discountedValue: 12,
        discountedPrice: "$0.12",
        discountText: "-50%",
      }),
    );
    expect(priced(res.offers)[0]).toMatchObject({
      initialMinor: 25,
      finalMinor: 12,
      discountPercent: 52,
    });
  });
});

describe("PSN T0 round-3 paging", () => {
  const page = (products: unknown[], pageInfo: unknown, entry = psnAdapter.listingPlan(us)[0]) =>
    psnAdapter.parseListing(
      JSON.stringify({ data: { categoryGridRetrieve: { products, pageInfo } } }),
      us,
      entry,
    );
  const one = [
    {
      id: GRID_ID,
      name: "Test Game",
      storeDisplayClassification: "FULL_GAME",
      price: { isFree: false, basePrice: "$9.99", discountedPrice: "$9.99" },
    },
  ];

  it("refuses a first page that claims to be the last while the total says more follow", () => {
    expect(() => page(one, { offset: 0, size: 1000, totalCount: 5000, isLast: true })).toThrow(
      "broken_psn_page_info",
    );
  });

  it("refuses an empty page that answers for another offset", () => {
    expect(() => page([], { offset: 9999, size: 1000, totalCount: 5000, isLast: true })).toThrow(
      "broken_psn_page_info",
    );
  });

  it("writes nothing and reports no total for a later page past a listing that shrank", () => {
    const later = psnAdapter.listingPlan(us)[0];
    const entry = { ...later, key: later.key.replace(/:0$/, ":5000") };
    expect(page([], { offset: 5000, size: 1000, totalCount: 4993, isLast: true }, entry)).toEqual({
      offers: [],
      rejected: [],
      confirmedEmpty: true,
    });
  });

  it("reports the total for an empty first page, so the runner treats vanished prices as a block", () => {
    expect(page([], { offset: 0, size: 1000, totalCount: 5000, isLast: false }).total).toBe(5000);
  });
});
