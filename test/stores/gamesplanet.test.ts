import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import type { ListingParse, PlanEntry, PricedOffer } from "../../src/prices/types";
import { gamesplanetAdapter, gamesplanetCanary } from "../../src/stores/gamesplanet/adapter";
import {
  classifyGamesplanet,
  gamesplanetSlug,
  parseGamesplanetFeed,
} from "../../src/stores/gamesplanet/parse";
import {
  GAMESPLANET_REGIONS,
  GAMESPLANET_SHARDS,
  gamesplanetFeedEntry,
  gamesplanetProductUrl,
  gamesplanetRegion,
  gamesplanetShardEntry,
  gamesplanetShardOf,
  gamesplanetShardOfEntry,
} from "../../src/stores/gamesplanet/plan";
import { decodeXmlText, xmlBalanced, xmlChild, xmlElements } from "../../src/stores/shared";
import feed from "../fixtures/gamesplanet/us_feed.xml?raw";

const region = (code: string) => GAMESPLANET_REGIONS.find((candidate) => candidate.code === code)!;

function priced(result: ListingParse, productId: string): PricedOffer {
  const offer = result.offers.find((candidate) => candidate.productId === productId);
  expect(offer?.status).toBe("priced");
  return offer as PricedOffer;
}

function syntheticFeed(count: number, idOffset = 0, bad = 0): string {
  const products = Array.from({ length: count }, (_, index) => {
    const price = index < bad ? "n/a" : "9.99";
    return `<product><uid>${index + idOffset + 1}-1</uid><name>Game ${index}</name><price>${price}</price><price_base>11.99</price_base><link>https://us.gamesplanet.com/game/game-${index}--${index + idOffset + 1}-1</link><country_whitelist></country_whitelist><country_blacklist></country_blacklist><steam_id>app/${index + 10}</steam_id></product>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<products>${products.join("")}</products>`;
}

describe("gamesplanet feed", () => {
  const us = parseGamesplanetFeed(feed, region("us"));

  it("prices a product from its feed price and struck-through base", () => {
    expect(us.rejected).toEqual([]);
    expect(priced(us, "4312-25")).toEqual({
      productId: "4312-25",
      status: "priced",
      currency: "USD",
      initialMinor: 2999,
      finalMinor: 2849,
      discountPercent: 5,
      meta: {
        kind: "game",
        title: "Crusader Kings III: Silk & Silver",
        slug: "crusader-kings-iii-silk-silver-steam-key",
        steamAppId: "4232910",
      },
    });
  });

  it("reports no discount and no sale end when price equals base", () => {
    const offer = priced(us, "8005-2");
    expect(offer).toMatchObject({
      initialMinor: 599,
      finalMinor: 599,
      discountPercent: 0,
      saleEndsAt: null,
    });
  });

  it("leaves the sale end out on a discount, so the engine keeps a known end", () => {
    expect("saleEndsAt" in priced(us, "4312-25")).toBe(false);
  });

  it("reads one-decimal prices exactly", () => {
    expect(priced(us, "8876-1")).toMatchObject({ initialMinor: 1189, finalMinor: 1010 });
  });

  it("marks Steam subs as bundles and names editions", () => {
    expect(priced(us, "4000-18").meta).toMatchObject({ kind: "bundle", edition: "Deluxe Edition" });
    expect(priced(us, "4000-18").meta?.steamAppId).toBeUndefined();
  });

  it("marks products the storefront's country may not buy as unavailable", () => {
    expect(us.offers.find((offer) => offer.productId === "8742-1")?.status).toBe("unavailable");
    expect(us.offers.find((offer) => offer.productId === "6167-1")?.status).toBe("unavailable");
    const de = parseGamesplanetFeed(
      feed.replace(
        "<country_whitelist>BY,JP,RU,VN</country_whitelist>",
        "<country_whitelist>BY,DE,JP</country_whitelist>",
      ),
      region("de"),
    );
    expect(de.offers.find((offer) => offer.productId === "8742-1")?.status).toBe("priced");
  });

  it("rejects bad uids, bad prices and a price above its base", () => {
    const broken = feed
      .replace("<uid>4312-25</uid>", "<uid>../etc</uid>")
      .replace("<price>5.99</price>", "<price>5,99</price>")
      .replace("<price>53.99</price>", "<price>99.99</price>");
    const parsed = parseGamesplanetFeed(broken, region("us"));
    expect(parsed.rejected).toEqual([
      { productId: "../etc", reason: "bad_uid" },
      { productId: "8005-2", reason: "bad_price" },
      { productId: "4000-18", reason: "inconsistent_discount" },
    ]);
  });

  it("treats an empty or cut feed as a failed read", () => {
    const incomplete = [{ productId: "feed", reason: "incomplete_feed" }];
    expect(
      parseGamesplanetFeed('<?xml version="1.0"?><products></products>', region("us")).rejected,
    ).toEqual(incomplete);
    const cut = parseGamesplanetFeed(feed.slice(0, feed.indexOf("</product>", 2000)), region("us"));
    expect(cut).toEqual({ offers: [], rejected: incomplete });
  });

  it("reads slugs only from the product's own link", () => {
    expect(
      gamesplanetSlug("https://us.gamesplanet.com/game/citadrill-steam-key--8939-1", "8939-1"),
    ).toBe("citadrill-steam-key");
    expect(
      gamesplanetSlug("https://us.gamesplanet.com/game/citadrill-steam-key--8939-1", "8939-2"),
    ).toBeUndefined();
    expect(gamesplanetSlug(undefined, "8939-1")).toBeUndefined();
    expect(
      gamesplanetSlug(
        "https://us.gamesplanet.com/game/watch_dogs-2-ubisoft-connect--3047-1",
        "3047-1",
      ),
    ).toBe("watch_dogs-2-ubisoft-connect");
  });
});

describe("gamesplanet plan and adapter", () => {
  it("reads each storefront's feed once per shard", () => {
    const url = "https://uk.gamesplanet.com/api/v1/products/feed.xml";
    expect(gamesplanetFeedEntry(region("gb"))).toEqual({ key: "gamesplanet:gb:feed", url });
    const plan = gamesplanetAdapter.listingPlan(region("gb"));
    expect(plan).toHaveLength(GAMESPLANET_SHARDS);
    expect(plan[3]).toEqual({ key: "gamesplanet:gb:shard:3", url });
    expect(plan.map(gamesplanetShardOfEntry)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(gamesplanetShardOfEntry(gamesplanetFeedEntry(region("gb")))).toBeNull();
    expect(gamesplanetShardOfEntry({ key: "gamesplanet:gb:shard:8", url })).toBeNull();
    expect(() => gamesplanetRegion({ code: "jp", currency: "JPY" })).toThrow("no region jp");
  });

  it("links product pages by slug, or through the uid redirect", () => {
    expect(gamesplanetProductUrl("8939-1", "gb", "citadrill-steam-key")).toBe(
      "https://uk.gamesplanet.com/game/citadrill-steam-key--8939-1",
    );
    expect(gamesplanetProductUrl("8939-1", "xx")).toBe(
      "https://us.gamesplanet.com/game/game--8939-1",
    );
  });

  it("is registered and accepts only feed uids", () => {
    expect(adapterFor("gamesplanet")).toBe(gamesplanetAdapter);
    expect(gamesplanetAdapter.productIdPattern.test("8939-1")).toBe(true);
    expect(gamesplanetAdapter.productIdPattern.test("8939")).toBe(false);
    expect(gamesplanetAdapter.maxBodyBytes).toBeGreaterThan(12 * 1024 * 1024);
  });

  it("parses each shard's products through the adapter, every product in exactly one shard", () => {
    const ids = gamesplanetAdapter
      .listingPlan(region("us"))
      .flatMap((entry) =>
        gamesplanetAdapter
          .parseListing(feed, region("us"), entry)
          .offers.map((offer) => offer.productId),
      );
    expect(ids.sort()).toEqual(
      parseGamesplanetFeed(feed, region("us"))
        .offers.map((offer) => offer.productId)
        .sort(),
    );
    const shard = gamesplanetShardOf("4312-25");
    expect(
      gamesplanetAdapter
        .parseListing(feed, region("us"), gamesplanetShardEntry(region("us"), shard))
        .offers.map((offer) => offer.productId),
    ).toContain("4312-25");
    expect(() =>
      gamesplanetAdapter.parseListing(feed, region("us"), gamesplanetFeedEntry(region("us"))),
    ).toThrow("names no shard");
  });

  it("rejects the whole feed when a product's own fields do not nest", () => {
    const lost = feed.replace(
      /(<uid>6167-1<\/uid>[\s\S]*?<country_blacklist>[^<]*)<\/country_blacklist>/,
      "$1",
    );
    expect(lost).not.toBe(feed);
    expect(parseGamesplanetFeed(lost, region("us"))).toEqual({
      offers: [],
      rejected: [{ productId: "feed", reason: "incomplete_feed" }],
    });
  });

  it("reads the feed's self-closing restriction fields as empty and rejects missing ones", () => {
    // The live feed writes an unrestricted product as <country_whitelist/>.
    expect(feed).toContain("<country_whitelist/>");
    expect(priced(parseGamesplanetFeed(feed, region("us")), "4312-25").finalMinor).toBe(2849);
    const missing = feed.replace("<country_whitelist/>", "");
    const parsed = parseGamesplanetFeed(missing, region("us"));
    expect(parsed.rejected).toEqual([{ productId: "4312-25", reason: "missing_regions" }]);
    expect(parsed.offers.find((offer) => offer.productId === "4312-25")).toBeUndefined();
  });

  it("rejects a feed with an unclosed product even when the root closes", () => {
    const unclosed = feed.replace(/<\/product>\s*<\/products>/, "</products>");
    expect(parseGamesplanetFeed(unclosed, region("us")).rejected).toEqual([
      { productId: "feed", reason: "incomplete_feed" },
    ]);
  });

  it("classifies feeds, challenge pages and a moved feed", () => {
    expect(classifyGamesplanet({ status: 200, body: feed })).toBe("ok");
    expect(
      classifyGamesplanet({ status: 200, body: "<!DOCTYPE html><title>Just a moment...</title>" }),
    ).toBe("blocked");
    expect(classifyGamesplanet({ status: 403, body: "" })).toBe("blocked");
    expect(classifyGamesplanet({ status: 404, body: "" })).toBe("broken");
  });

  it("hints the catalog with the Steam app id and title of games only", () => {
    const hint = gamesplanetAdapter.catalogHint!;
    expect(hint("1-1", { kind: "game", title: "Hades", steamAppId: "1145360" }, null)).toEqual({
      productId: "1-1",
      title: "Hades",
      steamAppId: "1145360",
    });
    expect(hint("1-1", { kind: "bundle", title: "Pack" }, null)).toEqual({ productId: "1-1" });
    expect(hint("1-1", { kind: "game" }, null)).toBeNull();
    expect(hint("1-1", undefined, null)).toBeNull();
  });
});

describe("gamesplanet canary", () => {
  const reader = (bodies: Record<string, string>) => async (entry: PlanEntry) => bodies[entry.url];

  it("passes on all four full feeds of the same catalog", async () => {
    const body = syntheticFeed(5_000);
    const result = await gamesplanetCanary(
      reader({
        [gamesplanetFeedEntry(region("us")).url]: body,
        [gamesplanetFeedEntry(region("gb")).url]: body,
        [gamesplanetFeedEntry(region("de")).url]: body,
        [gamesplanetFeedEntry(region("fr")).url]: body,
      }),
    );
    expect(result).toEqual({ failures: [], storeCalls: 4, productsChecked: 20_000 });
  });

  it("fails on a cut feed, a broken parse and diverging catalogs", async () => {
    const result = await gamesplanetCanary(
      reader({
        [gamesplanetFeedEntry(region("us")).url]: syntheticFeed(100, 0, 50),
        [gamesplanetFeedEntry(region("gb")).url]: syntheticFeed(100, 1_000),
        [gamesplanetFeedEntry(region("de")).url]: syntheticFeed(100),
        [gamesplanetFeedEntry(region("fr")).url]: syntheticFeed(100, 1_000),
      }),
    );
    expect(result.failures).toEqual([
      "us: 50 of 100 rejected",
      "us: only 50 priced products",
      "gb: only 100 priced products",
      "uk: only 0 of 50 US products shared",
      "de: only 100 priced products",
      "fr: only 100 priced products",
      "fr: only 0 of 50 US products shared",
    ]);
  });
});

describe("xml helpers", () => {
  it("stops at an unclosed element instead of rescanning the body", () => {
    expect(xmlElements("<a>1</a><a>2</a>", "a")).toEqual(["1", "2"]);
    expect(xmlElements("<a>1</a><a>2</a><a>3", "a")).toBeNull();
    expect(xmlElements("<a>1<a>2</a>", "a")).toBeNull();
    expect(xmlElements("<a><b>1</a>", "a")).toBeNull();
    expect(xmlElements("none", "a")).toEqual([]);
    const hostile = "<product>".repeat(200_000);
    const started = performance.now();
    expect(xmlElements(hostile, "product")).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("checks that an element's children nest", () => {
    expect(xmlBalanced('<b>1</b><c/><d x="1">2</d>')).toBe(true);
    expect(xmlBalanced("<b>1</c>")).toBe(false);
    expect(xmlBalanced("<b>1")).toBe(false);
    expect(xmlBalanced("1</b>")).toBe(false);
    expect(xmlBalanced("<b>1 < 2</b>")).toBe(false);
  });

  it("decodes entities and leaves unknown ones", () => {
    expect(decodeXmlText("Moxxi&#x27;s &amp; &#39;Co&apos; &nbsp; &#0;")).toBe(
      "Moxxi's & 'Co' &nbsp; &#0;",
    );
    expect(xmlChild("<a> x </a>", "a")).toBe("x");
    expect(xmlChild("<a>x</a>", "b")).toBeUndefined();
    expect(xmlChild("<a/>", "a")).toBe("");
  });
});
