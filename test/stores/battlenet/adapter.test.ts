import { assert, describe, expect, it } from "vitest";
import { adapterFor } from "../../../src/prices/engine";
import type { PlanEntry, Region } from "../../../src/prices/types";
import {
  BNET_CANARY_FAMILY,
  BNET_CANARY_HOME,
  bnetAdapter,
  bnetCanary,
} from "../../../src/stores/battlenet/adapter";
import { familyRequest, productRequest } from "../../../src/stores/battlenet/plan";
import familyTw from "../../fixtures/battlenet/family-diablo-iv.tw.rsc?raw";
import familyUs from "../../fixtures/battlenet/family-diablo-iv.us.rsc?raw";
import home from "../../fixtures/battlenet/home.us.rsc?raw";
import platinum from "../../fixtures/battlenet/product-diablo-iv-platinum.us.rsc?raw";

const region = (code: string): Region => bnetAdapter.regions.find((r) => r.code === code)!;
const entry = (r: { key: string; url: string }): PlanEntry => ({ key: r.key, url: r.url });

describe("bnetAdapter (GAME-PRICE-CORE ListingAdapter)", () => {
  it("runs on the home line and starts each sweep at the shop home as a plain browser GET", () => {
    expect(bnetAdapter).toMatchObject({
      fetchStep: "home_proxy",
      route: "scrape",
      apiSellable: true,
    });
    const [home] = bnetAdapter.listingPlan(region("eu"));
    expect(home.url).toBe("https://eu.shop.battle.net/en-gb");
    expect(home.init).toBeUndefined();
  });

  it("keeps the registered hourly sweep on each region's shop through family discovery", () => {
    const adapter = adapterFor("battlenet");
    assert(adapter?.mode === "listing");
    expect(adapter.sweepEveryMs).toBe(3_600_000);

    const navigation = '0:[{"destination":"/family/diablo-iv"}]\n';
    const routes = adapter.regions.flatMap((region) =>
      adapter.listingPlan(region).map((page) => {
        const { next } = adapter.parseListing(navigation, region, page);
        return { code: region.code, home: page.url, families: next?.map((entry) => entry.url) };
      }),
    );
    expect(routes.sort((a, b) => a.code.localeCompare(b.code))).toEqual(
      [
        ["eu", "https://eu.shop.battle.net/en-gb"],
        ["kr", "https://kr.shop.battle.net/ko-kr"],
        ["tw", "https://tw.shop.battle.net/zh-tw"],
        ["us", "https://us.shop.battle.net/en-us"],
      ].map(([code, home]) => ({ code, home, families: [`${home}/family/diablo-iv`] })),
    );
  });

  it("expands the home page into family pages", () => {
    const [plan] = bnetAdapter.listingPlan(region("us"));
    const res = bnetAdapter.parseListing(home, region("us"), plan);
    expect(res.offers).toHaveLength(0);
    expect(res.next?.length).toBeGreaterThan(10);
    expect(
      res.next?.every((e) => e.url.startsWith("https://us.shop.battle.net/en-us/family/")),
    ).toBe(true);
  });

  it("maps family cards to priced core offers in the region currency", () => {
    const res = bnetAdapter.parseListing(
      familyUs,
      region("us"),
      entry(familyRequest("US", "diablo-iv")),
    );
    expect(res.offers.length).toBeGreaterThan(0);
    for (const o of res.offers) {
      if (o.status !== "priced") continue;
      expect(o.currency).toBe("USD");
      expect(o.finalMinor).toBeLessThanOrEqual(o.initialMinor);
    }
  });

  it("stores TWD in ISO minor units", () => {
    const res = bnetAdapter.parseListing(
      familyTw,
      region("tw"),
      entry(familyRequest("TW", "diablo-iv")),
    );
    const priced = res.offers.filter((o) => o.status === "priced");
    expect(priced.length).toBeGreaterThan(0);
    for (const o of priced) if (o.status === "priced") expect(o.finalMinor % 100).toBe(0);
  });

  it("rejects a currency that does not match the region", () => {
    const res = bnetAdapter.parseListing(
      familyUs,
      region("eu"),
      entry(familyRequest("US", "diablo-iv")),
    );
    expect(res.offers).toHaveLength(0);
    expect(res.rejected.length).toBeGreaterThan(0);
  });

  it("reads each purchase option of a multi-product card from its product page", () => {
    const req = productRequest("US", "diablo-iv", "diablo-iv-platinum");
    const res = bnetAdapter.parseListing(platinum, region("us"), entry(req));
    expect(res.offers.length).toBeGreaterThan(1);
    expect(res.offers.every((o) => o.meta?.kind === "currency")).toBe(true);
  });

  it("classifies blocks, the anonymous SSO redirect and challenges", () => {
    const c = bnetAdapter.classify!;
    expect(c({ status: 429, location: null, body: "" })).toBe("blocked");
    expect(
      c({
        status: 302,
        location: "https://oauth.battle.net/oauth/authorize?optLogin=true",
        body: "",
      }),
    ).toBe("empty");
    expect(c({ status: 302, location: "https://account.battle.net/login", body: "" })).toBe(
      "blocked",
    );
    expect(c({ status: 200, location: null, body: "<title>Just a moment...</title>" })).toBe(
      "blocked",
    );
    expect(c({ status: 200, location: null, body: familyUs })).toBe("ok");
  });
});

