import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { FetchFailure, type PlanEntry } from "../../src/prices/types";
import {
  classifyGamebillet,
  gamebilletAdapter,
  gamebilletCanary,
} from "../../src/stores/gamebillet/adapter";
import {
  gamebilletAmount,
  gamebilletSaleEnd,
  parseGamebilletListing,
  parseGamebilletProduct,
} from "../../src/stores/gamebillet/parse";
import {
  GAMEBILLET_REGIONS,
  gamebilletDetailEntry,
  gamebilletPageEntry,
  gamebilletPageOf,
} from "../../src/stores/gamebillet/plan";
import listing from "../fixtures/gamebillet/allproducts_p1.html?raw";
import listing250 from "../fixtures/gamebillet/allproducts_p250.html?raw";
import hotdeals from "../fixtures/gamebillet/hotdeals_p1.html?raw";
import soldOut from "../fixtures/gamebillet/product_007-first-light-deluxe-edition.html?raw";
import untimed from "../fixtures/gamebillet/product_esports-manager-2026.html?raw";
import product from "../fixtures/gamebillet/product_hackgu.html?raw";
import offSale from "../fixtures/gamebillet/product_samurai-maiden.html?raw";

const us = GAMEBILLET_REGIONS[0];
const full1 = gamebilletPageEntry(us, "full", 1);
const hack = gamebilletDetailEntry("the-world-with-hackgu-last-recode", us);

describe("gamebillet plan", () => {
  it("is registered, US only, over the home line, and starts each sweep at page 1 by name", () => {
    expect(adapterFor("gamebillet")).toBe(gamebilletAdapter);
    expect(gamebilletAdapter.fetchStep).toBe("home_proxy");
    expect(gamebilletAdapter.listingPlan(us)).toEqual([
      {
        key: "gamebillet:us:full:p1",
        url: "https://www.gamebillet.com/allproducts?orderby=5&pagenumber=1",
      },
    ]);
    expect(gamebilletAdapter.hotListingPlan!(us)).toEqual([
      {
        key: "gamebillet:us:hot:p1",
        url: "https://www.gamebillet.com/hotdeals?orderby=5&pagenumber=1",
      },
    ]);
    expect(gamebilletPageOf("gamebillet:us:full:p361")).toEqual({
      region: "us",
      sweep: "full",
      page: 361,
    });
    expect(hack).toEqual({
      key: "gamebillet:us:product:the-world-with-hackgu-last-recode",
      url: "https://www.gamebillet.com/the-world-with-hackgu-last-recode",
    });
    expect(
      gamebilletAdapter.productIdPattern.test("ninja-gaiden-master-collection-ninja-gaiden-%CF%83"),
    ).toBe(true);
    expect(gamebilletAdapter.productIdPattern.test("../admin")).toBe(false);
  });
});

