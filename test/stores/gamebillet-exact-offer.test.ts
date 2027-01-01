import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { priceObservation } from "../../src/availability/purchase";
import { offersFor, readOffers } from "../../src/offers/game";
import { refreshListingEntry } from "../../src/prices/listing";
import { gamebilletAdapter } from "../../src/stores/gamebillet/adapter";
import { parseGamebilletProduct } from "../../src/stores/gamebillet/parse";
import {
  GAMEBILLET_REGIONS,
  gamebilletDetailEntry,
  gamebilletPageEntry,
} from "../../src/stores/gamebillet/plan";

const region = GAMEBILLET_REGIONS[0];
const productId = "synthetic-game";
const store = gamebilletAdapter.store;
const listingEntry = gamebilletPageEntry(region, "full", 1);
const detailEntry = gamebilletDetailEntry(productId, region);
const now = Date.parse("2026-12-03T12:00:00Z");
const listing = `<div class="total-pages">1 / 1</div>
  <div class="grid-item grid-item--card">
    <a href="/${productId}" title="Show details for Synthetic Game"></a>
    <div class="product-price-summary"><span class="current-price">$9.99</span></div>
    <a onclick="AjaxCart.addproducttocart_catalog('/addproducttocart/catalog/123/1/1');"><i></i><span>Add</span></a>
  </div>`;

const send = vi.fn();
const sendBatch = vi.fn();
const queue = { send, sendBatch } as unknown as Queue;
const bindings = {
  ...env,
  REFRESH_QUEUE: queue,
  PRICE_ALERT_QUEUE: queue,
  STEAM_NEWS_QUEUE: queue,
};

beforeAll(async () => {
  await applyD1Migrations(bindings.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  send.mockClear();
  sendBatch.mockClear();
  await bindings.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "listing_signal",
      "price_check",
      "listing_dispatch",
    ].map((table) => bindings.DB.prepare(`DELETE FROM ${table}`)),
  );
});

async function readPrices(at: number) {
  return offersFor(
    await readOffers(bindings, [{ store, productId }], region.code, at, false),
    store,
    productId,
  );
}

async function refresh(productPage: string) {
  const fetchEntry = vi.fn(async ({ key }: { key: string }) => {
    if (key === listingEntry.key) return new Response(listing);
    if (key === detailEntry.key) return new Response(productPage);
    throw new Error(`Unexpected fixture request: ${key}`);
  });
  const signal = await refreshListingEntry(
    bindings,
    gamebilletAdapter,
    {
      kind: "price.listing",
      store,
      region: region.code,
      entry: listingEntry,
      sweep: "full",
      sweepAt: now,
      first: true,
    },
    fetchEntry,
    () => now,
  );
  expect(signal).toMatchObject({ priceRowsWritten: 0, details: [detailEntry] });
  expect(await readPrices(now + 1)).toEqual([]);

  await refreshListingEntry(
    bindings,
    gamebilletAdapter,
    { kind: "price.detail", store, region: region.code, entry: signal.details[0], sweepAt: now },
    fetchEntry,
    () => now + 1,
  );
  expect(fetchEntry.mock.calls.map(([entry]) => entry.key)).toEqual([
    listingEntry.key,
    detailEntry.key,
  ]);
  expect(send).not.toHaveBeenCalled();
  expect(sendBatch).not.toHaveBeenCalled();
  return readPrices(now + 1);
}

