import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { refreshListingEntry } from "../../../src/prices/listing";
import { psnAdapter } from "../../../src/stores/psn/adapter";

const t0 = Date.parse("2026-12-02T12:00:00Z");
const us = psnAdapter.regions.find((region) => region.code === "us")!;
const deals = psnAdapter.listingPlan(us)[0];
const productId = (n: number) => `UP0000-PPSA00001_00-FREESALE0000000${n}`;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: t0 });
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterAll(() => {
  vi.useRealTimers();
});

interface Sale {
  id?: string;
  shown?: string;
  discountText: unknown;
}

const price = ({ shown = "$0.00", discountText }: Sale) => ({
  basePrice: "$19.99",
  discountedPrice: shown,
  discountText,
  isFree: false,
  serviceBranding: ["NONE"],
});

const listingBody = (sales: Sale[]) =>
  JSON.stringify({
    data: {
      categoryGridRetrieve: {
        pageInfo: { offset: 0, size: 1000, totalCount: sales.length, isLast: true },
        products: sales.map((sale) => ({
          id: sale.id ?? productId(1),
          name: "Test Game",
          storeDisplayClassification: "FULL_GAME",
          price: { ...price(sale), upsellServiceBranding: ["NONE"] },
        })),
      },
    },
  });

const productBody = (sale: Sale, amounts: Record<string, unknown>) =>
  JSON.stringify({
    data: {
      productRetrieve: {
        id: sale.id ?? productId(1),
        name: "Test Game",
        webctas: [
          { type: "ADD_TO_CART", price: { ...price(sale), currencyCode: "USD", ...amounts } },
        ],
      },
    },
  });

const cents = (shown = "$0.00") => Math.round(Number(shown.slice(1)) * 100);
const detail = (body: string) =>
  psnAdapter.parseDetail(body, us, psnAdapter.detailRequest(productId(1), us));

/** The store sends a sale in three forms. Only the second has the sale price as a number. */
const READS = {
  "the listing": (sale: Sale) => psnAdapter.parseListing(listingBody([sale]), us, deals),
  "a product with a numeric sale price": (sale: Sale) =>
    detail(productBody(sale, { basePriceValue: 1999, discountedValue: cents(sale.shown) })),
  "a product with only a shown sale price": (sale: Sale) => detail(productBody(sale, {})),
};

const NOT_A_FULL_DISCOUNT = [
  ["fractional", "-0.100%"],
  ["fractional", "-1.100%"],
  ["fractional", "-0,100 %"],
  ["fractional", "-100.0%"],
  ["fractional", "-99.100%"],
  ["out-of-range", "-1100%"],
  ["out-of-range", "-1,100%"],
  ["out-of-range", "-1 100 %"],
  ["out-of-range", "-101%"],
  ["incomplete", "-100"],
  ["incomplete", "%"],
  ["incomplete", ""],
  ["incomplete", null],
  ["embedded", "-100% extra"],
  ["embedded", "Save 100%"],
  ["embedded", "up to -100%"],
  ["repeated", "-100% -50%"],
  ["repeated", "-50% -100%"],
  ["repeated", "-100%-100%"],
  ["repeated", "--100%"],
  ["raised-price", "+100%"],
  ["half-price", "-50%"],
  ["non-text", 100],
  ["non-text", ["-100%"]],
] as const;

describe.each(Object.entries(READS))("a PSN zero sale price read from %s", (_, read) => {
  it.each(NOT_A_FULL_DISCOUNT)("is not free with %s discount text %j", (_kind, text) => {
    const { offers, rejected } = read({ discountText: text });
    expect(offers).toEqual([]);
    expect(rejected).toHaveLength(1);
  });

  it.each(["-100%", "–100 %", "–100\u00a0%", "–100\u202f%", "−100%", "100%", " -100% "])(
    "is free when the whole discount text is %j",
    (discountText) => {
      expect(read({ discountText }).offers).toMatchObject([
        { status: "priced", initialMinor: 1999, finalMinor: 0, discountPercent: 100 },
      ]);
    },
  );

  it.each(["-50%", "–50\u00a0%", "-50% extra", null])(
    "leaves a paid sale price alone when the discount text is %j",
    (discountText) => {
      expect(read({ shown: "$9.99", discountText }).offers).toMatchObject([
        { status: "priced", initialMinor: 1999, finalMinor: 999, discountPercent: 50 },
      ]);
    },
  );
});

it("stores a PSN giveaway but keeps the paid price when the discount text is malformed", async () => {
  const [giveaway, fraction, ...paid] = Array.from({ length: 7 }, (_, n) => productId(n + 1));
  const sold = (id: string): Sale => ({ id, shown: "$9.99", discountText: "-50%" });
  const readListing = (sales: Sale[], at: number) =>
    refreshListingEntry(
      env,
      psnAdapter,
      {
        kind: "price.listing",
        store: "psn",
        region: "us",
        entry: deals,
        sweep: "full",
        sweepAt: at,
        first: true,
      },
      async () => new Response(listingBody(sales)),
      () => at,
    );
  const readProduct = (sale: Sale & { id: string }, at: number) =>
    refreshListingEntry(
      env,
      psnAdapter,
      {
        kind: "price.detail",
        store: "psn",
        region: "us",
        entry: psnAdapter.detailRequest(sale.id, us),
        sweepAt: at,
      },
      async () => new Response(productBody(sale, { basePriceValue: 1999, discountedValue: 0 })),
      () => at,
    );
  const zeros = async () => {
    const { results } = await env.DB.prepare(
      `SELECT product_id FROM price_current WHERE store = 'psn' AND (final_minor = 0 OR low_minor = 0)
       UNION SELECT product_id FROM game_price_snapshot WHERE store = 'psn' AND final_minor = 0`,
    ).all<{ product_id: string }>();
    return results.map((row) => row.product_id);
  };

  await readListing([giveaway, fraction, ...paid].map(sold), t0);
  expect(await zeros()).toEqual([]);
  await readListing(
    [
      { id: giveaway, discountText: "-100%" },
      { id: fraction, discountText: "-0.100%" },
      ...paid.map(sold),
    ],
    t0 + 60_000,
  );
  expect(await zeros()).toEqual([giveaway]);
  await readProduct({ id: fraction, discountText: "-1100%" }, t0 + 120_000);
  expect(await zeros()).toEqual([giveaway]);
  expect(
    await env.DB.prepare("SELECT final_minor, low_minor FROM price_current WHERE product_id = ?")
      .bind(fraction)
      .first(),
  ).toEqual({ final_minor: 999, low_minor: 999 });
});
