import { expect, it } from "vitest";
import { parseBattlenet } from "../../src/stores/battlenet/parse";
import { familyRequest } from "../../src/stores/battlenet/plan";
import { parseSearchCards } from "../../src/stores/humble/parse";
import { parseZapagamesProduct, zapagamesAdapter } from "../../src/stores/zapagames/adapter";

it("keeps an agreed Battle.net price without guessing between dates and rejects conflicting prices", () => {
  const card = (raw: number, expiresAtMs: number) => ({
    title: "Game",
    slug: "game",
    productIds: [101],
    expiresAtMs,
    price: { currency: "USD", raw, fullAmount: "$$10.00", discountPercentage: 100 - raw * 10 },
  });
  const parse = (raw: number) =>
    parseBattlenet(
      familyRequest("US", "games"),
      "0:" + JSON.stringify({ items: [card(5, 1800000000000), card(raw, 1800000010000)] }),
    );
  expect(parse(5).offers).toMatchObject([{ priceMinor: 500, saleEndsAt: undefined }]);
  expect(parse(6)).toMatchObject({
    offers: [],
    rejected: [{ productId: "101", reason: "conflicting_prices" }],
  });
});

it("uses only an unambiguous in-card Humble fallback", () => {
  const card = (body: string) => `<div data-testid="product-card"><div>${body}</div></div>`;
  const link = (slug: string) => `<a href="/store/${slug}">Game</a>`;
  const html =
    card(link("game") + link("game")) + card(link("a") + link("b")) + card("") + link("footer");
  expect(parseSearchCards(html).slugs).toEqual(["game"]);
});

it("matches Zapagames by canonical URL and rejects conflicting or unrelated product models", () => {
  const us = { code: "us", currency: "USD" };
  const entry = zapagamesAdapter.detailRequest!("101", us);
  const model = (slug: string, productID?: string) =>
    `<script type="application/ld+json">${JSON.stringify({
      "@type": "Product",
      productID,
      name: "Twin",
      url: "https://zapagames.com/" + slug,
      offers: { priceCurrency: "USD" },
    })}</script>`;
  const parse = (models: string) =>
    parseZapagamesProduct(
      `${models}<input name="product_id" value="101">
     <div class="product__stock">In Stock</div>
     This version of the product can be activated in <strong>United States</strong>
     <div class="product-price">$6.85</div>`,
      us,
      entry,
    );
  const twins = model("a") + model("b");
  expect(
    parse('<link rel="canonical" href="https://zapagames.com/a">' + twins).offers,
  ).toMatchObject([{ productId: "101", meta: { slug: "a" } }]);
  for (const models of [twins, model("b", "202"), model("a", "101") + model("b", "101")]) {
    expect(parse(models)).toMatchObject({ offers: [], rejected: [{ productId: "101" }] });
  }
});
