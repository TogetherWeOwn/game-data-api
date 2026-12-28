import { expect, it } from "vitest";
import { parseListingPage } from "../../src/stores/dreamgame/parse";
import { DREAMGAME_REGIONS } from "../../src/stores/dreamgame/plan";

it("reports no price when DreamGame claims 100% off without displaying the original price", () => {
  const productId = "2".repeat(24);
  const model = {
    PagingFilteringContext: { PageNumber: 1, PageSize: 24, TotalItems: 1, TotalPages: 1 },
    Products: [
      {
        Id: productId,
        ProductPrice: {
          Price: "$0.00",
          PriceValue: 0,
          OldPrice: null,
          OldPriceValue: 1,
          Discount: "100",
        },
      },
    ],
  };
  const html = `<script>this.Model = ${JSON.stringify(model)};</script>`;
  const parsed = parseListingPage(html, DREAMGAME_REGIONS[0], "hot", 1);
  expect(parsed.rejected).toEqual([]);
  expect(parsed.offers).toMatchObject([{ productId, status: "no_price" }]);
});
