import { describe, expect, it } from "vitest";
import { discountPercent, editionFromTitle, majorToMinor, pricedOffer } from "../../src/stores/shared";

describe("majorToMinor", () => {
  it("scales by the currency's ISO exponent", () => {
    expect(majorToMinor(19.99, "USD")).toBe(1999);
    expect(majorToMinor(0.29, "EUR")).toBe(29);
    expect(majorToMinor(12280, "JPY")).toBe(12280);
    expect(majorToMinor(174.5, "BRL")).toBe(17450);
  });

  it("refuses amounts that are not exact, negative, or in an unknown currency", () => {
    expect(majorToMinor(12280.5, "JPY")).toBeNull();
    expect(majorToMinor(1.999, "USD")).toBeNull();
    expect(majorToMinor(-1, "USD")).toBeNull();
    expect(majorToMinor(1, "XYZ")).toBeNull();
    expect(majorToMinor(Number.NaN, "USD")).toBeNull();
  });
});

describe("discountPercent", () => {
  it("rounds and never reports 0 for a real discount", () => {
    expect(discountPercent(6999, 3499)).toBe(50);
    expect(discountPercent(10000, 9990)).toBe(1);
    expect(discountPercent(999, 999)).toBe(0);
  });
});

describe("pricedOffer", () => {
  it("drops the end date when there is no discount and rejects a sale above the regular price", () => {
    expect(pricedOffer("x", "USD", 9.99, { major: 9.99, endsAt: 5 }, {})).toMatchObject({ saleEndsAt: null, discountPercent: 0 });
    expect(pricedOffer("x", "USD", 9.99, { major: 10.99, endsAt: null }, {})).toBe("inconsistent_discount");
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