describe("bnetCanary", () => {
  const reader = (pages: Record<string, string>) => async (e: PlanEntry) => {
    const body = pages[e.key];
    if (body === undefined) throw new Error(`unexpected read ${e.key}`);
    return body;
  };

  it("passes on the live-recorded home and Diablo IV pages in two calls", async () => {
    const result = await bnetCanary(
      reader({ [BNET_CANARY_HOME.key]: home, [BNET_CANARY_FAMILY.key]: familyUs }),
    );
    expect(result.failures).toEqual([]);
    expect(result.storeCalls).toBe(2);
    expect(result.productsChecked).toBeGreaterThanOrEqual(3);
  });

  it("fails when the home page lists no families", async () => {
    const result = await bnetCanary(
      reader({ [BNET_CANARY_HOME.key]: "", [BNET_CANARY_FAMILY.key]: familyUs }),
    );
    expect(result.failures).toEqual(["only 0 game families on the US shop home"]);
  });

  it("is registered with an hourly sweep", () => {
    expect(bnetAdapter.sweepEveryMs).toBe(3_600_000);
  });
});

describe("bnetAdapter product ids and URLs", () => {
  it("accepts Blizzard's numeric product ids only", () => {
    expect(bnetAdapter.productIdPattern.test("1971190")).toBe(true);
    for (const id of ["", "abc", "1971190x", "../1"])
      expect(bnetAdapter.productIdPattern.test(id)).toBe(false);
  });

  it("reports the product slug and links the store's product page", () => {
    const res = bnetAdapter.parseListing(
      familyUs,
      region("us"),
      entry(familyRequest("US", "diablo-iv")),
    );
    const withSlug = res.offers.find((o) => o.meta?.slug);
    expect(withSlug).toBeDefined();
    const url = bnetAdapter.productUrl(withSlug!.productId, "us", withSlug!.meta!.slug);
    expect(url).toBe(
      `https://us.shop.battle.net/en-us/product/${withSlug!.meta!.slug}?p=${withSlug!.productId}`,
    );
    expect(bnetAdapter.productUrl("1971190", "eu")).toBe("https://eu.shop.battle.net/en-gb");
  });
});

