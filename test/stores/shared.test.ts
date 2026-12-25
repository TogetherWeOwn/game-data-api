import { describe, expect, it } from "vitest";
import { discountPercent as psnDiscountPercent } from "../../src/stores/money";
import { discountPercent, editionFromTitle, pricedOffer } from "../../src/stores/shared";
import { classifyJson as classifyJsonBody } from "../../src/stores/shared";

describe("discountPercent", () => {
  it("rounds and never reports 0 for a real discount", () => {
    expect(discountPercent(6999, 3499)).toBe(50);
    expect(discountPercent(10000, 9990)).toBe(1);
    expect(discountPercent(999, 999)).toBe(0);
  });

  it.each([
    { name: "shared", percent: discountPercent, floor: 1 },
    {
      name: "PSN",
      percent: (base: number, price: number) => psnDiscountPercent(price, base),
      floor: 0,
    },
  ])("rounds every exact half point up in the $name helper", ({ percent, floor }) => {
    for (const base of [2000, 9_999_999_800, 10_000_000_000]) {
      for (let whole = 0; whole < 99; whole += 1) {
        const half = base - (base / 200) * (2 * whole + 1);
        expect(
          [half + 1, half, half - 1].map((price) => percent(base, price)),
          `${whole}.5% off ${base}`,
        ).toEqual([Math.max(floor, whole), whole + 1, whole + 1]);
      }
    }
  });
});

describe("pricedOffer", () => {
  it("keeps yen whole and rejects amounts that are not exact", () => {
    expect(pricedOffer("x", "JPY", 12280, { major: 4900, endsAt: 1 }, {})).toMatchObject({
      initialMinor: 12280,
      finalMinor: 4900,
      saleEndsAt: 1,
    });
    expect(pricedOffer("x", "JPY", 12280.5, null, {})).toBe("inexact_minor_units");
  });

  it("drops the end date when there is no discount and rejects a sale above the regular price", () => {
    expect(pricedOffer("x", "USD", 9.99, { major: 9.99, endsAt: 5 }, {})).toMatchObject({
      saleEndsAt: null,
      discountPercent: 0,
    });
    expect(pricedOffer("x", "USD", 9.99, { major: 10.99, endsAt: null }, {})).toBe(
      "inconsistent_discount",
    );
  });
});

describe("editionFromTitle", () => {
  it.each([
    ["Grand Theft Auto VI: Ultimate Edition", "Ultimate Edition"],
    ["Forza Horizon 6 Standard Edition", "Standard Edition"],
    ["EA SPORTS™ Madden NFL 27 Deluxe Edition + Limited Time Bonus", "Deluxe Edition"],
    ["The Witcher 3: Wild Hunt – Game of the Year Edition", "Game of the Year Edition"],
    ["RIVE: Ultimate Edition", "Ultimate Edition"],
  ])("%s → %s", (title, edition) => {
    expect(editionFromTitle(title)).toBe(edition);
  });

  it("returns undefined when the title names no edition", () => {
    expect(editionFromTitle("Grand Theft Auto V")).toBeUndefined();
  });
});

describe("classifyJson", () => {
  it("accepts a JSON array or object and blocks challenge pages", () => {
    const at = (status: number, body: string) => classifyJsonBody({ status, location: null, body });
    expect(at(200, '[{"product_title":"X"}]')).toBe("ok");
    expect(at(200, ' {"hits":[]}')).toBe("ok");
    expect(at(200, "<html><title>Just a moment...</title>")).toBe("blocked");
    expect(at(403, "")).toBe("blocked");
    expect(at(302, "")).toBe("blocked");
    expect(at(404, "")).toBe("broken");
    expect(at(400, "{}")).toBe("broken");
  });
});
