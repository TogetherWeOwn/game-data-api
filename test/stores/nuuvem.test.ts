import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/prices/engine";
import { type PlanEntry } from "../../src/prices/types";
import { classifyNuuvem, nuuvemAdapter, nuuvemCanary } from "../../src/stores/nuuvem/adapter";
import { parseCards } from "../../src/stores/nuuvem/parse";
import {
  NUUVEM_REGIONS,
  homeEntry,
  nuuvemProductUrl,
  sellersEntry,
} from "../../src/stores/nuuvem/plan";
import catalog from "../fixtures/nuuvem/br_catalog_p1.html?raw";
import promo from "../fixtures/nuuvem/br_promo_p1.html?raw";
import publisher2k from "../fixtures/nuuvem/br_publisher_2k_p1.html?raw";
import segaUs from "../fixtures/nuuvem/us_publisher_sega_p1.html?raw";

const [br, us] = NUUVEM_REGIONS;
const now = Date.parse("2026-12-03T12:00:00Z");
const saleEnd = Date.parse("2026-12-04T23:59:59.000-03:00");
const ID = "624221fb00521a001910eb11";
const EXCLUDED = "61e9bfa5e07ed3405783b312";
const href = (region = br) =>
  `${homeEntry(region).url}/home/highlights/${ID}?exclude%5B%5D=${EXCLUDED}&amp;valid_until=1796439599`;
const campaign = (url: string, id = ID) => `<div
  id="campaign-${id}"
  data-nuuvem-lazy-load-url="${url}"></div>`;
const home = (region = br, highlights = campaign(href(region))) =>
  `<html>${highlights}<section data-nuuvem-lazy-load-url="${sellersEntry(region).url}"></section></html>`;
const cards = promo.match(/<article[\s\S]*<\/article>/)?.[0] ?? "";
const best = (content = cards) => `<section id="home-products-best-sellers">${content}</section>`;
const parse = (body: string, entry: PlanEntry, region = br, fetchedAt = now) =>
  nuuvemAdapter.parseListing(body, region, entry, fetchedAt);

describe("nuuvem storefront", () => {
  it("uses only the direct regional homepage and best-seller endpoints as roots", () => {
    expect(adapterFor("nuuvem")).toBe(nuuvemAdapter);
    expect(nuuvemAdapter).toMatchObject({
      route: "scrape",
      fetchStep: "direct",
      apiSellable: true,
    });
    expect(nuuvemAdapter.listingPlan(br).map((entry) => entry.url)).toEqual([
      "https://www.nuuvem.com/br-en",
      "https://www.nuuvem.com/br-en/home/best-sellers",
    ]);
    expect(nuuvemProductUrl("br", "bioshock-the-collection")).toBe(
      "https://www.nuuvem.com/br-en/item/bioshock-the-collection",
    );
    expect(nuuvemProductUrl("us", "bundle/some-bundle")).toBe(
      "https://www.nuuvem.com/us-en/bundle/some-bundle",
    );
  });

  it("preserves the advertised campaign query and ignores banners, duplicates and foreign URLs", () => {
    const highlights = [
      campaign(href()),
      campaign(href()),
      campaign(href(us)),
      campaign(href().replace("www.nuuvem.com", "example.com"), EXCLUDED),
      campaign(href() + "&amp;redirect=https://example.com"),
      campaign(href()).replace("campaign-", "banner-"),
    ].join("");
    expect(parse(home(br, highlights), homeEntry(br)).next).toMatchObject([
      { key: `nuuvem:br:campaign:${ID}`, url: href().replace("&amp;", "&") },
    ]);
    expect(() => parse(home(us), homeEntry(br))).toThrow(/regional widgets/);
  });

  it("distinguishes an empty campaign response from a missing required widget or a refusal", () => {
    const [entry] = parse(home(), homeEntry(br)).next!;
    expect(parse("", entry)).toMatchObject({ offers: [], confirmedEmpty: true });
    expect(parse(`<section id="banner-${ID}"></section>`, entry)).toMatchObject({
      offers: [],
      confirmedEmpty: true,
    });
    expect(() => parse("<html>challenge</html>", entry)).toThrow(/without its widget/);
    expect(() => parse(`<section id="campaign-${ID}"></section>`, entry)).toThrow(/without cards/);
    expect(() => parse("", sellersEntry(br))).toThrow(/without its widget/);
    expect(classifyNuuvem({ status: 403 })).toBe("blocked");
    expect(classifyNuuvem({ status: 429 })).toBe("blocked");
    expect(classifyNuuvem({ status: 302 })).toBe("blocked");
    expect(classifyNuuvem({ status: 404 })).toBe("broken");
  });

  it("keeps precise widget prices and skips an expired discount", () => {
    const result = parse(best(), sellersEntry(br));
    expect(result.rejected).toEqual([]);
    expect(result.offers[0]).toMatchObject({
      productId: "563ba53769702d0c6b004c3d",
      status: "priced",
      currency: "BRL",
      initialMinor: 5599,
      finalMinor: 839,
      discountPercent: 85,
      saleEndsAt: saleEnd,
      meta: {
        kind: "game",
        slug: "darksiders-ii-deathinitive-edition",
        title: "Darksiders II: Deathinitive Edition",
      },
    });
    expect(
      parse(best(), sellersEntry(br), br, saleEnd).offers.map((offer) => offer.productId),
    ).not.toContain("563ba53769702d0c6b004c3d");
  });

  it.each([
    ["an ended card first", [-1, 1], [0]],
    ["an ended card last", [1, -1], [0]],
    ["only an active card", [1], [0]],
    ["only an ended card", [-1], []],
  ])("reads a free product with %s", (_, ends, prices) => {
    const card = best().match(/<article[\s\S]*?<\/article>/)?.[0] ?? "";
    const widgetCards = ends.map((hours) =>
      card
        .replace(
          "2026-12-04T23:59:59.000-03:00",
          new Date(saleEnd + hours * 3_600_000).toISOString(),
        )
        .replace("&quot;iv&quot;:8,", "&quot;iv&quot;:0,")
        .replace("&quot;v&quot;:839}", "&quot;v&quot;:0}")
        .replace("&quot;price&quot;:8.39,", "&quot;price&quot;:0,"),
    );
    const widget = best(widgetCards.join(""));
    const { offers, rejected } = parse(widget, sellersEntry(br), br, saleEnd);
    expect(rejected).toEqual([]);
    expect(offers.map((offer) => offer.status === "priced" && offer.finalMinor)).toEqual(prices);
  });

  it("requires current best sellers in both regions and checks a featured campaign", async () => {
    const read = async (entry: PlanEntry) => {
      const region = entry.key.includes(":us:") ? us : br;
      const regional =
        region === br
          ? cards
          : cards.replaceAll("/br-en/", "/us-en/").replaceAll("&quot;BRL&quot;", "&quot;USD&quot;");
      if (entry.key === homeEntry(region).key) return home(region);
      if (entry.key === sellersEntry(region).key) return best(regional);
      return `<section id="campaign-${ID}">${regional}</section>`;
    };
    expect(await nuuvemCanary(read, now)).toMatchObject({
      failures: [],
      storeCalls: 6,
      productsChecked: 80,
    });
    expect((await nuuvemCanary(read, Date.parse("2026-12-31T00:00:00Z"))).failures).toEqual([
      "br: only 0 current prices in best sellers",
      "us: only 0 current prices in best sellers",
    ]);
  });
});

