import { describe, expect, it } from "vitest";
import {
  classifyBattlenet,
  decodeKey,
  familyRequest,
  homeRequest,
  kindOf,
  parseBattlenet,
  planFullRefresh,
  priceFields,
  productRequest,
} from "../../../src/stores/battlenet";
import d4eu from "../../fixtures/battlenet/family-diablo-iv.eu.rsc?raw";
import d4kr from "../../fixtures/battlenet/family-diablo-iv.kr.rsc?raw";
import d4tw from "../../fixtures/battlenet/family-diablo-iv.tw.rsc?raw";
import d4us from "../../fixtures/battlenet/family-diablo-iv.us.rsc?raw";
import owUs from "../../fixtures/battlenet/family-overwatch.us.rsc?raw";
import wowUs from "../../fixtures/battlenet/family-world-of-warcraft.us.rsc?raw";
import homeUs from "../../fixtures/battlenet/home.us.rsc?raw";
import lohUs from "../../fixtures/battlenet/product-diablo-iv-lord-of-hatred.us.rsc?raw";
import platUs from "../../fixtures/battlenet/product-diablo-iv-platinum.us.rsc?raw";

/** Wrap flight text the way the HTML page inlines it. */
function asHtml(flight: string): string {
  const chunks = flight.match(/[\s\S]{1,700}/g) ?? [];
  return (
    '<!DOCTYPE html><html lang="en-us"><body><script>(self.__next_f=self.__next_f||[]).push([0])</script>' +
    chunks.map((c) => `<script>self.__next_f.push([1,${JSON.stringify(c)}])</script>`).join("") +
    "</body></html>"
  );
}

describe("Battle.net plan", () => {
  it("seeds one home page per region with the flight header", () => {
    const plan = planFullRefresh();
    expect(plan.map((r) => r.url)).toEqual([
      "https://us.shop.battle.net/en-us",
      "https://eu.shop.battle.net/en-gb",
      "https://kr.shop.battle.net/ko-kr",
      "https://tw.shop.battle.net/zh-tw",
    ]);
    expect(plan[0].headers).toBeUndefined();
  });

  it("round-trips request keys", () => {
    const r = productRequest("US", "diablo-iv", "diablo-iv-platinum");
    expect(decodeKey(r.key)).toEqual({
      page: "product",
      region: "US",
      family: "diablo-iv",
      slug: "diablo-iv-platinum",
    });
  });
});