describe("gamebillet listing", () => {
  it("uses the price summary as a signal and verifies the US product before publishing a discount", () => {
    const summary = `<div class="product-price-summary">
      <span class="current-price">$37.99</span>
      <del class="previous-price">$59.99</del>
      <span class="discount-badge">-37%</span>
    </div>`;
    const card = `<div class="total-pages">1 / 361</div>
      <div class="grid-item grid-item--card clearfix">
        <a href="/example" title="Show details for Example"></a>
        ${summary}
        <a onclick="AjaxCart.addproducttocart_catalog('/addproducttocart/catalog/123/1/1');"><i></i><span>Add</span></a>
      </div>`;
    const regular = card.replace(/<del[\s\S]*?<\/span>/, "");
    expect(parseGamebilletListing(regular, us, full1).exactPriceIds).toEqual(new Set(["example"]));
    for (const ambiguous of [
      card,
      regular.replace("$37.99", "$0.00"),
      regular.replace(">Add<", ">Sold Out<"),
      regular.replace("</span>", '</span><span class="discount-badge">-?%</span>'),
      regular.replace("</span>", '</span><span class="current-price">$39.99</span>'),
    ])
      expect(parseGamebilletListing(ambiguous, us, full1).exactPriceIds?.size).toBe(0);
    expect(parseGamebilletListing(card, us, full1).offers).toMatchObject([
      { status: "priced", initialMinor: 3799, finalMinor: 3799, discountPercent: 37 },
    ]);
    expect(
      parseGamebilletListing(card.replace(">Add<", ">Sold Out<"), us, full1).offers,
    ).toMatchObject([{ status: "unavailable" }]);
    const entry = gamebilletDetailEntry("example", us);
    const detail = `<title>Example</title><div class="buy-block is-timer">
      <a id="add-to-cart-button-123">Add to cart</a>
      ${summary}
      <div class="product-activation__status">
        <span class="product-activation__indicator" aria-hidden="true">✓</span>
        <span>Activates in United States</span>
      </div>
    </div>`;
    const parse = (html: string) => parseGamebilletProduct(html, us, entry).offers;
    expect(parse(detail)).toMatchObject([
      { status: "priced", initialMinor: 5999, finalMinor: 3799 },
    ]);
    expect(parse(detail.replace("United States", "Canada"))).toMatchObject([
      { status: "unavailable" },
    ]);
    expect(parse(detail.replace("Activates in United States", ""))).toEqual([]);
    expect(parse(detail.replace('<del class="previous-price">$59.99</del>', ""))).toEqual([]);
    expect(parse(detail.replace("$37.99", "€37.99"))).toEqual([]);
    expect(parseGamebilletListing(card.replace("$37.99", "$37,99"), us, full1).offers).toEqual([]);
    expect(parse(detail.replace("$37.99", "$37,99").replace("$59.99", "$5,999.00"))).toEqual([]);
    expect(parse(detail.replace("$59.99", "$59,99"))).toEqual([]);
  });

  it("reads change signals and plans every page from the pager", () => {
    const parsed = parseGamebilletListing(listing, us, full1);
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(6);
    expect(parsed.next).toEqual([gamebilletPageEntry(us, "full", 2)]);
    expect(parsed.total).toBe(361 * 20);
    const byId = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
    expect(byId.get("the-world-with-hackgu-last-recode")).toMatchObject({
      status: "priced",
      currency: "USD",
      finalMinor: 421,
      discountPercent: 92,
      meta: {
        title: ".hack//G.U. Last Recode",
        kind: "game",
        slug: "the-world-with-hackgu-last-recode",
      },
    });
    expect(
      byId.get("modding-tool-add-on-for-geo-political-simulator-2026-edition")!.meta!.kind,
    ).toBe("dlc");
    expect(parsed.offers.filter((offer) => offer.status === "unavailable")).toHaveLength(1);
    const asPage = (page: number) =>
      listing.replace('<div class="total-pages">1 / 361', `<div class="total-pages">${page} / 361`);
    const page2 = parseGamebilletListing(asPage(2), us, gamebilletPageEntry(us, "full", 2));
    expect(page2.next).toEqual([gamebilletPageEntry(us, "full", 3)]);
    expect(page2.total).toBeUndefined();
    expect(
      parseGamebilletListing(asPage(361), us, gamebilletPageEntry(us, "full", 361)).next,
    ).toEqual([]);
    expect(() => parseGamebilletListing(listing, us, gamebilletPageEntry(us, "full", 2))).toThrow(
      "broken_gamebillet:wrong_page",
    );
    expect(parseGamebilletListing(asPage(361), us, gamebilletPageEntry(us, "full", 362))).toEqual({
      offers: [],
      rejected: [],
      next: [],
      confirmedEmpty: true,
    });
  });

  it("recognizes exact Buy Now prices off sale", () => {
    const parsed = parseGamebilletListing(listing250, us, gamebilletPageEntry(us, "full", 250));
    expect(parsed.rejected).toEqual([]);
    expect(parsed.exactPriceIds?.has("samurai-maiden")).toBe(true);
    expect(parsed.offers.find((offer) => offer.productId === "samurai-maiden")).toMatchObject({
      status: "priced",
      initialMinor: 5999,
      finalMinor: 5999,
      discountPercent: 0,
    });
    expect(parsed.next).toEqual([gamebilletPageEntry(us, "full", 251)]);
  });

  it("rejects a card label it does not know rather than read it as full price", () => {
    const parsed = parseGamebilletListing(
      listing250.replace("Sale 58%", "Save 58%"),
      us,
      gamebilletPageEntry(us, "full", 250),
    );
    expect(parsed.rejected.map((entry) => entry.reason)).toEqual(["label_Save 58%"]);
  });

  it("rejects another currency and throws on a page that is not a listing", () => {
    const euro = parseGamebilletListing(listing.replaceAll("<span>$", "<span>€"), us, full1);
    expect(euro.offers.filter((offer) => offer.status === "priced")).toEqual([]);
    expect(euro.rejected[0].reason).toMatch(/^price_€/);
    expect(() =>
      parseGamebilletListing("<html><title>Just a moment...</title></html>", us, full1),
    ).toThrow(FetchFailure);
  });

  it("reads amounts", () => {
    expect(gamebilletAmount("$37.99", "USD")).toBe(37.99);
    expect(gamebilletAmount("$1,234.56", "USD")).toBe(1234.56);
    expect(gamebilletAmount("$4.21", "USD")).toBe(4.21);
    expect(gamebilletAmount("$1,299.00", "USD")).toBe(1299);
    expect(gamebilletAmount("€4.21", "USD")).toBeNull();
  });

  it("rejects malformed USD grouping before interpreting the amount", () => {
    for (const price of ["$37,99", "$1,,234", "$,123", "$123,", "$1,23,456", "$1,2 34"]) {
      expect(gamebilletAmount(price, "USD"), price).toBeNull();
    }
  });
});

