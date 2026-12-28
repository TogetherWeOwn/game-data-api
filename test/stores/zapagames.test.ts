import { expect, it } from "vitest";
import { parseZapagamesProduct, zapagamesAdapter } from "../../src/stores/zapagames/adapter";

const region = zapagamesAdapter.regions[0];
const entry = zapagamesAdapter.detailRequest!("74729", region);
const parse = (price: string) =>
  parseZapagamesProduct(
    `<script type="application/ld+json">{"@type":"Product","name":"Synthetic Example",
      "url":"https://zapagames.com/synthetic-example","offers":{"priceCurrency":"USD"}}</script>
    <div class="product__stock in">In Stock</div>
    <span>This version of the product can be activated in <strong>United States</strong></span>
    <div class="product-price">${price}</div>
    <input type="hidden" name="product_id" value="74729">`,
    region,
    entry,
  );

it("reads a price only when its commas group thousands", () => {
  expect(parse("$1,234.50").offers).toMatchObject([{ finalMinor: 123_450 }]);
  expect(parse("$1,234,056.78")).toMatchObject({
    offers: [{ initialMinor: 123_405_678, finalMinor: 123_405_678 }],
    rejected: [],
  });
  for (const price of ["$1234,567.00", "$0,037.99", "$12,34.00", "$,123.00", "$1,234,56.78"]) {
    expect(parse(price), price).toEqual({
      offers: [],
      rejected: [{ productId: "74729", reason: "invalid product price bar" }],
    });
  }
});
