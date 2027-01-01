import { describe, expect, it } from "vitest";
import { decimalTextToMinor, isValidPricedOffer } from "../../src/prices/money";
import type { PricedOffer } from "../../src/prices/types";
import { adapterFor } from "../../src/prices/engine";
import { twoGameAdapter, twoGameCanary } from "../../src/stores/twogame/adapter";
import {
  parseTwoGameManifest,
  parseTwoGameSaleList,
  parseTwoGameShard,
  twoGameShardPlan,
  twoGameSlugFromLocation,
  twoGameTitleSlug,
} from "../../src/stores/twogame/parse";
import {
  TWOGAME_REGIONS,
  twoGameManifestEntry,
  twoGameProductUrl,
  twoGameShardEntry,
  twoGameShardOf,
} from "../../src/stores/twogame/plan";
import current from "../fixtures/twogame/current.json";
import gbShard from "../fixtures/twogame/en-gb-shard34.json";
import fullShard from "../fixtures/twogame/en-us-shard34-full.json";
import sale from "../fixtures/twogame/en-us-sale.json";
import usShard from "../fixtures/twogame/en-us-shard34.json";
import jpShard from "../fixtures/twogame/ja-jp-shard34.json";

const region = (code: string) => TWOGAME_REGIONS.find((candidate) => candidate.code === code)!;
const RELEASE = current.release;
const DURING_SALE = 1_796_256_000_000;
const AFTER_SALE = 1_796_330_000_000;
const SALE_ENDS = 1_796_320_800_000;

function parse(body: unknown, code: string, now = DURING_SALE) {
  return parseTwoGameShard(
    JSON.stringify(body),
    region(code),
    twoGameShardEntry(region(code), RELEASE, 34),
    now,
  );
}

function priced(result: ReturnType<typeof parse>, productId: string): PricedOffer {
  const offer = result.offers.find((candidate) => candidate.productId === productId);
  expect(offer?.status).toBe("priced");
  return offer as PricedOffer;
}

describe("2game money", () => {
  it("reads decimal text exactly or not at all", () => {
    expect(decimalTextToMinor("19.99", "USD")).toBe(1999);
    expect(decimalTextToMinor("2.1", "USD")).toBe(210);
    expect(decimalTextToMinor("1950", "JPY")).toBe(1950);
    expect(decimalTextToMinor("1950.00", "JPY")).toBe(1950);
    expect(decimalTextToMinor("1950.50", "JPY")).toBeNull();
    expect(decimalTextToMinor("444500.00", "IDR")).toBe(44_450_000);
    expect(decimalTextToMinor("60.000", "USD")).toBe(6000);
    expect(decimalTextToMinor("1.999", "USD")).toBeNull();
    expect(decimalTextToMinor("-1.00", "USD")).toBeNull();
    expect(decimalTextToMinor("1,99", "EUR")).toBeNull();
    expect(decimalTextToMinor("1e3", "USD")).toBeNull();
    expect(decimalTextToMinor("1.00", "XXX")).toBeNull();
    expect(decimalTextToMinor("1000000000000000", "JPY")).toBe(1e15);
    expect(decimalTextToMinor("1.0000000", "USD")).toBe(100);
    expect(decimalTextToMinor("90071992547409.92", "USD")).toBeNull();
  });
});