describe("nuuvem cards", () => {
  it("skips products such as gift cards", () => {
    const minecraft = "62f3c54f65d8fa7046eea12d";
    const darksiders = "563ba53769702d0c6b004c3d";
    const deathStranding = "62449220b193230016108780";
    const appStore = "6488b67b0c01280b1216f5a4";
    const offerIds = (html: string) =>
      parseCards(html, br)
        .offers.map((offer) => offer.productId)
        .sort();
    const genre = (value: string) => `&quot;genre&quot;:&quot;${value}&quot;`;
    const reclassified = catalog
      .replace(genre("Digital Gift Card"), genre("Action"))
      .replace(genre("Adventure"), genre("Digital Gift Card"));

    expect(offerIds(catalog)).toEqual([minecraft, darksiders, deathStranding].sort());
    expect(offerIds(reclassified)).toEqual([minecraft, darksiders, appStore].sort());
  });

  it("marks an unavailable card and rejects one in another currency or with a broken price", () => {
    const parsed = parseCards(segaUs, us);
    expect(parsed.offers).toEqual([
      expect.objectContaining({ productId: "56c611bff372802d5f007905", status: "unavailable" }),
    ]);
    expect(parseCards(promo, us).rejected[0]).toEqual({
      productId: "563ba53769702d0c6b004c3d",
      reason: "currency_mismatch",
    });
    const broken = promo.replace("&quot;iv&quot;:8,", "&quot;iv&quot;:9,");
    expect(parseCards(broken, br).rejected).toEqual([
      { productId: "563ba53769702d0c6b004c3d", reason: "unreadable_price" },
    ]);
    const badBase = promo.replace('data-base-price="{', 'data-base-price="x{');
    expect(parseCards(badBase, br).rejected).toEqual([
      { productId: "563ba53769702d0c6b004c3d", reason: "unreadable_price" },
    ]);
    const noBase = promo.replace(/ data-base-price="[^"]*"/, "");
    expect(parseCards(noBase, br).rejected).toEqual([
      { productId: "563ba53769702d0c6b004c3d", reason: "sale_without_base_price" },
    ]);
    const badId = promo.replace(
      'data-product-id="563ba53769702d0c6b004c3d"',
      'data-product-id="<script>x</script>"',
    );
    expect(parseCards(badId, br).rejected).toEqual([{ productId: "?", reason: "bad_id" }]);
  });

  it("keeps bundles and DLC sold at /item/ out of game links by name", () => {
    const kinds = new Map(
      parseCards(publisher2k, br).offers.map((offer) => [offer.meta?.title, offer.meta?.kind]),
    );
    expect(kinds.get("Mafia: Trilogy")).toBe("bundle");
    expect(kinds.get("Borderlands Collection: Pandora's Box")).toBe("bundle");
    const promoKinds = new Map(
      parseCards(promo, br).offers.map((offer) => [offer.meta?.title, offer.meta?.kind]),
    );
    expect(promoKinds.get("Complete Cossacks 3 Experience")).toBe("bundle");
    expect([...kinds.values()]).toContain("game");
  });
});
