import { describe, expect, it } from "vitest";
import { displayToMinor, hundredthsToMinor, majorToMinor } from "../src/prices/money";
import { ADAPTERS } from "../src/prices/engine";
import { isKeyedSteamWebApi } from "../src/prices/refresh";
import { parseSteamSearchPage, STEAM_REGIONS, steamAdapter } from "../src/prices/steam";
import de from "./fixtures/steam-appdetails-de.json";
import jp from "./fixtures/steam-appdetails-jp.json";
import us from "./fixtures/steam-appdetails-us.json";
import top100 from "./fixtures/steam-top100-6regions.json";

const ids = ["730", "1091500", "1675200", "620", "99999999"];
const region = (code: string) => STEAM_REGIONS.find((candidate) => candidate.code === code)!;

describe("money", () => {
  it("converts Steam hundredths to ISO minor units exactly", () => {
    expect(hundredthsToMinor(5999, "USD")).toBe(5999);
    expect(hundredthsToMinor(140000, "JPY")).toBe(1400);
    expect(hundredthsToMinor(140050, "JPY")).toBeNull();
    expect(hundredthsToMinor(100, "XXX")).toBeNull();
    expect(hundredthsToMinor(-1, "USD")).toBeNull();
    expect(hundredthsToMinor(1.5, "USD")).toBeNull();
  });

  it("converts decimal major amounts exactly or not at all", () => {
    expect(majorToMinor(19.99, "USD")).toBe(1999);
    expect(majorToMinor(0.29, "EUR")).toBe(29);
    expect(majorToMinor(12280.0, "JPY")).toBe(12280);
    expect(majorToMinor(12280.5, "JPY")).toBeNull();
    expect(majorToMinor(19.999, "USD")).toBeNull();
    expect(majorToMinor(-1, "USD")).toBeNull();
    expect(majorToMinor(1, "XXX")).toBeNull();
  });

  it("reads the store's display strings with the currency's decimals", () => {
    expect(displayToMinor("$1,299.99", "USD")).toBe(129999);
    expect(displayToMinor("17,99€", "EUR")).toBe(1799);
    expect(displayToMinor("1 049,--€", "EUR")).toBe(104900);
    expect(displayToMinor("R$ 59,90", "BRL")).toBe(5990);
    expect(displayToMinor("CDN$ 79.99", "CAD")).toBe(7999);
    expect(displayToMinor("¥ 2,633", "JPY")).toBe(2633);
    // "$59" cannot vouch for 59 cents, and yen never has decimals.
    expect(displayToMinor("$59", "USD")).toBeNull();
    expect(displayToMinor("¥ 26.33", "JPY")).toBeNull();
    expect(displayToMinor("", "USD")).toBeNull();
    expect(displayToMinor("-$0.59", "USD")).toBeNull();
    expect(displayToMinor("$5.00 or $10.00", "USD")).toBeNull();
  });
});