describe("2game plan", () => {
  it("uses the storefront's own shard hash", () => {
    expect(twoGameShardOf("ztorm-87225")).toBe(0);
    for (const id of Object.keys(usShard.prices.parents)) expect(twoGameShardOf(id)).toBe(34);
  });

  it("starts each region's sweep with the manifest, then reads all 64 shards of its release", () => {
    expect(twoGameAdapter.mode === "listing" && twoGameAdapter.listingPlan(region("gb"))).toEqual([
      twoGameManifestEntry(region("gb")),
    ]);
    expect(parseTwoGameManifest(JSON.stringify(current))).toEqual({
      release: RELEASE,
      revision: current.revision,
    });
    const plan = twoGameShardPlan(region("jp"), RELEASE);
    expect(plan).toHaveLength(64);
    expect(plan[7]).toEqual({
      key: "2game:jp:shard:7",
      url: `https://www.2game.com/api/prices/ja-jp/${RELEASE}/7`,
    });
    expect(new Set(plan.map((entry) => entry.key)).size).toBe(64);
  });

  it("hands the shard plan on from the manifest and rejects a broken manifest", () => {
    if (twoGameAdapter.mode !== "listing") throw new Error("listing adapter");
    const entry = twoGameManifestEntry(region("us"));
    const read = twoGameAdapter.parseListing(JSON.stringify(current), region("us"), entry);
    expect(read.offers).toEqual([]);
    expect(read.next).toHaveLength(64);
    const broken = twoGameAdapter.parseListing(
      JSON.stringify({ status: "ok", release: "nope" }),
      region("us"),
      entry,
    );
    expect(broken.next).toBeUndefined();
    expect(broken.rejected).toEqual([
      { productId: entry.key, reason: "unreadable price-book manifest" },
    ]);
  });

  it("links products by id; the store redirects that to the slug page", () => {
    expect(twoGameProductUrl("ztorm-87225", "de")).toBe(
      "https://www.2game.com/de-de/product/ztorm-87225",
    );
    expect(twoGameAdapter.productIdPattern.test("ztorm-87225")).toBe(true);
    expect(twoGameAdapter.productIdPattern.test("0f576434-7492-443f-82c5-2068431abd7c")).toBe(true);
    expect(twoGameAdapter.productIdPattern.test("absolum-steam-key")).toBe(false);
  });
});