describe("bnetAdapter hardening", () => {
  const card = (extra: Record<string, unknown>) =>
    `0:${JSON.stringify([{ slug: "test-game", title: "Test Game", productIds: [123], destination: "/product/test-game", price: { currency: "USD", raw: 19.99, ...extra } }])}\n`;
  const famEntry = () => entry(familyRequest("US", "diablo-iv"));

  it("parses a valid card", () => {
    const res = bnetAdapter.parseListing(card({}), region("us"), famEntry());
    expect(res.offers).toMatchObject([{ productId: "123", status: "priced", finalMinor: 1999 }]);
  });

  it("drops negative, fractional-cent and unbounded amounts", () => {
    for (const raw of [-5, 19.999, 1e15, Number.NaN]) {
      expect(bnetAdapter.parseListing(card({ raw }), region("us"), famEntry()).offers).toEqual([]);
    }
  });

  it("ignores an implausible sale end instead of throwing", () => {
    const res = bnetAdapter.parseListing(
      card({ discountPercentage: 50, fullAmount: "$$39.99" }).replace(
        '"slug"',
        '"expiresAtMs":1e300,"slug"',
      ),
      region("us"),
      famEntry(),
    );
    expect(res.offers[0]).toMatchObject({ status: "priced", finalMinor: 1999, initialMinor: 3999 });
    expect(res.offers[0].status === "priced" && res.offers[0].saleEndsAt).toBeUndefined();
  });

  it("never builds follow-up URLs from malformed slugs", () => {
    const body = `0:${JSON.stringify([{ destination: "/family/../../evil" }, { destination: "/family/ok-game" }])}\n`;
    const res = bnetAdapter.parseListing(
      body,
      region("us"),
      bnetAdapter.listingPlan(region("us"))[0],
    );
    expect(res.next?.map((e) => e.url)).toEqual([
      "https://us.shop.battle.net/en-us/family/ok-game",
    ]);
  });

  it("treats a delisted product page (404) as empty, not a block", () => {
    expect(bnetAdapter.classify!({ status: 404, location: null, body: "" })).toBe("empty");
    expect(bnetAdapter.classify!({ status: 500, location: null, body: "" })).toBe("blocked");
  });

  it("treats a removed page (410) as empty and the shop home as ok", () => {
    expect(bnetAdapter.classify!({ status: 410, location: null, body: "" })).toBe("empty");
    expect(bnetAdapter.classify!({ status: 200, location: null, body: home })).toBe("ok");
  });

  it("reports a malformed real-money amount as a reject, not a silent drop", () => {
    const res = bnetAdapter.parseListing(card({ raw: "19.99" }), region("us"), famEntry());
    expect(res.offers).toEqual([]);
    expect(res.rejected).toMatchObject([{ productId: "123" }]);
  });

  it("keeps a 100% promotion as a priced offer at zero", () => {
    const res = bnetAdapter.parseListing(
      card({ raw: 0, discountPercentage: 100, fullAmount: "$$19.99" }),
      region("us"),
      famEntry(),
    );
    expect(res.offers).toMatchObject([
      { status: "priced", finalMinor: 0, initialMinor: 1999, discountPercent: 100 },
    ]);
  });

  it("takes the Buy Now price over Gift in either order, and rejects disagreeing Buy Now options", () => {
    const item = (action: string, raw: number) => ({
      id: `browsing.product-page.button.${action}`,
      productId: 123,
      name: "Test Game",
      price: { currency: "USD", raw, fullAmount: `$$${raw.toFixed(2)}` },
    });
    const product = entry(productRequest("US", "test-family", "test-game"));
    const parse = (items: unknown[]) =>
      bnetAdapter.parseListing(`0:${JSON.stringify(items)}\n`, region("us"), product);
    for (const items of [
      [item("buy", 4.99), item("gift", 1.99)],
      [item("gift", 1.99), item("buy", 4.99)],
    ]) {
      expect(parse(items).offers).toMatchObject([{ productId: "123", finalMinor: 499 }]);
    }
    const conflict = parse([item("buy", 4.99), item("buy", 3.99)]);
    expect(conflict.offers).toEqual([]);
    expect(conflict.rejected).toEqual([{ productId: "123", reason: "conflicting_prices" }]);
  });

  it("rejects a shown price that contradicts raw instead of storing it as free", () => {
    for (const price of [
      { currency: "USD", raw: 0, fullAmount: "$$89.99" },
      {
        currency: "USD",
        raw: 19.99,
        fullAmount: "$$39.99",
        discountAmount: "$$24.99",
        discountPercentage: 50,
      },
      { currency: "USD", raw: 19.99, fullAmount: "$$10 20" },
    ]) {
      const res = bnetAdapter.parseListing(card(price), region("us"), famEntry());
      expect(res.offers, JSON.stringify(price)).toEqual([]);
      expect(res.rejected).toMatchObject([{ productId: "123" }]);
    }
  });

  it("rejects a card whose amount is missing, and lets a valid duplicate win over a malformed one", () => {
    const missing = `0:${JSON.stringify([{ slug: "test-game", title: "Test Game", productIds: [123], price: { currency: "USD" } }])}\n`;
    expect(bnetAdapter.parseListing(missing, region("us"), famEntry()).rejected).toMatchObject([
      { productId: "123" },
    ]);
    const bad = {
      slug: "test-game",
      title: "Test Game",
      productIds: [123],
      price: { currency: "USD", raw: "x" },
    };
    const good = {
      slug: "test-game",
      title: "Test Game",
      productIds: [123],
      price: { currency: "USD", raw: 19.99 },
    };
    for (const items of [
      [bad, good],
      [good, bad],
    ]) {
      const res = bnetAdapter.parseListing(
        `0:${JSON.stringify(items)}\n`,
        region("us"),
        famEntry(),
      );
      expect(res.offers).toMatchObject([{ productId: "123", finalMinor: 1999 }]);
    }
  });

  it("skips malformed product ids without throwing", () => {
    for (const id of [{ toString: null }, "12a", -1, 1.5, 2 ** 60]) {
      const body = `0:${JSON.stringify([{ slug: "test-game", title: "Test Game", productIds: [id], price: { currency: "USD", raw: 19.99 } }])}\n`;
      expect(() => bnetAdapter.parseListing(body, region("us"), famEntry())).not.toThrow();
      expect(bnetAdapter.parseListing(body, region("us"), famEntry()).offers).toEqual([]);
    }
  });

  it("forgives float error but not a fraction of a cent, even near the maximum", () => {
    for (const raw of [10000000.005, 99999999.995])
      expect(bnetAdapter.parseListing(card({ raw }), region("us"), famEntry()).offers).toEqual([]);
    expect(
      bnetAdapter.parseListing(card({ raw: 99999999.99 }), region("us"), famEntry()).offers,
    ).toMatchObject([{ finalMinor: 9999999999 }]);
  });

  it("classifies from decoded flight data: an HTML page with prices is ok even if it mentions a captcha", () => {
    const flight = `0:${JSON.stringify([{ slug: "test-game", title: "Test Game", productIds: [123], price: { currency: "USD", raw: 19.99 } }])}\n`;
    const html = `<html><head><!-- captcha integration --></head><body><script>self.__next_f.push([1,${JSON.stringify(flight)}])</script></body></html>`;
    expect(bnetAdapter.classify!({ status: 200, location: null, body: html })).toBe("ok");
    expect(bnetAdapter.parseListing(html, region("us"), famEntry()).offers).toHaveLength(1);
    expect(
      bnetAdapter.classify!({
        status: 200,
        location: null,
        body: "<html><title>Just a moment...</title><div id=cf-challenge></div></html>",
      }),
    ).toBe("blocked");
  });

  it("needs a stated percentage to put an offer on sale; empty or zero discount fields are no evidence", () => {
    for (const price of [
      { currency: "USD", raw: 0, fullAmount: "$$89.99", rawDiscountAmount: 0 },
      { currency: "USD", raw: 0, fullAmount: "$$89.99", discountAmount: "" },
      {
        currency: "USD",
        raw: 0,
        fullAmount: "$$89.99",
        discountAmount: null,
        rawDiscountAmount: null,
      },
      {
        currency: "USD",
        raw: 19.99,
        fullAmount: "$$39.99",
        rawDiscountAmount: 5,
        discountPercentage: 50,
      },
      { currency: "USD", raw: 0, discountPercentage: 100 },
    ]) {
      const res = bnetAdapter.parseListing(card(price), region("us"), famEntry());
      expect(res.offers, JSON.stringify(price)).toEqual([]);
      expect(res.rejected).toMatchObject([{ productId: "123" }]);
    }
    expect(
      bnetAdapter.parseListing(
        card({ raw: 19.99, fullAmount: "$$39.99", rawDiscountAmount: 20, discountPercentage: 50 }),
        region("us"),
        famEntry(),
      ).offers,
    ).toMatchObject([{ finalMinor: 1999, initialMinor: 3999 }]);
  });

  it("never prices an id from Gift when its Buy Now option is malformed", () => {
    const product = entry(productRequest("US", "test-family", "test-game"));
    const items = [
      {
        id: "browsing.product-page.button.buy",
        productId: 123,
        name: "Test Game",
        price: { currency: "USD", raw: "19.99", fullAmount: "$$19.99" },
      },
      {
        id: "browsing.product-page.button.gift",
        productId: 123,
        name: "Test Game",
        price: { currency: "USD", raw: 29.99, fullAmount: "$$29.99" },
      },
    ];
    for (const order of [items, [...items].reverse()]) {
      const res = bnetAdapter.parseListing(`0:${JSON.stringify(order)}\n`, region("us"), product);
      expect(res.offers).toEqual([]);
      expect(res.rejected).toEqual([{ productId: "123", reason: "invalid_amount" }]);
    }
  });

  it("reads each WoW subscription term's billed total from its term object (live shape, 2026-12-03)", () => {
    const term = (id: number, name: string, full: string, raw: number, pct: number | null) => ({
      id,
      subscriptionId: 65902,
      name,
      buttonSection: {
        buttons: [{ id: "browsing.product-page.button.buy", productId: id, price: null }],
      },
      priceInfo: {
        description: null,
        price: {
          currency: "USD",
          fullAmount: full,
          discountAmount: pct ? `$$${raw.toFixed(2)}` : null,
          raw,
          discountPercentage: pct,
        },
      },
    });
    const terms = [
      term(1914324, "Subscription - 12-Month", "$$179.88", 155.88, 13.34),
      term(1914315, "Subscription - 6-Month", "$$89.94", 77.94, 13.34),
      term(2091255, "Subscription - 6-Month Special Offer", "$$44.97", 41.97, 6.67),
      term(2080506, "Subscription - 1-Month", "$$14.99", 14.99, null),
    ];
    const body = `0:${JSON.stringify({ preloadedState: { product: { selectedProduct: terms[0], products: terms } } })}\n`;
    const res = bnetAdapter.parseListing(
      body,
      region("us"),
      entry(productRequest("US", "world-of-warcraft", "world-of-warcraft-subscription")),
    );
    expect(res.rejected).toEqual([]);
    expect(
      Object.fromEntries(
        res.offers.map((o) => [
          o.productId,
          o.status === "priced" ? [o.initialMinor, o.finalMinor] : null,
        ]),
      ),
    ).toEqual({
      "1914324": [17988, 15588],
      "1914315": [8994, 7794],
      "2091255": [4497, 4197],
      "2080506": [1499, 1499],
    });
  });

  it("links the shop home for a malformed slug", () => {
    expect(bnetAdapter.productUrl("123", "us", "../evil")).toBe("https://us.shop.battle.net/en-us");
    expect(bnetAdapter.productUrl("123", "us", "a?b=c")).toBe("https://us.shop.battle.net/en-us");
  });

  it("allows only the measured anonymous SSO probes", () => {
    const c = (location: string) => bnetAdapter.classify!({ status: 302, location, body: "" });
    expect(c("https://us.shop.battle.net/api/auth/login?optLogin=true")).toBe("empty");
    expect(c("https://oauth.battle.net/authorize?optLogin=true")).toBe("empty");
    for (const bad of [
      "https://oauth.battle.net.evil.example/oauth/authorize?optLogin=true",
      "https://evil.example/oauth/authorize?optLogin=true",
      "https://oauth.battle.net/oauth/authorize?optLogin=false",
      "https://oauth.battle.net/oauth/authorize",
      "https://xx.shop.battle.net/api/auth/login?optLogin=true",
    ])
      expect(c(bad)).toBe("blocked");
  });
});