describe.each(["summary", "legacy"])("GameBillet exact offers on the %s layout", (layout) => {
  function offer(id: number, price: string, country?: "US" | "Canada") {
    const link = `<a id="add-to-cart-button-${id}">Add to cart</a>`;
    if (layout === "legacy")
      return `${link}<span>$${price}</span>${country ? `<span class="activate-product">ACTIVATES IN ${country}</span>` : ""}`;

    return `${link}<div class="product-price-summary"><span class="current-price">$${price}</span></div>
      ${
        country
          ? `<div class="product-activation__status"><span class="product-activation__indicator">✓</span>
        <span>Activates in ${country === "US" ? "United States" : country}</span></div>`
          : ""
      }`;
  }
  const page = (...offers: string[]) =>
    `<title>Synthetic Game</title><div class="buy-block">${offers.join("")}</div>`;
  const us = offer(123, "19.99", "US");
  const canada = offer(456, "12.34", "Canada");

  it("publishes the later US offer and its purchase state", async () => {
    const prices = await refresh(page(canada, us));
    expect(prices).toMatchObject([{ status: "priced", price: { finalMinor: 1999 } }]);
    expect(priceObservation(gamebilletAdapter.store, prices[0])).toMatchObject({
      status: "available",
    });
  });

  it("does not publish conflicting US offers", async () => {
    expect(await refresh(page(us, offer(456, "12.34", "US")))).toEqual([]);
  });

  it("keeps a US offer ahead of a foreign offer", () => {
    expect(parseGamebilletProduct(page(us, canada), region, detailEntry).offers).toMatchObject([
      { status: "priced", finalMinor: 1999 },
    ]);
  });

  it("keeps an explicitly foreign-only offer unavailable", () => {
    expect(parseGamebilletProduct(page(canada), region, detailEntry).offers).toMatchObject([
      { status: "unavailable" },
    ]);
  });

  it("rejects a purchase link without activation evidence", () => {
    expect(parseGamebilletProduct(page(offer(456, "12.34")), region, detailEntry)).toMatchObject({
      offers: [],
      rejected: [{ reason: "no activation region" }],
    });
  });

  const disabledLink = (html: string) => html.replace("<a ", "<a disabled ");

  async function expectCachedPriceReplaced(soldOut: string) {
    expect(await refresh(page(us))).toMatchObject([
      { status: "priced", price: { finalMinor: 1999 } },
    ]);
    const fetchEntry = vi.fn(async () => new Response(soldOut));
    await refreshListingEntry(
      bindings,
      gamebilletAdapter,
      { kind: "price.detail", store, region: region.code, entry: detailEntry, sweepAt: now + 2 },
      fetchEntry,
      () => now + 2,
    );
    expect(fetchEntry).toHaveBeenCalledExactlyOnceWith(detailEntry, undefined);
    expect(send).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
    expect(await readPrices(now + 2)).toMatchObject([{ status: "unavailable", price: null }]);
  }

  it("replaces a cached price when every cart link in a sold-out buy block is disabled", async () => {
    await expectCachedPriceReplaced(
      page("<p>Sold Out</p>", disabledLink(us), disabledLink(canada)),
    );
  });

  it.each([
    { links: [canada, us], scenario: "enabled Canadian and US links" },
    {
      links: [offer(123, "19.99"), disabledLink(canada)],
      scenario: "an enabled link without activation and a disabled link",
    },
  ])("honors a leading sold-out message with $scenario", async ({ links }) => {
    const soldOut = page("<p>Sold Out</p>", ...links);
    expect(parseGamebilletProduct(soldOut, region, detailEntry)).toMatchObject({
      offers: [{ status: "unavailable" }],
      rejected: [],
    });
    await expectCachedPriceReplaced(soldOut);
  });

  it("ignores sold-out text that only appears inside HTML attributes", async () => {
    const leadingAttr = '<div data-tip="a > b" data-sold-out-text="Sold Out"></div>';
    const offerAttr = '<span data-sold-out-label="Out of stock"></span>';
    const html = page(leadingAttr, us + offerAttr, canada);
    expect(parseGamebilletProduct(html, region, detailEntry)).toMatchObject({
      offers: [{ status: "priced", finalMinor: 1999 }],
      rejected: [],
    });
    expect(await refresh(html)).toMatchObject([{ status: "priced", price: { finalMinor: 1999 } }]);
  });

  it("replaces a cached price when the enabled offer is sold out without activation", async () => {
    const soldOut = page(offer(123, "19.99"), "<p>Sold Out</p>", disabledLink(canada));
    await expectCachedPriceReplaced(soldOut);
    expect(parseGamebilletProduct(soldOut, region, detailEntry)).toMatchObject({
      offers: [{ status: "unavailable" }],
      rejected: [],
    });
  });

  it("rejects a page with an enabled cart link whose markup cannot be parsed", () => {
    const unparsed = canada.replace("Add to cart", "<span>Add to cart</span>");
    expect(parseGamebilletProduct(page(us, unparsed), region, detailEntry)).toMatchObject({
      offers: [],
      rejected: [{ reason: "unparsed add-to-cart link" }],
    });
    const disabled = disabledLink(unparsed);
    expect(parseGamebilletProduct(page(disabled, us), region, detailEntry).offers).toMatchObject([
      { status: "priced", finalMinor: 1999 },
    ]);
  });
});

it("uses page-wide legacy activation once for the first enabled cart link", () => {
  const activation = '<span class="activate-product">ACTIVATES IN US</span>';
  const first = '<a id="add-to-cart-button-123">Add to cart</a><span>$19.99</span>';
  const second = '<a id="add-to-cart-button-456">Add to cart</a><span>$12.34</span>';
  const disabled = '<a id="add-to-cart-button-789" disabled>Add to cart</a><span>$9.99</span>';
  const page = `<title>Synthetic Game</title>${activation}<div class="buy-block">${disabled}${first}${second}</div>`;
  expect(parseGamebilletProduct(page, region, detailEntry)).toMatchObject({
    offers: [{ status: "priced", finalMinor: 1999 }],
    rejected: [],
  });
  const soldOut = page.replace(first, first + "<p>Sold Out</p>");
  expect(parseGamebilletProduct(soldOut, region, detailEntry).offers).toMatchObject([
    { status: "unavailable" },
  ]);
});

it("rejects conflicting page-wide and scoped legacy activation regardless of link count", () => {
  const activation = '<span class="activate-product">ACTIVATES IN Canada</span>';
  const us =
    '<a id="add-to-cart-button-123">Add to cart</a><span>$19.99</span><span class="activate-product">ACTIVATES IN US</span>';
  const canada = `<a id="add-to-cart-button-456">Add to cart</a><span>$12.34</span>${activation}`;
  for (const links of [us, us + canada, canada + us]) {
    const page = `<title>Synthetic Game</title>${activation}<div class="buy-block">${links}</div>`;
    expect(parseGamebilletProduct(page, region, detailEntry)).toMatchObject({
      offers: [],
      rejected: [{ reason: "ambiguous activation region" }],
    });
  }
});