describe("2game shards", () => {
  it("prices the running window, with the sale end the book already knows", () => {
    const result = parse(usShard, "us");
    expect(result.rejected).toEqual([]);
    expect(result.offers).toHaveLength(9);
    expect(priced(result, "01aed71a-9b81-4337-88fe-49ff20b0a269")).toEqual({
      productId: "01aed71a-9b81-4337-88fe-49ff20b0a269",
      status: "priced",
      currency: "USD",
      initialMinor: 999,
      finalMinor: 210,
      discountPercent: 79,
      saleEndsAt: SALE_ENDS,
    });
    expect(priced(result, "06ad56bf-5267-4451-8262-d6a0f2b9a36e")).toMatchObject({
      initialMinor: 3999,
      finalMinor: 3999,
      discountPercent: 0,
      saleEndsAt: null,
    });
    expect(priced(result, "695ddb1d-aaf8-5526-b6a2-c6e50d892cc5")).toMatchObject({
      initialMinor: 1999,
      finalMinor: 800,
      saleEndsAt: undefined,
    });
    expect(result.offers.find((offer) => offer.productId === "ztorm-35947")).toEqual({
      productId: "ztorm-35947",
      status: "unavailable",
    });
  });

  const saleId = "01aed71a-9b81-4337-88fe-49ff20b0a269";

  function zeroSale(off: unknown, compareAt: string | null = "9.99") {
    const body = structuredClone(usShard);
    const segments = body.prices.parents[saleId].choices[0].segments;
    Object.assign(segments[0], { price: "0.00", off, compareAt });
    return { body, segments };
  }

  it("keeps a zero sale with an exact stated full discount and a positive regular price", () => {
    const offer = priced(parse(zeroSale("100.000").body, "us"), saleId);
    expect(offer).toMatchObject({
      initialMinor: 999,
      finalMinor: 0,
      discountPercent: 100,
      saleEndsAt: SALE_ENDS,
    });
    expect(isValidPricedOffer(offer)).toBe(true);
  });

  it.each([0, 60])("caps contiguous giveaways ending %i seconds past the book horizon", (extra) => {
    const { body, segments } = zeroSale("100.000");
    const horizon = body.prices.release.horizonUntil;
    segments[1] = { ...segments[0], from: segments[0].until, until: horizon + extra };
    const end = horizon * 1000;
    for (const at of [SALE_ENDS - 1, SALE_ENDS, SALE_ENDS + 1, end - 1]) {
      expect(priced(parse(body, "us", at), saleId).saleEndsAt).toBe(end);
    }
    for (const at of [end, end + 1]) {
      expect(parse(body, "us", at)).toMatchObject({
        offers: [],
        rejected: [{ reason: "shard read outside its validity window" }],
      });
    }
  });

  it("ends a giveaway at a gap even if the same confirmed zero resumes", () => {
    const { body, segments } = zeroSale("100.000");
    const resume = segments[0].until + 1;
    segments[1] = { ...segments[0], from: resume, until: segments[1].until };
    expect(priced(parse(body, "us", SALE_ENDS - 1), saleId).saleEndsAt).toBe(SALE_ENDS);
    for (const at of [SALE_ENDS, SALE_ENDS + 1, resume * 1000 - 1]) {
      expect(parse(body, "us", at).rejected).toEqual([
        { productId: saleId, reason: "no price segment covers now" },
      ]);
    }
    expect(priced(parse(body, "us", resume * 1000), saleId).saleEndsAt).toBe(
      body.prices.release.horizonUntil * 1000,
    );
  });

  it.each([undefined, null, "", "99.999999999999999999", 100, "100.001", "100%%", " 100.000"])(
    "refuses a zero without an exact stated full discount (%s)",
    (off) => {
      const result = parse(zeroSale(off).body, "us");
      expect(result.offers.some((offer) => offer.productId === saleId)).toBe(false);
      expect(result.rejected).toContainEqual({
        productId: saleId,
        reason: "unconfirmed_free_price",
      });
    },
  );

  it("refuses a zero without a positive regular price even when the discount says 100%", () => {
    expect(parse(zeroSale("100.000", null).body, "us").rejected).toContainEqual({
      productId: saleId,
      reason: "unconfirmed_free_price",
    });
  });

  it("does not extend a confirmed giveaway into an adjacent unconfirmed zero", () => {
    const { body, segments } = zeroSale("100.000");
    const start = segments[0].until;
    segments[1].from = start + 60;
    segments.splice(1, 0, {
      from: start,
      until: start + 60,
      off: "99.999",
      price: "0.00",
      compareAt: "9.99",
      extra: "15",
    });
    expect(priced(parse(body, "us", SALE_ENDS - 1), saleId).saleEndsAt).toBe(SALE_ENDS);
    expect(parse(body, "us", SALE_ENDS).rejected).toContainEqual({
      productId: saleId,
      reason: "unconfirmed_free_price",
    });
  });

  it("keeps a paid price at 99.5% off or more", () => {
    const deep = JSON.parse(
      JSON.stringify(usShard)
        .replaceAll('"price":"2.10"', '"price":"0.04"')
        .replaceAll('"price":"4.25"', '"price":"0.09"'),
    );
    const result = parse(deep, "us");
    expect(result.rejected).toEqual([]);
    for (const [id, finalMinor] of [
      ["01aed71a-9b81-4337-88fe-49ff20b0a269", 4],
      ["0f576434-7492-443f-82c5-2068431abd7c", 9],
    ] as const) {
      const offer = priced(result, id);
      expect(offer).toMatchObject({ finalMinor, discountPercent: 99 });
      expect(isValidPricedOffer(offer)).toBe(true);
    }
  });

  it("restores the regular price at the exact millisecond the sale ends", () => {
    const id = "01aed71a-9b81-4337-88fe-49ff20b0a269";
    expect(priced(parse(usShard, "us", SALE_ENDS - 1), id)).toMatchObject({
      finalMinor: 210,
      discountPercent: 79,
      saleEndsAt: SALE_ENDS,
    });
    for (const now of [SALE_ENDS, SALE_ENDS + 1]) {
      expect(priced(parse(usShard, "us", now), id)).toMatchObject({
        finalMinor: 999,
        discountPercent: 0,
        saleEndsAt: null,
      });
    }
  });

  it("moves to the next window once the sale is over, without a new release", () => {
    const result = parse(usShard, "us", AFTER_SALE);
    expect(priced(result, "01aed71a-9b81-4337-88fe-49ff20b0a269")).toMatchObject({
      initialMinor: 999,
      finalMinor: 999,
      discountPercent: 0,
      saleEndsAt: null,
    });
  });

  it("takes the cheapest choice of a multi-choice product, in yen without decimals", () => {
    const result = parse(jpShard, "jp");
    expect(result.rejected).toEqual([]);
    expect(priced(result, "0f576434-7492-443f-82c5-2068431abd7c")).toMatchObject({
      currency: "JPY",
      initialMinor: 1980,
      finalMinor: 420,
      discountPercent: 79,
    });
    expect(
      result.offers.find((offer) => offer.productId === "0bee05b9-420f-491e-9560-322bda099f4f")
        ?.status,
    ).toBe("unavailable");
  });

  it("reads GBP shards and refuses a shard whose scope is another country", () => {
    expect(priced(parse(gbShard, "gb"), "ae730a58-97a6-46d7-8db1-f5f0a35e132e")).toMatchObject({
      currency: "GBP",
      initialMinor: 2498,
      finalMinor: 824,
    });
    const wrong = parse(gbShard, "us");
    expect(wrong.offers).toEqual([]);
    expect(wrong.rejected[0].reason).toMatch(/shard scope/);
  });

  it("refuses a shard from another release, and parents filed in the wrong shard", () => {
    expect(parse({ ...usShard, release: "f".repeat(64) }, "us").rejected[0].reason).toBe(
      "shard is not the requested release",
    );
    const misfiled = structuredClone(usShard) as { prices: { parents: Record<string, unknown> } };
    misfiled.prices.parents["ztorm-87225"] = { status: "none", parentId: "ztorm-87225" };
    expect(parse(misfiled, "us").rejected).toEqual([
      { productId: "ztorm-87225", reason: "id does not belong in this shard" },
    ]);
  });

  it("rejects malformed prices instead of guessing", () => {
    const bad = structuredClone(usShard);
    const parent = bad.prices.parents["06ad56bf-5267-4451-8262-d6a0f2b9a36e"] as {
      choices: { segments: { price: string }[] }[];
    };
    parent.choices[0].segments[0].price = "39,99";
    const result = parse(bad, "us");
    expect(result.rejected).toEqual([
      { productId: "06ad56bf-5267-4451-8262-d6a0f2b9a36e", reason: 'unreadable price "39,99"' },
    ]);
    expect(result.offers).toHaveLength(8);
  });

  it("refuses a shard whose embedded release differs, or read outside its validity window", () => {
    const other = structuredClone(usShard);
    other.prices.release.manifestSha256 = "f".repeat(64);
    expect(parse(other, "us").rejected[0].reason).toBe("shard is not the requested release");
    // Past the horizon the book says nothing, not even which products are unsold.
    const late = parse(usShard, "us", 1_900_000_000_000);
    expect(late.offers).toEqual([]);
    expect(late.rejected).toEqual([
      { productId: "2game:us:shard:34", reason: "shard read outside its validity window" },
    ]);
    expect(parse(usShard, "us", 1_796_255_000_000).rejected[0].reason).toBe(
      "shard read outside its validity window",
    );
  });

  it("refuses overlapping or empty price windows rather than picking one by order", () => {
    const id = "01aed71a-9b81-4337-88fe-49ff20b0a269";
    const overlap = structuredClone(usShard);
    const segments = (
      overlap.prices.parents[id] as { choices: { segments: { from: number; until: number }[] }[] }
    ).choices[0].segments;
    segments[1].from = segments[0].until - 60;
    expect(parse(overlap, "us").rejected).toEqual([
      { productId: id, reason: "overlapping price windows" },
    ]);
    segments[1].from = segments[1].until;
    expect(parse(overlap, "us").rejected).toEqual([
      { productId: id, reason: "segment with an empty time window" },
    ]);
  });

  it("ends a sale at the first price change, through windows that repeat it", () => {
    const id = "01aed71a-9b81-4337-88fe-49ff20b0a269";
    const split = structuredClone(usShard);
    type Seg = { from: number; until: number; price: string; compareAt: string | null };
    const parent = split.prices.parents[id] as { choices: { segments: Seg[] }[] };
    const [sale, after] = parent.choices[0].segments;
    const middle = 1_796_300_000;
    parent.choices[0].segments = [{ ...sale, until: middle }, { ...sale, from: middle }, after];
    expect(priced(parse(split, "us"), id).saleEndsAt).toBe(SALE_ENDS);
    parent.choices[0].segments = [sale];
    expect(priced(parse(split, "us"), id).saleEndsAt).toBe(SALE_ENDS);
  });

  it("breaks a tie between equally cheap choices by choice id, not by response order", () => {
    const id = "0f576434-7492-443f-82c5-2068431abd7c";
    const tie = structuredClone(usShard);
    type Choice = { childId: string; segments: { compareAt: string | null }[] };
    const parent = tie.prices.parents[id] as { choices: Choice[] };
    parent.choices[1].segments[0].compareAt = "24.99";
    const first = priced(parse(tie, "us"), id);
    parent.choices.reverse();
    expect(priced(parse(tie, "us"), id)).toEqual(first);
    const lowest = [...parent.choices].sort((a, b) => (a.childId < b.childId ? -1 : 1))[0];
    expect(first.initialMinor).toBe(lowest.segments[0].compareAt === "24.99" ? 2499 : 1999);
  });

  it("prices the moment the runner read the response", () => {
    if (twoGameAdapter.mode !== "listing") throw new Error("listing adapter");
    const entry = twoGameShardEntry(region("us"), RELEASE, 34);
    const read = twoGameAdapter.parseListing(
      JSON.stringify(usShard),
      region("us"),
      entry,
      AFTER_SALE,
    );
    expect(
      read.offers.find((offer) => offer.productId === "01aed71a-9b81-4337-88fe-49ff20b0a269"),
    ).toMatchObject({ finalMinor: 999 });
  });
});

