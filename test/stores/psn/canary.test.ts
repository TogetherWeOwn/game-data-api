import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlanEntry } from "../../../src/prices/types";
import { PSN_CANARY_GRID, psnAdapter, psnCanary } from "../../../src/stores/psn/adapter";
import { gridKey, PSN_CATEGORIES } from "../../../src/stores/psn/plan";
import grid from "../../fixtures/psn/grid-en-us-deals-newhash.json";
import sale from "../../fixtures/psn/product-en-us-sale.json";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-02T12:00:00Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

const SALE_ID = "UP0002-CUSA08829_00-CODMWTHEGAME0001";

function dealsPage(discounted: string, count = 60, base = "$59.99", discountText = "-75%"): string {
  const body = structuredClone(grid) as typeof grid;
  const template = body.data.categoryGridRetrieve.products[0];
  const first = structuredClone(template);
  first.id = SALE_ID;
  first.storeDisplayClassification = "FULL_GAME";
  first.price = { ...first.price, basePrice: base, discountedPrice: discounted, discountText };
  const rest = Array.from({ length: count - 1 }, (_, i) => ({
    ...structuredClone(template),
    id: `UP0000-CUSA00000_00-PAD${String(i).padStart(13, "0")}`,
  }));
  body.data.categoryGridRetrieve.products = [first, ...rest];
  return JSON.stringify(body);
}

function reader(pages: Record<string, string>, calls: PlanEntry[] = []) {
  return async (entry: PlanEntry) => {
    calls.push(entry);
    const body = entry.key === PSN_CANARY_GRID.key ? pages.grid : pages.detail;
    if (body === undefined) throw new Error(`unexpected read ${entry.key}`);
    return body;
  };
}

describe("psnCanary", () => {
  it("skips the product page when no offer is discounted", async () => {
    const calls: PlanEntry[] = [];
    const result = await psnCanary(reader({ grid: dealsPage("$59.99", 1, "$59.99", "") }, calls));
    expect(result.failures).toContain("no discounted offer on the US deals page");
    expect(calls).toEqual([PSN_CANARY_GRID]);
  });

  it("passes when the deals page is full and the HOT product read agrees, in two calls", async () => {
    const calls: PlanEntry[] = [];
    const result = await psnCanary(
      reader({ grid: dealsPage("$14.99"), detail: JSON.stringify(sale) }, calls),
    );
    expect(result).toEqual({ failures: [], storeCalls: 2, productsChecked: 61 });
    expect(calls.map((c) => c.key)).toEqual([
      PSN_CANARY_GRID.key,
      psnAdapter.detailRequest(SALE_ID, { code: "us", currency: "USD" }).key,
    ]);
    expect(PSN_CANARY_GRID.url).toContain("%22size%22%3A100");
  });

  it("fails when the grid and the product read disagree on the price", async () => {
    const result = await psnCanary(
      reader({ grid: dealsPage("$19.99", 60, "$59.99", "-67%"), detail: JSON.stringify(sale) }),
    );
    expect(result.failures).toEqual([
      `grid ${SALE_ID} USD 5999/1999 -67% != product ${SALE_ID} USD 5999/1499 -75%`,
    ]);
  });

  it("fails on a thin deals page", async () => {
    const result = await psnCanary(
      reader({ grid: dealsPage("$14.99", 10), detail: JSON.stringify(sale) }),
    );
    expect(result.failures).toContain("only 10 priced offers on the US deals page");
  });

  it("is registered with a daily full sweep and a 3 h deals sweep", () => {
    expect(psnAdapter.sweepEveryMs).toBe(24 * 3_600_000);
    expect(psnAdapter.hotSweepEveryMs).toBe(3 * 3_600_000);
    expect(psnAdapter.hotListingPlan?.({ code: "us", currency: "USD" })).toMatchObject([
      {
        key: gridKey("US", PSN_CATEGORIES.allDeals, 0),
        init: { headers: { "x-psn-store-locale-override": "en-US" } },
      },
    ]);
    expect(psnAdapter.hotListingPlan?.({ code: "de", currency: "EUR" })).toMatchObject([
      {
        key: gridKey("DE", PSN_CATEGORIES.allDeals, 0),
        init: { headers: { "x-psn-store-locale-override": "de-DE" } },
      },
    ]);
  });
});

describe("psnCanary compares every public price field", () => {
  it("fails when only the base price differs", async () => {
    const result = await psnCanary(
      reader({ grid: dealsPage("$14.99", 60, "$69.99", "-79%"), detail: JSON.stringify(sale) }),
    );
    expect(result.failures.some((f) => f.includes("6999/1499") && f.includes("5999/1499"))).toBe(
      true,
    );
  });
});