describe("Battle.net parse", () => {
  it("expands the home page into every family page", () => {
    const res = parseBattlenet(homeRequest("US"), homeUs);
    expect(res.offers).toEqual([]);
    expect(res.next).toHaveLength(25);
    expect(res.next.map((r) => r.url)).toContain(
      "https://us.shop.battle.net/en-us/family/diablo-iv",
    );
    expect(res.next.every((r) => !r.url.includes("/product/"))).toBe(true);
  });

  it("parses single-product family cards into USD offers with editions", () => {
    const res = parseBattlenet(familyRequest("US", "diablo-iv"), d4us);
    const byId = Object.fromEntries(res.offers.map((o) => [o.storeProductId, o]));
    expect(Object.keys(byId).sort()).toEqual([
      "1831178",
      "1971190",
      "1971232",
      "1971233",
      "2027418",
    ]);
    expect(byId["1971190"]).toEqual({
      store: "battlenet",
      storeProductId: "1971190",
      storeGroupId: "diablo-iv",
      title: "Diablo® IV: Lord of Hatred - Ultimate Edition",
      edition: "Ultimate Edition",
      kind: "edition",
      region: "US",
      currency: "USD",
      priceMinor: 8999,
      basePriceMinor: 8999,
      discountPercent: 0,
      isFree: false,
      saleEndsAt: undefined,
      url: "https://us.shop.battle.net/en-us/product/diablo-iv-lord-of-hatred?p=1971190",
      slug: "diablo-iv-lord-of-hatred",
    });
    expect(byId["1831178"].kind).toBe("game");
    expect(byId["2027418"].kind).toBe("bundle");
    expect(res.next.map((r) => r.url)).toEqual([
      "https://us.shop.battle.net/en-us/product/diablo-iv-platinum",
    ]);
    expect(res.parsed).toBe(res.seen);
  });

  it("parses the same payload when inlined in HTML (home-line page-read)", () => {
    const fromRsc = parseBattlenet(familyRequest("US", "diablo-iv"), d4us);
    const fromHtml = parseBattlenet(familyRequest("US", "diablo-iv"), asHtml(d4us));
    expect(fromHtml.offers).toEqual(fromRsc.offers);
  });

  it("uses per-currency scale for EUR, KRW and TWD (Blizzard TPT)", () => {
    const eu = parseBattlenet(familyRequest("EU", "diablo-iv"), d4eu).offers[0];
    expect([eu.currency, eu.priceMinor, eu.region]).toEqual(["EUR", 8999, "EU"]);
    const kr = parseBattlenet(familyRequest("KR", "diablo-iv"), d4kr).offers[0];
    expect([kr.currency, kr.priceMinor]).toEqual(["KRW", 99900]);
    const tw = parseBattlenet(familyRequest("TW", "diablo-iv"), d4tw).offers[0];
    expect([tw.currency, tw.priceMinor]).toEqual(["TWD", 261000]);
  });

  it("resolves a multi-product card through its product page", () => {
    const req = productRequest("US", "diablo-iv", "diablo-iv-platinum");
    const res = parseBattlenet(req, platUs);
    expect(res.offers.map((o) => [o.storeProductId, o.edition, o.priceMinor, o.kind])).toEqual([
      ["809879", "500 Platinum", 499, "currency"],
      ["809880", "1000 Platinum", 999, "currency"],
      ["1519748", "18500 Platinum", 14999, "currency"],
    ]);
  });

  it("ignores internal [DNT] option names on product pages", () => {
    const req = productRequest("US", "diablo-iv", "diablo-iv-lord-of-hatred");
    const res = parseBattlenet(req, lohUs);
    expect(res.offers).toHaveLength(3);
    expect(res.offers.every((o) => !o.title.includes("DNT") && !o.edition?.includes("DNT"))).toBe(
      true,
    );
  });

  it("skips in-game-coin prices and queues the real-money coin card", () => {
    const res = parseBattlenet(familyRequest("US", "overwatch"), owUs);
    expect(res.offers).toEqual([]);
    expect(res.next).toHaveLength(1);
    expect(res.next[0].url).toContain("/product/");
  });

  it("queues the WoW subscription (multi-term) and keeps single products", () => {
    const res = parseBattlenet(familyRequest("US", "world-of-warcraft"), wowUs);
    expect(res.next.map((r) => decodeKey(r.key))).toMatchObject([
      { page: "product", family: "world-of-warcraft" },
    ]);
    expect(res.offers).toHaveLength(1);
  });
});