describe("2game catalog hints", () => {
  it("reads titles and paths from the sale list", () => {
    const products = parseTwoGameSaleList(JSON.stringify(sale));
    expect(products).toHaveLength(5);
    expect(products[0]).toEqual({
      productId: "c161854f-bb6e-4135-8416-300ceafc9290",
      title: "Dead by Daylight - Gold Edition",
      path: "/en-us/product/dead-by-daylight-gold-edition-steam-key",
    });
  });

  it("reads a product's slug from the id redirect and strips the key suffix", () => {
    const slug = twoGameSlugFromLocation("https://www.2game.com/en-us/product/absolum-steam-key");
    expect(slug).toBe("absolum-steam-key");
    expect(twoGameTitleSlug(slug!)).toBe("absolum");
    expect(twoGameTitleSlug("escape-key")).toBeNull();
    expect(twoGameTitleSlug("some-game-steam-key-88768")).toBeNull();
    expect(twoGameSlugFromLocation("https://evil.example/en-us/product/x")).toBeNull();
    expect(twoGameSlugFromLocation(null)).toBeNull();
  });
});

describe("2game registration and canary", () => {
  it("is registered with a 3 h sweep behind its canary", () => {
    expect(adapterFor("2game")).toBe(twoGameAdapter);
    expect(twoGameAdapter.sweepEveryMs).toBe(3 * 3_600_000);
    expect(twoGameAdapter.canary).toBe(twoGameCanary);
  });

  const saleOf = (id: string) =>
    JSON.stringify({
      status: "ok",
      release: RELEASE,
      items: [{ id, href: "/en-us/product/x-steam-key", title: "X" }],
    });
  const reader = (sale: string, shard: unknown) => async (entry: { url: string }) =>
    entry.url.endsWith("/current")
      ? JSON.stringify(current)
      : entry.url.endsWith("/sale")
        ? sale
        : JSON.stringify(shard);

  it("passes when the shard is clean and agrees with the store's sale list", async () => {
    const result = await twoGameCanary(
      reader(saleOf("01aed71a-9b81-4337-88fe-49ff20b0a269"), fullShard),
      DURING_SALE,
    );
    expect(result).toEqual({
      failures: [],
      storeCalls: 3,
      productsChecked: Object.keys(fullShard.prices.parents).length,
    });
  });

  it("fails when the book disagrees with the sale list or the shard is thin", async () => {
    const notOnSale = await twoGameCanary(
      reader(saleOf("06ad56bf-5267-4451-8262-d6a0f2b9a36e"), fullShard),
      DURING_SALE,
    );
    expect(notOnSale.failures).toEqual([
      "06ad56bf-5267-4451-8262-d6a0f2b9a36e: on the sale list but not discounted in the book",
    ]);
    const thin = await twoGameCanary(
      reader(saleOf("01aed71a-9b81-4337-88fe-49ff20b0a269"), usShard),
      DURING_SALE,
    );
    expect(thin.failures).toEqual(["only 7 priced products in the shard"]);
    const late = await twoGameCanary(
      reader(saleOf("01aed71a-9b81-4337-88fe-49ff20b0a269"), fullShard),
      1_900_000_000_000,
    );
    expect(late.failures[0]).toMatch(/rejected: shard read outside its validity window/);
  });
});
