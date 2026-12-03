import { describe, expect, it } from "vitest";
import { currencyScale, decimalToMinor, discountPercent, displayPriceToMinor, rescale } from "../../src/stores/money";

describe("money", () => {
  it("knows per-currency scale", () => {
    expect(currencyScale("usd")).toBe(2);
    expect(currencyScale("JPY")).toBe(0);
    expect(currencyScale("KWD")).toBe(3);
  });

  it("parses localised display prices", () => {
    expect(displayPriceToMinor("$69.99", "USD")).toBe(6999);
    expect(displayPriceToMinor("59,99 €", "EUR")).toBe(5999);
    expect(displayPriceToMinor("€1.234,56", "EUR")).toBe(123456);
    expect(displayPriceToMinor("¥1,400", "JPY")).toBe(1400);
    expect(displayPriceToMinor("R$ 349,90", "BRL")).toBe(34990);
    expect(displayPriceToMinor("1 299,00 zł", "PLN")).toBe(129900);
    expect(displayPriceToMinor("₩64,800", "KRW")).toBe(64800);
    expect(displayPriceToMinor("$1,299", "USD")).toBe(129900);
    expect(displayPriceToMinor("Free", "USD")).toBeNull();
  });

  it("converts decimals and rescales", () => {
    expect(decimalToMinor("19.99", "USD")).toBe(1999);
    expect(decimalToMinor(1400, "JPY")).toBe(1400);
    expect(rescale(140000, 2, "JPY")).toBe(1400);
    expect(rescale(6999, 2, "USD")).toBe(6999);
  });

  it("computes whole-percent discounts", () => {
    expect(discountPercent(2999, 5999)).toBe(50);
    expect(discountPercent(5999, 5999)).toBe(0);
    expect(discountPercent(0, 0)).toBe(0);
  });
});

describe("displayPriceToMinor strictness (PSN T0 round 2)", () => {
  it("rejects signs, accounting brackets and broken grouping", () => {
    for (const bad of ["+$19.99", "$19.99-", "($19.99)", "19,99 €-", "$10 20", "1.23,4.56 €", "$1,23.45", "₩99,900.05"]) {
      expect(displayPriceToMinor(bad, bad.includes("₩") ? "KRW" : bad.includes("€") ? "EUR" : "USD"), bad).toBeNull();
    }
  });

  it("still reads ordinary displays", () => {
    expect(displayPriceToMinor("$1,299.99", "USD")).toBe(129999);
    expect(displayPriceToMinor("1.234,56 €", "EUR")).toBe(123456);
    expect(displayPriceToMinor("1 299,00 zł", "PLN")).toBe(129900);
    expect(displayPriceToMinor("¥1,400", "JPY")).toBe(1400);
    expect(displayPriceToMinor("₩99,900", "KRW")).toBe(99900);
    expect(displayPriceToMinor("CHF 1'299.00", "CHF")).toBe(129900);
    expect(displayPriceToMinor("$5", "USD")).toBe(500);
  });
});
