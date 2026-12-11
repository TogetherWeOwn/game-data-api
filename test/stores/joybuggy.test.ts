import { describe, expect, it } from "vitest";
import { isStoreLinkedProvider } from "../../src/catalog/model";
import { adapterFor } from "../../src/prices/engine";
import { readEntry } from "../../src/prices/listing";
import { FetchFailure, type PlanEntry, type PricedOffer } from "../../src/prices/types";
import { joyBuggyAdapter, joyBuggyCanary } from "../../src/stores/joybuggy/adapter";
import {
  classifyJoyBuggy,
  parseJoyBuggyListing,
  parseJoyBuggyPage,
} from "../../src/stores/joybuggy/parse";
import {
  JOYBUGGY_REGIONS,
  joyBuggyPageEntry,
  joyBuggyProductUrl,
} from "../../src/stores/joybuggy/plan";
import detail from "../fixtures/joybuggy/detail_probe.json";
import page1 from "../fixtures/joybuggy/page1.json";

const [us] = JOYBUGGY_REGIONS;
const body = (fixture: unknown) => JSON.stringify(fixture);
const row = (fields: Record<string, unknown>) => ({
  _id: "6a752191fed33f4e18c89a44",
  productId: "6a75218efed33f4e18c89a43",
  title: "3SwitcheD",
  slug: "3switched",
  editionName: null,
  region: "GLBL",
  gn_stock: 1,
  price: 9.99,
  salePrice: 2.0,
  saleEndDate: "2026-12-04T23:59:59",
  isSaleActive: true,
  isActive: true,
  ...fields,
});

describe("JoyBuggy plan", () => {
  it("pages the catalog with skip and limit", () => {
    expect(joyBuggyPageEntry(us, 3)).toEqual({
      key: "joybuggy:us:page:3",
      url: "https://joybuggy.com/api/v1/product/products?skip=400&limit=200",
    });
    expect(adapterFor("joybuggy")?.regions).toEqual([{ code: "us", currency: "USD" }]);
    expect(isStoreLinkedProvider("joybuggy")).toBe(true);
  });

  it("links the product page by slug, else the store", () => {
    expect(joyBuggyProductUrl("6a75218efed33f4e18c89a43", "us", "a.i.l.a")).toBe(
      "https://joybuggy.com/a.i.l.a",
    );
    expect(joyBuggyProductUrl("6a75218efed33f4e18c89a43", "us", "../x")).toBe(
      "https://joybuggy.com/",
    );
    expect(joyBuggyProductUrl("6a75218efed33f4e18c89a43", "us")).toBe("https://joybuggy.com/");
  });
});

describe("JoyBuggy parse", () => {
  it("prices a live page in USD with sales and no rejects", () => {
    const parsed = parseJoyBuggyPage(body(page1), us);
    expect(parsed.count).toBe(200);
    expect(parsed.rejected).toEqual([]);
    const priced = parsed.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
    expect(priced).toHaveLength(131);
    expect(parsed.offers.filter((offer) => offer.status === "unavailable")).toHaveLength(69);
    expect(priced.some((offer) => offer.finalMinor < offer.initialMinor)).toBe(true);
  });

  it("reads the sale price only while the sale is active, without a sale end", () => {
    const [onSale, scheduled] = parseJoyBuggyPage(
      body([
        row({}),
        row({
          productId: "6a754be11f4c8a60550ec67e",
          title: "007 First Light Deluxe Edition",
          slug: "007-first-light",
          salePrice: null,
          isSaleActive: false,
        }),
      ]),
      us,
    ).offers;
    expect(onSale).toEqual({
      productId: "6a75218efed33f4e18c89a43",
      status: "priced",
      currency: "USD",
      initialMinor: 999,
      finalMinor: 200,
      discountPercent: 80,
      meta: { title: "3SwitcheD", kind: "game", slug: "3switched" },
    });
    expect(scheduled).toMatchObject({
      initialMinor: 999,
      finalMinor: 999,
      meta: { kind: "edition", edition: "Deluxe Edition" },
    });
  });

  it("marks out-of-stock and non-US keys unavailable", () => {
    const parsed = parseJoyBuggyPage(
      body([
        row({ gn_stock: 0 }),
        row({ productId: "6a75218efed33f4e18c89a46", region: "EU (Apr 2024)" }),
        row({ productId: "6a75218efed33f4e18c89a47", region: "ROW (2024)" }),
        row({ productId: "6a75218efed33f4e18c89a48", region: "WW (JUN 2024)" }),
        row({ productId: "6a75218efed33f4e18c89a49", region: null }),
      ]),
      us,
    );
    expect(parsed.offers.map((offer) => offer.status)).toEqual([
      "unavailable",
      "unavailable",
      "unavailable",
      "priced",
      "unavailable",
    ]);
  });

  it("marks inactive products and rejects bad rows", () => {
    const parsed = parseJoyBuggyPage(
      body([
        row({ isActive: false }),
        row({ productId: "6a75218efed33f4e18c89a44", price: 0 }),
        row({ productId: "6a75218efed33f4e18c89a45", salePrice: 12 }),
        row({ productId: "nope" }),
        row({}),
      ]),
      us,
    );
    expect(parsed.offers.map((offer) => offer.status)).toEqual(["unavailable"]);
    expect(parsed.rejected).toEqual([
      { productId: "6a75218efed33f4e18c89a44", reason: "bad_price" },
      { productId: "6a75218efed33f4e18c89a45", reason: "inconsistent_discount" },
      { productId: "nope", reason: "bad_id" },
    ]);
  });

  it("chains the next page until one comes back empty and fails on a non-list body", () => {
    const first = joyBuggyPageEntry(us, 1);
    expect(parseJoyBuggyListing(body(page1), us, first).next).toEqual([joyBuggyPageEntry(us, 2)]);
    expect(parseJoyBuggyListing(body([row({})]), us, first).next).toEqual([
      joyBuggyPageEntry(us, 2),
    ]);
    expect(parseJoyBuggyListing("[]", us, joyBuggyPageEntry(us, 24))).toEqual({
      offers: [],
      rejected: [],
      confirmedEmpty: true,
    });
    expect(() => parseJoyBuggyListing('{"error":1}', us, first)).toThrow(FetchFailure);
  });
});

