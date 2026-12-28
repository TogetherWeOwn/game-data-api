import { describe, expect, it } from "vitest";
import { fireFlowerAdapter } from "../../src/stores/fireflower/adapter";
import { playsumAdapter } from "../../src/stores/playsum/adapter";
import { rockstarAdapter } from "../../src/stores/rockstar/adapter";
import { zapagamesAdapter, parseZapagamesProduct } from "../../src/stores/zapagames/adapter";

describe("FireFlower Spree prices", () => {
  const region = fireFlowerAdapter.regions[0];
  const [entry] = fireFlowerAdapter.listingPlan(region);
  const record = (currency: string, slug = "synthetic-example") => ({
    type: "product",
    attributes: {
      name: "Synthetic Example",
      slug,
      currency,
      price: "4.99",
      compare_at_price: "10.0",
      purchasable: true,
      available: true,
      in_stock: true,
    },
  });
  const response = (currency: string) =>
    JSON.stringify({
      data: [record(currency)],
      meta: { count: 1, total_count: 1, total_pages: 1 },
      links: { self: entry.url },
    });

  it("uses the exact Spree compare-at price and checks currency", () => {
    expect(fireFlowerAdapter.parseListing(response("EUR"), region, entry)).toMatchObject({
      offers: [
        { productId: "synthetic-example", initialMinor: 1000, finalMinor: 499, currency: "EUR" },
      ],
      rejected: [],
    });
    expect(fireFlowerAdapter.parseListing(response("USD"), region, entry)).toMatchObject({
      offers: [],
      rejected: [{ reason: "unexpected currency" }],
    });
  });

  it("verifies the live route with a matching Spree product and rejects a different product", async () => {
    const listing = JSON.stringify({
      data: Array.from({ length: 24 }, (_, i) => record("EUR", `synthetic-${i}`)),
      meta: { count: 24, total_count: 255, total_pages: 11 },
      links: { self: entry.url, next: entry.url.replace("page=1", "page=2") },
    });
    const check = (slug: string) =>
      fireFlowerAdapter.canary(
        async (request) =>
          request.key === entry.key ? listing : JSON.stringify({ data: record("EUR", slug) }),
        0,
      );
    expect(await check("synthetic-0")).toEqual({
      failures: [],
      storeCalls: 2,
      productsChecked: 25,
    });
    expect((await check("wrong-product")).failures).toHaveLength(1);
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
  const productProps = (product: Record<string, unknown>) =>
    JSON.stringify({
      product: [
        0,
        Object.fromEntries(Object.entries(product).map(([key, value]) => [key, [0, value]])),
      ],
    }).replaceAll('"', "&quot;");
  const url = `https://store.playsum.live/product/${id}/synthetic-example`;
  const page = (offset: number, publicPrice = 21.84, upcoming = false) => {
    const schema = JSON.stringify({
      "@type": "SearchResultsPage",
      mainEntity: {
        "@type": "ItemList",
        itemListElement: [{ item: { offers: { url, price: publicPrice, priceCurrency: "USD" } } }],
      },
    });
    return `<script type="application/ld+json">${schema}</script>
      <astro-island component-url="/_astro/ProductCard.hash.js" props="${productProps({ ...product, upcoming })}"></astro-island>
      <a href="/search?offset=${offset}">Next</a>`;
  };

  it("reads exact prices and dates and follows the next verified offset", () => {
    expect(
      playsumAdapter.parseListing(page(24), region, entry, Date.parse("2026-12-02T00:00:00Z")),
    ).toMatchObject({
      offers: [
        {
          productId: id,
          initialMinor: 5999,
          finalMinor: 2184,
          saleEndsAt: Date.parse(product.discountEndDate),
        },
      ],
      rejected: [],
      next: [{ url: "https://store.playsum.live/search?offset=24" }],
    });
  });

  it("rejects expired discounts and listings served under the wrong offset", () => {
    expect(
      playsumAdapter.parseListing(page(24), region, entry, Date.parse("2026-12-05T00:00:00Z"))
        .rejected,
    ).toEqual([{ productId: id, reason: "sale outside its published window" }]);
    expect(playsumAdapter.parseListing(page(48), region, entry).rejected).toEqual([
      { productId: "*", reason: "invalid next offset" },
    ]);
  });

  it("uses the regular price when the public offer confirms a sale is still pending", () => {
    expect(
      playsumAdapter.parseListing(
        page(24, 59.99),
        region,
        entry,
        Date.parse("2026-11-30T00:00:00Z"),
      ),
    ).toMatchObject({
      offers: [{ initialMinor: 5999, finalMinor: 5999 }],
      rejected: [],
    });
  });

  it("keeps an upcoming item without a preorder unpriced", () => {
    expect(playsumAdapter.parseListing(page(24, 59.99, true), region, entry)).toMatchObject({
      offers: [{ productId: id, status: "no_price" }],
      rejected: [],
    });
  });

  it("rejects a canary whose product page gives a different price", async () => {
    const detail = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Product",
      offers: { url, price: 99.99, priceCurrency: "USD" },
    })}</script>
    <astro-island component-url="/_astro/ProductMediaGallery.hash.js" props="${productProps(product)}"></astro-island>`;
    const result = await playsumAdapter.canary(
      async (request) => (request.key === entry.key ? page(24) : detail),
      Date.parse("2026-12-02T00:00:00Z"),
    );
    expect(result).toMatchObject({
      failures: ["too few Playsum listings", `${id}: Playsum listing and product prices disagree`],
      storeCalls: 2,
    });
  });
});

describe("Rockstar PC downloads", () => {
  const region = rockstarAdapter.regions[0];
  const [entry] = rockstarAdapter.listingPlan(region);
  const usSku = {
    itemSkuId: "204185",
    gameNames: { "en-US": "Red Dead Redemption 2" },
    country: "US",
    currency: "USD",
    applicationId: "ROCKSTAR_STORE",
    drm: "Rockstar Games Launcher",
    isPhysical: false,
    directFulfillment: true,
    externalSiteLink: "",
    visible: true,
    purchasable: true,
    originalPrice: 59.99,
    salePrice: 19.99,
    discountEndDate: 0,
  };
  const listing = (skus: (typeof usSku)[]) =>
    `<script id="__NEXT_DATA__">${JSON.stringify({
      props: {
        pageProps: {
          page: { slug: "view-all-games" },
          skus: {
            item: [
              {
                itemSkuId: "",
                drm: "PlayStation",
                externalSiteLink: "https://store.playstation.com/",
              },
              ...skus,
            ],
          },
        },
      },
    })}</script>`;
  const page = (country: string, discountEndDate = 0) =>
    listing([{ ...usSku, country, discountEndDate }]);

  it("reads the publisher's US SKU without collecting the console link-out", () => {
    expect(rockstarAdapter.parseListing(page("US"), region, entry)).toMatchObject({
      offers: [{ productId: "204185", initialMinor: 5999, finalMinor: 1999 }],
      rejected: [],
    });
    expect(rockstarAdapter.parseListing(page("CA"), region, entry)).toMatchObject({
      offers: [],
      rejected: [{ reason: "unexpected country or currency" }],
    });
  });

  it("keeps the US price when a Canadian SKU shares its ID in either order", () => {
    const caSku = { ...usSku, country: "CA", currency: "CAD", salePrice: 29.99 };
    for (const skus of [
      [caSku, usSku],
      [usSku, caSku],
    ]) {
      expect(rockstarAdapter.parseListing(listing(skus), region, entry)).toMatchObject({
        offers: [{ productId: "204185", currency: "USD", initialMinor: 5999, finalMinor: 1999 }],
        rejected: [{ productId: "204185", reason: "unexpected country or currency" }],
      });
    }
  });

  it("rejects a second US SKU with the same ID", () => {
    expect(rockstarAdapter.parseListing(listing([usSku, usSku]), region, entry)).toMatchObject({
      offers: [{ productId: "204185", finalMinor: 1999 }],
      rejected: [{ productId: "204185", reason: "duplicate SKU" }],
    });
  });

  it("uses the publisher's edition title for a premium SKU", () => {
    const premium = page("US")
      .replace(
        '"itemSkuId":"204185"',
        '"itemSkuId":"328603","itemTitle":"Grand Theft Auto V: Premium Edition PC SKU"',
      )
      .replace('"en-US":"Red Dead Redemption 2"', '"en-US":"Grand Theft Auto V"');
    expect(rockstarAdapter.parseListing(premium, region, entry).offers[0]).toMatchObject({
      meta: { title: "Grand Theft Auto V: Premium Edition", edition: "Premium Edition" },
    });
  });

  it("reads either absolute timestamp unit and verifies the listing against the product page", async () => {
    const now = Date.parse("2026-12-04T10:00:00Z");
    const end = now + 3_600_000;
    expect(
      rockstarAdapter.parseListing(page("US", end / 1000), region, entry, now).offers[0],
    ).toMatchObject({ saleEndsAt: end });
    expect(
      rockstarAdapter.parseListing(page("US", end), region, entry, now).offers[0],
    ).toMatchObject({ saleEndsAt: end });
    const productPage = page("US").replace(
      '"slug":"view-all-games"',
      '"details":{"slug":"buy-red-dead-redemption-2"}',
    );
    const result = await rockstarAdapter.canary(
      async (request) => (request.key === entry.key ? page("US") : productPage),
      now,
    );
    expect(result).toEqual({
      failures: ["only 1 priced PC downloads"],
      storeCalls: 2,
      productsChecked: 2,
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
      offers: [{ productId: "74729", finalMinor: 685, initialMinor: 2999 }],
      rejected: [],
    });
    expect(parseZapagamesProduct(page("cannot be activated"), region, entry)).toMatchObject({
      offers: [{ status: "unavailable" }],
      rejected: [],
    });
    expect(parseZapagamesProduct(page("can be activated", "123"), region, entry)).toMatchObject({
      offers: [],
      rejected: [{ reason: "wrong product" }],
    });
  });

  it("handles regular listings and checks the sale page against the published product price", async () => {
    const regular = page("can be activated").replace(
      '<span class="price-new">$6.85</span><span class="price-old">$29.99</span>',
      "$6.85",
    );
    expect(parseZapagamesProduct(regular, region, entry).offers[0]).toMatchObject({
      initialMinor: 685,
      finalMinor: 685,
    });
    expect(
      parseZapagamesProduct(page("can&#39;t be activated"), region, entry).offers[0],
    ).toMatchObject({ status: "unavailable" });
    const list = (url: string) => `<link href="${url}" rel="canonical">"currency":"USD"
      ${Array.from({ length: 15 }, (_, i) => {
        const id = 74729 + i;
        return `<div class="product-thumb transition"><button onclick="wishlist.add(event,'${id}');"></button>
        <h4><a href="https://zapagames.com/synthetic-${i}">Example ${i}</a></h4>
        <p class="price"><span class="price">$6.85</span><span class="price-old">$29.99</span></p></div>`;
      }).join("")}`;
    const check = (product: string) =>
      zapagamesAdapter.canary(
        async (request) => (request.key.includes(":product:") ? product : list(request.url)),
        0,
      );
    expect((await check(page("can be activated"))).failures).toEqual([]);
    expect((await check(regular)).failures).toContain(
      "74729: Zapagames listing and product prices disagree",
    );
  });
});