describe("Battle.net prices", () => {
  // Shape observed on discounted cards 2026-12-02 (Overwatch, coin-priced):
  // raw = sale price, fullAmount = undiscounted display, discountAmount = sale display.
  it("derives the base price from fullAmount on a sale", () => {
    expect(
      priceFields({
        currency: "USD",
        fullAmount: "$$69.99",
        discountAmount: "$$34.99",
        raw: 34.99,
        discountPercentage: 50,
      }),
    ).toEqual({
      currency: "USD",
      priceMinor: 3499,
      basePriceMinor: 6999,
      discountPercent: 50,
      isFree: false,
    });
  });

  it("falls back to the percentage when no display base is usable", () => {
    expect(
      priceFields({ currency: "EUR", fullAmount: null, raw: 30, discountPercentage: 25 }),
    ).toMatchObject({
      basePriceMinor: 4000,
      discountPercent: 25,
    });
  });

  it("skips unpriced and virtual-currency cards", () => {
    expect(priceFields({ currency: null, raw: 0 })).toBe("skip");
    expect(priceFields({ currency: "XWC", raw: 6900, virtualCurrency: true })).toBe("skip");
  });

  it("rejects malformed amounts instead of guessing", () => {
    expect(priceFields({ currency: "USD", raw: "19.99" })).toBe("invalid");
    expect(priceFields({ currency: "USD", raw: -5 })).toBe("invalid");
    expect(priceFields({ currency: "KRW", raw: 99900.05 })).toBe("invalid");
    expect(priceFields({ currency: "USD", raw: 1e12 })).toBe("invalid");
    expect(
      priceFields({ currency: "USD", fullAmount: "$69.99", raw: 34.99, discountPercentage: 10 }),
    ).toBe("invalid");
  });

  it("rejects a non-string fullAmount", () => {
    expect(
      priceFields({ currency: "USD", fullAmount: 69.99, raw: 34.99, discountPercentage: 50 }),
    ).toBe("invalid");
  });

  it("derives the base from rawDiscountAmount when the display base is unusable", () => {
    expect(
      priceFields({
        currency: "USD",
        fullAmount: "n/a",
        raw: 30,
        rawDiscountAmount: 10,
        discountPercentage: 25,
      }),
    ).toEqual({
      currency: "USD",
      priceMinor: 3000,
      basePriceMinor: 4000,
      discountPercent: 25,
      isFree: false,
    });
  });

  it("keeps a 100% promotion priced, not free", () => {
    expect(
      priceFields({ currency: "USD", fullAmount: "$39.99", raw: 0, discountPercentage: 100 }),
    ).toEqual({
      currency: "USD",
      priceMinor: 0,
      basePriceMinor: 3999,
      discountPercent: 100,
      isFree: false,
    });
    expect(priceFields({ currency: "USD", raw: 0 })).toMatchObject({
      priceMinor: 0,
      basePriceMinor: 0,
      isFree: true,
    });
  });

  it("rejects a zero sale whose stated percentage is not 100", () => {
    expect(
      priceFields({
        currency: "USD",
        fullAmount: "$$19.99",
        discountAmount: "$$0.00",
        raw: 0,
        discountPercentage: 99,
      }),
    ).toBe("invalid");
  });

  it("reads a blank sale display as omitted only when both discount fields confirm the giveaway", () => {
    const giveaway = {
      currency: "USD",
      fullAmount: "$$19.99",
      discountAmount: "",
      rawDiscountAmount: 19.99,
      raw: 0,
      discountPercentage: 100,
    };
    const free = { priceMinor: 0, basePriceMinor: 1999, discountPercent: 100 };
    expect(priceFields(giveaway)).toMatchObject(free);
    expect(priceFields({ ...giveaway, discountAmount: " " })).toMatchObject(free);
    expect(priceFields({ ...giveaway, discountAmount: null })).toMatchObject(free);
    for (const change of [
      { raw: null },
      { raw: "0" },
      { raw: 0.01 },
      { rawDiscountAmount: null },
      { rawDiscountAmount: 0 },
      { rawDiscountAmount: 19.98 },
      { rawDiscountAmount: "19.99" },
      { discountPercentage: null },
      { discountPercentage: 0 },
      { discountPercentage: 99 },
      { discountPercentage: "100" },
      { fullAmount: null },
      { fullAmount: "" },
      { fullAmount: "$$0.00" },
      { fullAmount: "$$9.99" },
      { fullAmount: "€19.99" },
    ]) {
      expect(priceFields({ ...giveaway, ...change }), JSON.stringify(change)).toBe("invalid");
    }
  });

  it("classifies kinds", () => {
    expect(kindOf("Hearthstone® Runestones Bundle")).toBe("currency");
    expect(kindOf("Standard Packs")).toBe("other");
    expect(kindOf("World of Warcraft®: The War Within Expansion")).toBe("dlc");
    expect(kindOf("Call of Duty®: Black Ops 7 - Vault Edition")).toBe("edition");
  });
});

describe("Battle.net block classification", () => {
  it("flags blocks and login redirects", () => {
    expect(classifyBattlenet({ status: 429, body: "" })).toBe("blocked");
    expect(classifyBattlenet({ status: 403, body: "<title>Access Denied</title>" })).toBe(
      "blocked",
    );
    expect(classifyBattlenet({ status: 200, body: "<html>Just a moment...</html>" })).toBe(
      "blocked",
    );
    expect(
      classifyBattlenet({
        status: 307,
        body: "",
        location: "https://oauth.battle.net/authorize?response_type=code",
      }),
    ).toBe("blocked");
  });

  it("treats the legacy anonymous SSO probe and price-less pages as empty", () => {
    expect(
      classifyBattlenet({
        status: 302,
        body: "",
        location: "https://us.shop.battle.net/oauth2/authorization/storefront?ref=x&optLogin=true",
      }),
    ).toBe("empty");
    expect(classifyBattlenet({ status: 200, body: '0:{"P":null}' })).toBe("empty");
  });

  it("accepts flight and HTML payloads with prices", () => {
    expect(classifyBattlenet({ status: 200, body: d4us })).toBe("ok");
    expect(classifyBattlenet({ status: 200, body: asHtml(d4us) })).toBe("ok");
  });
});