describe("gamebillet product page", () => {
  it.each(["summary", "legacy"])("requires an enabled purchase link on the %s layout", (layout) => {
    const id = 'id="add-to-cart-button-123"';
    const prices =
      layout === "summary"
        ? `<div class="product-price-summary"><span class="current-price">$37.99</span></div>
        <div class="product-activation__status"><span class="product-activation__indicator">✓</span>
        <span>Activates in United States</span></div>`
        : '<span>$37.99</span><span class="activate-product">ACTIVATES IN US</span>';
    const offers = (attributes: string) =>
      parseGamebilletProduct(
        `<title>Example</title><div class="buy-block"><a ${attributes}>Add to cart</a>${prices}</div>`,
        us,
        gamebilletDetailEntry("example", us),
      ).offers;
    expect(offers(`aria-disabled="false" ${id} class="btn" data-disabled="true"`)).toMatchObject([
      { status: "priced", finalMinor: 3799 },
    ]);
    for (const attr of [
      "disabled",
      'disabled=""',
      'aria-disabled="true"',
      "class='btn disabled'",
    ]) {
      expect(offers(`${attr} ${id}`), attr).toEqual([]);
      expect(offers(`${id} ${attr}`), attr).toEqual([]);
    }
    expect(offers(`data-${id}`)).toEqual([]);
    expect(offers(`title='example ${id}'`)).toEqual([]);
  });

  it.each(["summary", "legacy"])("ignores inert purchase markup on the %s layout", (layout) => {
    const link = '<a id="add-to-cart-button-123">Add to cart</a>';
    const purchase = layout === "legacy" ? link + "<span>$37.99</span>" : link;
    const context =
      layout === "legacy"
        ? '<span class="activate-product">ACTIVATES IN US</span>'
        : `<div class="product-price-summary"><span class="current-price">$37.99</span></div>
        <div class="product-activation__status"><span class="product-activation__indicator">✓</span>
        <span>Activates in United States</span></div>`;
    const parse = (controls: string) =>
      parseGamebilletProduct(
        `<title>Example</title><div class="buy-block">${controls}${context}</div>`,
        us,
        gamebilletDetailEntry("example", us),
      ).offers;
    for (const inert of [
      `<!-- ${purchase} -->`,
      `<template data-name="cart">${purchase}</template>`,
      `<template><template></template>${purchase}</template>`,
      `<script>const cart = '${purchase}'</script>`,
      `<textarea>${purchase}</textarea>`,
      `<div inert><div></div>${purchase}</div>`,
      `<section hidden="">${purchase}</section>`,
      purchase.replace("<a ", "<a inert "),
      `<span title='${purchase}'></span>`,
    ]) {
      expect(parse(inert), inert).toEqual([]);
      const decoy = inert.replace("<a ", "<a disabled ");
      expect(parse(decoy + purchase), inert).toMatchObject([
        { status: "priced", finalMinor: 3799 },
      ]);
    }
  });

  it.each(["summary", "legacy"])(
    "uses the visible working cart link on the %s layout",
    (layout) => {
      const control = (attrs: string, price: string) => {
        const link = `<a id="add-to-cart-button-123" ${attrs}>Add to cart</a>`;
        return (
          link +
          (layout === "summary"
            ? `<div class="product-price-summary"><span class="current-price">${price}</span></div>`
            : `<span>${price}</span>`)
        );
      };
      const activation =
        layout === "summary"
          ? `<div class="product-activation__status"><span class="product-activation__indicator">✓</span>
         <span>Activates in United States</span></div>`
          : '<span class="activate-product">ACTIVATES IN US</span>';
      const parse = (controls: string, region = activation) =>
        parseGamebilletProduct(
          `<title>Example</title><div class="buy-block">${controls}${region}</div>`,
          us,
          gamebilletDetailEntry("example", us),
        ).offers;
      const add =
        "AjaxCart.addproducttocart_details('/addproducttocart/details/123/1', '#product-details-form');";
      const active = control(`onclick="${add}return false;"`, "$37.99");
      const canada = activation.replace("United States", "Canada").replace("IN US", "IN CANADA");
      const disabled = control("disabled", "$12.34");
      for (const first of [activation, canada]) {
        expect(parse(disabled + first + active, canada)).toMatchObject([{ status: "unavailable" }]);
        expect(parse(disabled + first + active, activation)).toMatchObject([
          { status: "priced", finalMinor: 3799 },
        ]);
      }
      expect(parse(disabled + activation + active, "")).toEqual([]);
      expect(parse(active + disabled, activation)).toEqual([]);
      expect(parse(active + activation + disabled, canada)).toMatchObject([
        { status: "priced", finalMinor: 3799 },
      ]);
      expect(parse(active, activation + canada)).toEqual([]);
      expect(parse(active, canada + activation)).toEqual([]);
      for (const decoy of [
        control('style="display: none"', "$12.34"),
        control("style='visibility: hidden !important'", "$12.34"),
        `<div style="color: red; DISPLAY: NONE !important;">${control("", "$12.34")}</div>`,
        control(`onclick="return false; ${add}"`, "$12.34"),
        control('onclick="return false;"', "$12.34"),
        control(`onclick="${add.replace("/123/", "/456/")}"`, "$12.34"),
        control('onclick="if (false) AjaxCart.addproducttocart_details(this);"', "$12.34"),
        control("disabled", "$12.34"),
        `<template>${control("", "$12.34")}</template>`,
      ]) {
        expect(parse(decoy), decoy).toEqual([]);
        expect(parse(decoy + active), decoy).toMatchObject([
          { status: "priced", finalMinor: 3799 },
        ]);
      }
    },
  );

  it.each(["summary", "legacy"])("keeps offers separate on the %s layout", (layout) => {
    const link = '<a id="add-to-cart-button-123">Add to cart</a>';
    const price =
      layout === "legacy"
        ? "<span>$37.99</span><del>$59.99</del>"
        : `<div class="product-price-summary"><span class="current-price">$37.99</span>
         <del class="previous-price">$59.99</del><span class="discount-badge">-37%</span></div>`;
    const region =
      layout === "legacy"
        ? '<span class="activate-product">ACTIVATES IN US</span>'
        : `<div class="product-activation__status"><span class="product-activation__indicator">✓</span>
         <span>Activates in United States</span></div>`;
    const canada = region.replace("United States", "Canada").replace("IN US", "IN CANADA");
    const timer = "<script>ConvertUTCTimeToLocalTime('12/03/2026 18:00:00 UTC')</script>";
    const result = (offers: string, after = "") =>
      parseGamebilletProduct(
        `<title>Example</title><div class="buy-block">${offers}</div>${after}`,
        us,
        hack,
      );
    const parse = (offers: string, after = "") => result(offers, after).offers;
    const second = link.replace("123", "456");
    const valid = link + price + region;
    const expected = [{ status: "priced", initialMinor: 5999, finalMinor: 3799, saleEndsAt: null }];
    expect(parse(valid)).toMatchObject(expected);
    expect(parse(valid.replace("$37.99", "$59.98"))).toMatchObject([
      { status: "priced", initialMinor: 5999, finalMinor: 5998, discountPercent: 1 },
    ]);
    expect(parse(valid.replace("$37.99", "$59.99"))).toMatchObject([
      { status: "priced", initialMinor: 5999, finalMinor: 5999, discountPercent: 0 },
    ]);
    expect(result(valid.replace("$37.99", "$60.00"))).toMatchObject({
      offers: [],
      rejected: [{ reason: "inconsistent_discount" }],
    });
    const marker = '<span class="countdown-timer"></span>';
    const timed = [{ ...expected[0], saleEndsAt: Date.parse("2026-12-03T18:00:00Z") }];
    expect(parse(marker + timer + valid)).toMatchObject(timed);
    expect(parse(valid + marker + timer)).toMatchObject(timed);
    expect(parse(marker + valid, timer)).toMatchObject(timed);
    for (const unreadable of [
      "",
      timer.replace("18:00", "25:00"),
      timer.replace("<script>", '<script type="application/json">'),
      `<template>${timer}</template>`,
      `<script>const text = "ConvertUTCTimeToLocalTime('12/03/2026 18:00:00 UTC')"</script>`,
    ]) {
      expect(parse(marker + unreadable + valid)).toEqual([]);
      expect(parse(valid + marker + unreadable)).toEqual([]);
    }
    expect(parse(marker + valid, "<script>unrelated()</script>" + timer)).toEqual([]);
    expect(parse(timer + valid + marker)).toEqual([]);
    expect(parse(timer.replace("18:00", "21:00") + valid + marker + timer)).toMatchObject(timed);
    expect(parse(timer + valid)).toMatchObject(expected);
    expect(parse(valid, timer)).toMatchObject(expected);
    const template = `<template>${second}</template>`;
    for (const inert of [
      template,
      `<div hidden>${template}</div>`,
      `<section inert><template>${template}${second}</template></section>`,
    ]) {
      expect(parse(link + price + inert + region)).toMatchObject(expected);
    }
    expect(parse(link + price + `<div hidden>${template}${second}</div>` + region)).toEqual([]);
    for (const hidden of [
      second.replace("<a ", "<a disabled "),
      second.replace("<a ", '<a aria-disabled="true" '),
      second.replace("<a ", "<a hidden "),
      second.replace("<a ", '<a style="display:none" '),
      `<div inert>${second}</div>`,
    ]) {
      const other = hidden + price.replace("$37.99", "$12.34");
      expect(parse(link + price + other + region)).toEqual([]);
      expect(parse(link + region + other)).toEqual([]);
      expect(parse(other + region)).toEqual([]);
      expect(parse(valid + other + canada)).toMatchObject(expected);
      expect(parse(marker + timer + valid + other + canada)).toMatchObject(timed);
      expect(parse(marker + valid + other + canada + timer)).toEqual([]);
      expect(parse(marker + timer.replace("18:00", "25:00") + valid + other + canada)).toEqual([]);
      expect(parse(marker + timer + other + canada + valid)).toMatchObject(expected);
      expect(parse(valid + other + timer)).toMatchObject(expected);
      expect(parse(valid + marker + other + timer)).toEqual([]);
      expect(parse(other + marker + timer + valid)).toMatchObject(expected);
      expect(parse(valid + other, timer)).toMatchObject(expected);
      expect(parse(valid + timer + other + canada)).toMatchObject([
        { saleEndsAt: Date.parse("2026-12-03T18:00:00Z") },
      ]);
    }
    const hiddenOffer = `<div hidden>${second}${price}${canada}</div>`;
    expect(parse(marker + timer + valid + hiddenOffer)).toMatchObject(timed);
    expect(parse(marker + valid + hiddenOffer, timer)).toEqual([]);
  });

  it("only uses unambiguous page-wide legacy activation before the buy block", () => {
    const usRegion = '<span class="activate-product">ACTIVATES IN US</span>';
    const canada = usRegion.replace("IN US", "IN CANADA");
    const buy =
      '<div class="buy-block"><a id="add-to-cart-button-123">Add to cart</a><span>$37.99</span></div>';
    const parse = (body: string) =>
      parseGamebilletProduct("<title>Example</title>" + body, us, hack).offers;
    expect(parse(usRegion + buy)).toMatchObject([{ status: "priced", finalMinor: 3799 }]);
    expect(parse(usRegion + canada + buy)).toEqual([]);
    expect(parse(usRegion + buy.replace("</div>", canada + "</div>"))).toEqual([]);
    expect(parse(buy + '<div class="buy-block">' + usRegion + "</div>")).toEqual([]);
  });

  it("rejects a disabled product even when its label still says Add to cart", () => {
    const disabled = soldOut.replace("Sold Out", "Add to cart");
    expect(parseGamebilletProduct(disabled, us, hack).offers).toEqual([]);
  });

  it("reads the countdown script whatever its attributes, and rejects a countdown it cannot read", () => {
    const typed = parseGamebilletProduct(
      product.replace(
        "<script> ConvertUTCTimeToLocalTime(",
        '<script type="text/javascript"> ConvertUTCTimeToLocalTime(',
      ),
      us,
      hack,
    );
    expect(typed.offers[0]).toMatchObject({ saleEndsAt: Date.parse("2026-12-03T18:00:00Z") });
    const upper = product.replace("<script>", "<SCRIPT>").replace("</script>", "</SCRIPT \n>");
    expect(parseGamebilletProduct(upper, us, hack).offers[0]).toMatchObject({
      saleEndsAt: Date.parse("2026-12-03T18:00:00Z"),
    });
    const scriptLike = product
      .replace("<script>", "<script-template>")
      .replace("</script>", "</script-template>");
    expect(parseGamebilletProduct(scriptLike, us, hack).rejected[0].reason).toBe(
      "countdown without a readable end",
    );
    const unreadable = parseGamebilletProduct(
      product.replace(
        "ConvertUTCTimeToLocalTime('12/03/2026",
        "ConvertUTCTimeToLocalTime('2026-12-03",
      ),
      us,
      hack,
    );
    expect(unreadable.rejected[0].reason).toBe("countdown without a readable end");
  });

  it("writes the regular price and the countdown's UTC end, ignoring other products' prices", () => {
    expect(parseGamebilletProduct(product, us, hack)).toEqual({
      offers: [
        {
          productId: "the-world-with-hackgu-last-recode",
          status: "priced",
          currency: "USD",
          initialMinor: 4999,
          finalMinor: 421,
          discountPercent: 92,
          saleEndsAt: Date.parse("2026-12-03T18:00:00Z"),
          meta: {
            title: ".hack//G.U. Last Recode",
            kind: "game",
            slug: "the-world-with-hackgu-last-recode",
          },
        },
      ],
      rejected: [],
    });
    expect(gamebilletSaleEnd("ConvertUTCTimeToLocalTime('02/30/2026 18:00:00 UTC')")).toBeNull();
  });

  it.each(["24:00:00", "18:75:00", "18:00:60"])(
    "rejects the out-of-range countdown time %s",
    (time) => {
      const invalid = product.replace("12/03/2026 18:00:00 UTC", `12/03/2026 ${time} UTC`);
      expect(parseGamebilletProduct(invalid, us, hack)).toEqual({
        offers: [],
        rejected: [
          {
            productId: "the-world-with-hackgu-last-recode",
            reason: "countdown without a readable end",
          },
        ],
      });
    },
  );

  it("reads a product off sale, a sold-out one, and rejects an untimed discount with no regular price", () => {
    const entry = (slug: string) => gamebilletDetailEntry(slug, us);
    expect(parseGamebilletProduct(offSale, us, entry("samurai-maiden")).offers).toEqual([
      expect.objectContaining({
        status: "priced",
        initialMinor: 5999,
        finalMinor: 5999,
        discountPercent: 0,
        saleEndsAt: null,
      }),
    ]);
    expect(
      parseGamebilletProduct(soldOut, us, entry("007-first-light-deluxe-edition")).offers,
    ).toEqual([
      expect.objectContaining({
        productId: "007-first-light-deluxe-edition",
        status: "unavailable",
      }),
    ]);
    expect(parseGamebilletProduct(untimed, us, entry("esports-manager-2026"))).toEqual({
      offers: [],
      rejected: [{ productId: "esports-manager-2026", reason: "discount without a regular price" }],
    });
  });

  it("records a product that does not activate in the US as unavailable", () => {
    const eu = product.replace("ACTIVATES IN US", "ACTIVATES IN EU");
    expect(parseGamebilletProduct(eu, us, hack).offers[0]).toMatchObject({ status: "unavailable" });
  });

  it("rejects a discount without a regular price and a page without prices", () => {
    const noWas = product.replace(/<del class="buy-timer-sale">[^<]*<\/del>/, "");
    expect(parseGamebilletProduct(noWas, us, hack).rejected[0].reason).toBe(
      "discount without a regular price",
    );
    expect(
      parseGamebilletProduct("<html><title>X</title></html>", us, hack).rejected[0].reason,
    ).toBe("no buy block");
  });
});