describe("steam appdetails parser (live responses captured 2026-12-02)", () => {
  it("parses USD prices, free apps and unavailable apps", () => {
    const result = steamAdapter.parseBatch(JSON.stringify(us), ids, region("us"));
    expect(result.rejected).toEqual([]);
    expect(result.offers).toEqual([
      { productId: "730", status: "no_price" },
      {
        productId: "1091500",
        status: "priced",
        currency: "USD",
        initialMinor: 5999,
        finalMinor: 1799,
        discountPercent: 70,
      },
      {
        productId: "1675200",
        status: "priced",
        currency: "USD",
        initialMinor: 39900,
        finalMinor: 39900,
        discountPercent: 0,
      },
      {
        productId: "620",
        status: "priced",
        currency: "USD",
        initialMinor: 999,
        finalMinor: 999,
        discountPercent: 0,
      },
      { productId: "99999999", status: "unavailable" },
    ]);
  });

  it("reads JPY as whole yen, not Steam's x100 integers", () => {
    const result = steamAdapter.parseBatch(JSON.stringify(jp), ids, region("jp"));
    expect(result.rejected).toEqual([]);
    expect(result.offers[1]).toMatchObject({
      currency: "JPY",
      initialMinor: 8778,
      finalMinor: 2633,
    });
    expect(result.offers[3]).toMatchObject({ currency: "JPY", finalMinor: 1400 });
  });

  it("accepts the EUR whole-amount format 419,--€", () => {
    const result = steamAdapter.parseBatch(JSON.stringify(de), ids, region("de"));
    expect(result.rejected).toEqual([]);
    expect(result.offers[2]).toMatchObject({ currency: "EUR", finalMinor: 41900 });
  });

  it("rejects entries that disagree with the store's own display string or region", () => {
    const tampered = structuredClone(us);
    tampered["620"].data.price_overview.final = 899;
    tampered["1091500"].data.price_overview.currency = "EUR";
    const result = steamAdapter.parseBatch(JSON.stringify(tampered), ids, region("us"));
    expect(result.rejected).toEqual([
      { productId: "1091500", reason: "currency_mismatch" },
      { productId: "620", reason: "inconsistent_discount" },
    ]);
  });

  it("rejects a display string that disagrees with the amount", () => {
    const tampered = structuredClone(us);
    tampered["620"].data.price_overview.final_formatted = "$9";
    tampered["1675200"].data.price_overview.final_formatted = "$399.01";
    const result = steamAdapter.parseBatch(JSON.stringify(tampered), ids, region("us"));
    expect(result.rejected).toEqual([
      { productId: "1675200", reason: "formatted_final_mismatch" },
      { productId: "620", reason: "formatted_final_mismatch" },
    ]);
  });

  it("rejects a 100% discount with a price and a null price_overview", () => {
    const tampered = structuredClone(us) as Record<string, { success: boolean; data?: unknown }>;
    (
      tampered["1091500"].data as { price_overview: { discount_percent: number } }
    ).price_overview.discount_percent = 100;
    tampered["620"].data = { price_overview: null };
    const result = steamAdapter.parseBatch(JSON.stringify(tampered), ids, region("us"));
    expect(result.rejected).toEqual([
      { productId: "1091500", reason: "inconsistent_discount" },
      { productId: "620", reason: "unexpected_data_shape" },
    ]);
  });

  it("accepts the observed 'Free' display but not an empty or signed one", () => {
    const tampered = structuredClone(us);
    tampered["620"].data.price_overview.final_formatted = "";
    tampered["1675200"].data.price_overview.final_formatted = "-$399.00";
    const result = steamAdapter.parseBatch(JSON.stringify(tampered), ids, region("us"));
    expect(result.rejected).toEqual([
      { productId: "1675200", reason: "formatted_final_mismatch" },
      { productId: "620", reason: "formatted_final_mismatch" },
    ]);
  });

  it("rejects a 100% discount that leaves a price", () => {
    const tampered = structuredClone(us);
    Object.assign(tampered["1091500"].data.price_overview, {
      initial: 1000,
      final: 1,
      discount_percent: 100,
      initial_formatted: "$10.00",
      final_formatted: "$0.01",
    });
    const result = steamAdapter.parseBatch(JSON.stringify(tampered), ids, region("us"));
    expect(result.rejected).toEqual([{ productId: "1091500", reason: "inconsistent_discount" }]);
  });

  it("rejects a discount percentage that contradicts the amounts", () => {
    const tampered = structuredClone(us);
    tampered["1091500"].data.price_overview.discount_percent = 1;
    const result = steamAdapter.parseBatch(JSON.stringify(tampered), ids, region("us"));
    expect(result.rejected).toEqual([{ productId: "1091500", reason: "inconsistent_discount" }]);
  });

  it("accepts only the observed no-price shape", () => {
    const odd = {
      "1": { success: true },
      "2": { success: true, data: {} },
      "3": { success: true, data: [1] },
      "4": { success: true, data: [] },
    };
    const result = steamAdapter.parseBatch(JSON.stringify(odd), ["1", "2", "3", "4"], region("us"));
    expect(result.offers).toEqual([{ productId: "4", status: "no_price" }]);
    expect(result.rejected.map((entry) => entry.reason)).toEqual([
      "unexpected_data_shape",
      "unexpected_data_shape",
      "unexpected_data_shape",
    ]);
  });

  it("rejects an entry the store did not return", () => {
    const result = steamAdapter.parseBatch(JSON.stringify(us), ["620", "42"], region("us"));
    expect(result.rejected).toEqual([{ productId: "42", reason: "missing" }]);
  });

  it("builds one batched request per region", () => {
    expect(steamAdapter.batchUrl(["10", "20"], region("gb"))).toBe(
      "https://store.steampowered.com/api/appdetails?appids=10%2C20&filters=price_overview&cc=gb",
    );
  });
});

