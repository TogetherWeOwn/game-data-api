import { describe, expect, it } from "vitest";
import { fireFlowerAdapter } from "../../src/stores/fireflower/adapter";
import { playsumAdapter } from "../../src/stores/playsum/adapter";
import { rockstarAdapter } from "../../src/stores/rockstar/adapter";
import { zapagamesAdapter, parseZapagamesProduct } from "../../src/stores/zapagames/adapter";

describe("FireFlower Spree prices", () => {
  const region = fireFlowerAdapter.regions[0];
  const [entry] = fireFlowerAdapter.listingPlan(region);
  const response = (currency: string) => JSON.stringify({
    data: [{
      type: "product",
      attributes: {
        name: "Synthetic Example",
        slug: "synthetic-example",
        currency,
        price: "4.99",
        compare_at_price: "10.0",
        purchasable: true,
        available: true,
        in_stock: true,
      },
    }],
    meta: { count: 1, total_count: 1, total_pages: 1 },
    links: { self: entry.url },
  });

  it("uses the exact Spree compare-at price and checks currency", () => {
    expect(fireFlowerAdapter.parseListing(response("EUR"), region, entry)).toMatchObject({
      offers: [{ productId: "synthetic-example", initialMinor: 1000, finalMinor: 499, currency: "EUR" }],
      rejected: [],
    });
    expect(fireFlowerAdapter.parseListing(response("USD"), region, entry)).toMatchObject({
      offers: [], rejected: [{ reason: "unexpected currency" }],
    });
  });
});

describe("Playsum US prices", () => {
  const region = playsumAdapter.regions[0];
  const [entry] = playsumAdapter.listingPlan(region);
  const id = "46e6fb04-81af-4ab2-a040-4951ffef5d99";
  const product = {
    productId: id,
    name: "Synthetic Example",
    price: 59.99,
    discountPrice: 21.84,
    discountStartDate: "2026-12-01T00:00:00.000Z",
    discountEndDate: "2026-12-04T23:59:59.000Z",
    currency: "USD",
    stockStatus: "IN_STOCK",
    ordersDisabled: false,
  };
  const page = (offset: number) => {
    const props = JSON.stringify({
      product: [0, Object.fromEntries(Object.entries(product).map(([key, value]) => [key, [0, value]]))],
    }).replaceAll('"', "&quot;");
    const schema = JSON.stringify({
      "@type": "SearchResultsPage",
      mainEntity: {
        "@type": "ItemList",
        itemListElement: [{ item: { offers: { url: `https://store.playsum.live/product/${id}/synthetic-example` } } }],
      },
    });
    return `<script type="application/ld+json">${schema}</script>
      <astro-island component-url="/_astro/ProductCard.hash.js" props="${props}"></astro-island>
      <a href="/search?offset=${offset}">Next</a>`;
  };

  it("reads exact prices and dates and follows the next verified offset", () => {
    expect(playsumAdapter.parseListing(page(24), region, entry, Date.parse("2026-12-02T00:00:00Z"))).toMatchObject({
      offers: [{ productId: id, initialMinor: 5999, finalMinor: 2184, saleEndsAt: Date.parse(product.discountEndDate) }],
      rejected: [],
      next: [{ url: "https://store.playsum.live/search?offset=24" }],
    });
  });

  it("rejects expired discounts and listings served under the wrong offset", () => {
    expect(playsumAdapter.parseListing(page(24), region, entry, Date.parse("2026-12-05T00:00:00Z")).rejected)
      .toEqual([{ productId: id, reason: "sale outside its published window" }]);
    expect(playsumAdapter.parseListing(page(48), region, entry).rejected)
      .toEqual([{ productId: "*", reason: "invalid next offset" }]);
  });
});

describe("Rockstar PC downloads", () => {
  const region = rockstarAdapter.regions[0];
  const [entry] = rockstarAdapter.listingPlan(region);
  const page = (country: string) => `<script id="__NEXT_DATA__">${JSON.stringify({
    props: { pageProps: {
      page: { slug: "view-all-games" },
      skus: { item: [
        { itemSkuId: "", drm: "PlayStation", externalSiteLink: "https://store.playstation.com/" },
        {
          itemSkuId: "204185", gameNames: { "en-US": "Red Dead Redemption 2" }, country,
          currency: "USD", applicationId: "ROCKSTAR_STORE", drm: "Rockstar Games Launcher",
          isPhysical: false, directFulfillment: true, externalSiteLink: "",
          visible: true, purchasable: true, originalPrice: 59.99, salePrice: 19.99, discountEndDate: 0,
        },
      ] },
    } },
  })}</script>`;

  it("reads the publisher's US SKU without collecting the console link-out", () => {
    expect(rockstarAdapter.parseListing(page("US"), region, entry)).toMatchObject({
      offers: [{ productId: "204185", initialMinor: 5999, finalMinor: 1999 }],
      rejected: [],
    });
    expect(rockstarAdapter.parseListing(page("CA"), region, entry)).toMatchObject({
      offers: [], rejected: [{ reason: "unexpected country or currency" }],
    });
  });
});

describe("Zapagames US activation", () => {
  const region = zapagamesAdapter.regions[0];
  const entry = zapagamesAdapter.detailRequest!("74729", region);
  const page = (activation: string, id = "74729") => `
    <script type="application/ld+json">{"@type":"Product","name":"Synthetic Example",
      "url":"https://zapagames.com/synthetic-example","offers":{"priceCurrency":"USD","price":23.81}}</script>
    <div class="product__stock in">In Stock</div>
    <span>This version of the product ${activation} in <strong>United States</strong></span>
    <div class="product-price"><span class="price-new">$6.85</span><span class="price-old">$29.99</span></div>
    <input type="hidden" name="product_id" value="${id}">
  `;

  it("uses the visible price bar and honors activation and response identity", () => {
    expect(parseZapagamesProduct(page("can be activated"), region, entry)).toMatchObject({
      offers: [{ productId: "74729", finalMinor: 685, initialMinor: 2999 }], rejected: [],
    });
    expect(parseZapagamesProduct(page("cannot be activated"), region, entry)).toMatchObject({
      offers: [{ status: "unavailable" }], rejected: [],
    });
    expect(parseZapagamesProduct(page("can be activated", "123"), region, entry)).toMatchObject({
      offers: [], rejected: [{ reason: "wrong product" }],
    });
  });
});