describe("gamebillet classify and canary", () => {
  const response = (status: number, body = "") => ({ status, body, location: null });
  it("tells pages, gone products and blocks apart", () => {
    expect(classifyGamebillet(response(200, listing))).toBe("ok");
    expect(classifyGamebillet(response(200, product))).toBe("ok");
    expect(classifyGamebillet(response(200, "<html><title>Just a moment...</title></html>"))).toBe(
      "blocked",
    );
    expect(classifyGamebillet(response(404))).toBe("empty");
    expect(classifyGamebillet(response(429))).toBe("blocked");
  });

  const reader = (pages: Record<string, string | null>) => async (entry: PlanEntry) => {
    const body = pages[entry.key];
    if (body === undefined) throw new Error(`unexpected read ${entry.key}`);
    if (body === null) throw new FetchFailure(`canary_empty_${entry.key}`, false);
    return body;
  };

  it("validates a discounted product page against its card, skipping gone products", async () => {
    const hot1 = gamebilletPageEntry(us, "hot", 1);
    const discounted = parseGamebilletListing(hotdeals, us, hot1).offers.filter(
      (offer) => offer.status === "priced" && offer.discountPercent > 0,
    );
    const pages: Record<string, string | null> = { [hot1.key]: hotdeals, [full1.key]: listing };
    for (const offer of discounted) pages[gamebilletDetailEntry(offer.productId, us).key] = null;
    pages[hack.key] = product;
    const index = discounted.findIndex(
      (offer) => offer.productId === "the-world-with-hackgu-last-recode",
    );
    const slot = (index - 1 + discounted.length) % discounted.length;
    const result = await gamebilletCanary(reader(pages), slot * 6 * 3_600_000);
    // Fixture pages hold 6 cards; live pages hold 20.
    expect(result.failures).toEqual([
      "only 5 discounted cards on hot deals page 1",
      "only 5 priced cards on listing page 1",
    ]);
    expect(result.storeCalls).toBe(4);
  });
});