describe("JoyBuggy canary", () => {
  const reader = (detailBody: string) => async (entry: PlanEntry) =>
    entry.key === "joybuggy:canary:page" ? body(page1) : detailBody;

  it("passes when the product endpoint shows the listing's sale", async () => {
    expect(await joyBuggyCanary(reader(body(detail)))).toMatchObject({
      failures: [],
      storeCalls: 2,
    });
  });

  it("fails when the product endpoint disagrees", async () => {
    const changed = {
      ...detail,
      platforms: detail.platforms.map((platform) => ({ ...platform, salePrice: 41 })),
    };
    const result = await joyBuggyCanary(reader(body(changed)));
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^6a75218efed33f4e18c89a43: listing 999\/200/);
  });

  describe("between sales", () => {
    const noSales = page1.map((entry) => ({ ...entry, isSaleActive: false, salePrice: null }));
    const first = parseJoyBuggyPage(body(noSales), us).offers.find(
      (offer): offer is PricedOffer => offer.status === "priced",
    )!;
    const regular = first.initialMinor / 100;
    const probe = (platform: Record<string, unknown>) => async (entry: PlanEntry) => {
      if (entry.key === "joybuggy:canary:page") return body(noSales);
      expect(entry.url).toBe(`https://joybuggy.com/api/v1/product/id/${first.productId}`);
      return body({ platforms: [platform] });
    };

    it("checks the first priced product at full price", async () => {
      expect(await joyBuggyCanary(probe({ price: regular, salePrice: null }))).toMatchObject({
        failures: [],
        storeCalls: 2,
      });
    });

    it("fails when the product endpoint shows a sale the listing missed", async () => {
      const result = await joyBuggyCanary(probe({ price: regular, salePrice: regular / 2 }));
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toMatch(new RegExp(`^${first.productId}: listing`));
    });

    it("fails when discounts lose their sale flag", async () => {
      const unflagged = page1.map((entry) => ({ ...entry, isSaleActive: undefined }));
      const result = await joyBuggyCanary(async (entry) =>
        entry.key === "joybuggy:canary:page"
          ? body(unflagged)
          : body({ platforms: [{ price: regular, salePrice: null }] }),
      );
      expect(
        result.failures.some((failure) =>
          / discounted without isSaleActive on page 1$/.test(failure),
        ),
      ).toBe(true);
    });
  });
});

describe("JoyBuggy responses", () => {
  it("accepts JSON lists and objects and blocks anything else", () => {
    expect(classifyJoyBuggy({ status: 200, location: null, body: "[]" })).toBe("ok");
    expect(classifyJoyBuggy({ status: 200, location: null, body: body(detail) })).toBe("ok");
    expect(
      classifyJoyBuggy({
        status: 200,
        location: null,
        body: "<!DOCTYPE html><title>Just a moment...</title>",
      }),
    ).toBe("blocked");
    expect(classifyJoyBuggy({ status: 403, location: null, body: "[]" })).toBe("blocked");
    expect(classifyJoyBuggy({ status: 404, location: null, body: '{"error":"Not Found"}' })).toBe(
      "broken",
    );
  });

  it("lets the runner read a list page and the terminal empty page", async () => {
    const entry = joyBuggyPageEntry(us, 1);
    for (const page of [body(page1), "[]"]) {
      expect(
        await readEntry(joyBuggyAdapter, async () => new Response(page, { status: 200 }), entry),
      ).toBe(page);
    }
  });
});