describe("steam live sweep (top 100 sellers x 6 regions, captured 2026-12-02)", () => {
  it("parses every entry without a rejection", () => {
    let priced = 0;
    for (const [code, body] of Object.entries(top100.regions)) {
      const result = steamAdapter.parseBatch(JSON.stringify(body), top100.ids, region(code));
      expect(result.rejected).toEqual([]);
      expect(result.offers).toHaveLength(top100.ids.length);
      priced += result.offers.filter((offer) => offer.status === "priced").length;
    }
    expect(priced).toBeGreaterThan(400);
  });
});

describe("steam search listing", () => {
  it("keeps single appids in order and skips bundles", () => {
    const body = JSON.stringify({
      success: 1,
      total_count: 9171,
      results_html:
        '<a data-ds-appid="2272360"></a><a data-ds-appid="1,2,3"></a><a data-ds-appid="730"></a>',
    });
    expect(parseSteamSearchPage(body)).toEqual({ appids: ["2272360", "730"], totalCount: 9171 });
  });
});

describe("steam canary", () => {
  const listingBody = (appids: readonly string[]) =>
    JSON.stringify({
      success: 1,
      total_count: 9171,
      results_html: appids.map((appid) => `<a data-ds-appid="${appid}"></a>`).join(""),
    });
  const hotBody = (appids: readonly string[], entry: (appid: string) => unknown) =>
    JSON.stringify(Object.fromEntries(appids.map((appid) => [appid, entry(appid)])));

  function reader(listing: string, prices: (url: URL) => string) {
    const urls: string[] = [];
    const read = async (entry: { key: string; url: string }) => {
      urls.push(entry.url);
      const url = new URL(entry.url);
      return url.pathname === "/search/results/" ? listing : prices(url);
    };
    return { read, urls };
  }

  it("passes on the top sellers page and its HOT appids priced through storefront appdetails", async () => {
    const { read, urls } = reader(listingBody(top100.ids), () => JSON.stringify(top100.regions.us));
    const result = await steamAdapter.canary!(read, Date.UTC(2026, 11, 3));
    expect(result).toEqual({ failures: [], storeCalls: 2, productsChecked: 20 });
    const hot = new URL(urls[1]);
    expect(hot.origin).toBe("https://store.steampowered.com");
    expect(hot.searchParams.get("appids")).toBe(top100.ids.slice(0, 20).join(","));
    expect(hot.searchParams.get("cc")).toBe("us");
    expect(hot.searchParams.has("key")).toBe(false);
  });

  it("fails a short listing and a HOT batch whose prices no longer parse", async () => {
    const appids = top100.ids.slice(0, 30);
    const { read } = reader(listingBody(appids), (url) =>
      hotBody(url.searchParams.get("appids")!.split(","), () => ({
        success: true,
        data: { price_overview: { currency: "EUR" } },
      })),
    );
    const result = await steamAdapter.canary!(read, Date.UTC(2026, 11, 3));
    expect(result.failures).toEqual([
      "top sellers listing returned 30 appids",
      expect.stringMatching(/^HOT appdetails parse rate 0\/20 \(2272360:currency_mismatch/),
      "HOT appdetails priced no top seller besides the anchor",
      "anchor 1091500 not priced (currency_mismatch)",
    ]);
  });

  it("fails when Steam lists nothing, still checking the anchor game", async () => {
    const { read, urls } = reader(listingBody([]), () => "{}");
    const result = await steamAdapter.canary!(read, Date.UTC(2026, 11, 3));
    expect(result).toEqual({
      failures: ["top sellers listing returned 0 appids", "anchor 1091500 not priced (missing)"],
      storeCalls: 2,
      productsChecked: 1,
    });
    expect(new URL(urls[1]).searchParams.get("appids")).toBe("1091500");
  });

  it("fails when only one HOT product is priced and the rest answer success: false", async () => {
    const hot = top100.ids.slice(0, 20);
    const { read } = reader(listingBody(top100.ids), (url) =>
      hotBody(url.searchParams.get("appids")!.split(","), (appid) =>
        appid === "1091500"
          ? (top100.regions.us as Record<string, unknown>)[appid]
          : { success: false },
      ),
    );
    const result = await steamAdapter.canary!(read, Date.UTC(2026, 11, 3));
    expect(hot).toContain("1091500");
    expect(result.failures).toEqual([
      expect.stringMatching(/^HOT appdetails parse rate 1\/20 \(2272360:unavailable/),
      "HOT appdetails priced no top seller besides the anchor",
    ]);
  });

  it("fails when HOT products parse but the anchor game is not priced", async () => {
    const hot = top100.ids.filter((appid) => appid !== "1091500").slice(0, 20);
    const { read, urls } = reader(listingBody([...hot, ...top100.ids.slice(40)]), (url) =>
      hotBody(url.searchParams.get("appids")!.split(","), () => ({ success: true, data: [] })),
    );
    const result = await steamAdapter.canary!(read, Date.UTC(2026, 11, 3));
    expect(new URL(urls[1]).searchParams.get("appids")!.split(",")).toHaveLength(21);
    expect(result).toEqual({
      failures: [
        "HOT appdetails priced no top seller besides the anchor",
        "anchor 1091500 not priced (no_price)",
      ],
      storeCalls: 2,
      productsChecked: 21,
    });
  });

  it("fails when every HOT title loses its price while the anchor stays priced", async () => {
    const hot = top100.ids.filter((appid) => appid !== "1091500").slice(0, 20);
    const { read } = reader(listingBody([...hot, ...top100.ids.slice(40)]), (url) =>
      hotBody(url.searchParams.get("appids")!.split(","), (appid) =>
        appid === "1091500"
          ? (top100.regions.us as Record<string, unknown>)[appid]
          : { success: true, data: [] },
      ),
    );
    const result = await steamAdapter.canary!(read, Date.UTC(2026, 11, 3));
    expect(result.failures).toEqual(["HOT appdetails priced no top seller besides the anchor"]);
  });
});

describe("keyed Steam Web API prices", () => {
  it("are recognised by host or key parameter; the public storefront is not keyed", () => {
    expect(
      isKeyedSteamWebApi(
        "https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json={}",
      ),
    ).toBe(true);
    expect(
      isKeyedSteamWebApi("https://store.steampowered.com/api/appdetails?appids=1&key=abc"),
    ).toBe(true);
    expect(isKeyedSteamWebApi("https://store.steampowered.com/api/appdetails?appids=1&cc=us")).toBe(
      false,
    );
    expect(isKeyedSteamWebApi("https://catalog.gog.com/v1/catalog?key=abc")).toBe(false);
    expect(isKeyedSteamWebApi("not a url")).toBe(false);
    expect(isKeyedSteamWebApi("https://partner.steam-api.com/IInventoryService/x/v1/?key=k")).toBe(
      true,
    );
    expect(isKeyedSteamWebApi("https://api.steampowered.com./ISteamApps/x/v1/")).toBe(true);
    expect(
      isKeyedSteamWebApi("https://store.steampowered.com./api/appdetails?appids=1&KEY=k"),
    ).toBe(true);
  });

  it("no registered adapter prices through the keyed Web API", () => {
    for (const adapter of Object.values(ADAPTERS)) {
      if (adapter.mode !== "batch") continue;
      for (const region of adapter.regions) {
        const sample = adapter.store === "xbox" ? "9NBLGGH4R315" : "1";
        expect(isKeyedSteamWebApi(adapter.batchUrl([sample], region)), adapter.store).toBe(false);
      }
    }
  });
});
