import { expect, it } from "vitest";
import { parseGamesporiumPage } from "../../src/stores/gamesporium/parse";
import { GAMESPORIUM_REGIONS, gamesporiumPageEntry } from "../../src/stores/gamesporium/plan";

it("rejects fractional cents even when multiple German variants match", () => {
  const de = GAMESPORIUM_REGIONS[0];
  const product = (handle: string, ...prices: string[]) => ({
    handle,
    title: handle,
    variants: prices.map((price) => ({ option1: "DE", available: true, price })),
  });
  const products = [
    product("ambiguous", "10.00", "20.00"),
    product("both-invalid", "10.001", "20.001"),
    product("invalid-last", "10.00", "20.00", "30.001"),
  ];
  const page = parseGamesporiumPage(JSON.stringify({ products }), de, gamesporiumPageEntry(de));
  expect(page.rejected).toEqual([
    { productId: "both-invalid", reason: "unreadable price" },
    { productId: "invalid-last", reason: "unreadable price" },
  ]);
  expect(page.offers).toMatchObject([{ productId: "ambiguous", status: "no_price" }]);
});

it.each([
  { available: [false, false], status: "unavailable" },
  { available: [false, true], status: "no_price" },
  { available: [true, false], status: "no_price" },
])("shows $status when two German variants have available: $available", ({ available, status }) => {
  const de = GAMESPORIUM_REGIONS[0];
  const variants = available.map((value) => ({ option1: "DE", available: value, price: "10.00" }));
  const body = JSON.stringify({ products: [{ handle: "two", title: "two", variants }] });
  const page = parseGamesporiumPage(body, de, gamesporiumPageEntry(de));
  expect(page).toMatchObject({ offers: [{ productId: "two", status }], rejected: [] });
});
