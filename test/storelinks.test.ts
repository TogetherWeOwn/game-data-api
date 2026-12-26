import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  getGame,
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../src/catalog/repository";
import {
  linkStoreProducts,
  matchProduct,
  storeProductsFromOffers,
} from "../src/catalog/storelinks";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("store links", () => {
  it("matches only exact slugs with the same name", () => {
    const bySlug = new Map([
      ["hades", { slug: "hades", game_id: "g-hades", search_name: "hades", same_name: 1 }],
      ["doom", { slug: "doom", game_id: "g-doom", search_name: "doom (1993)", same_name: 1 }],
      ["prey", { slug: "prey", game_id: "g-prey-2006", search_name: "prey", same_name: 2 }],
      [
        "prey-2017",
        { slug: "prey-2017", game_id: "g-prey-2017", search_name: "prey", same_name: 2 },
      ],
    ]);
    expect(matchProduct({ productId: "game/hades", title: "Hades", slug: "hades" }, bySlug)).toBe(
      "g-hades",
    );
    expect(
      matchProduct(
        { productId: "game/hades-deluxe", title: "Hades Deluxe", slug: "hades" },
        bySlug,
      ),
    ).toBeNull();
    expect(
      matchProduct({ productId: "game/doom", title: "DOOM", slug: "doom" }, bySlug),
    ).toBeNull();
    expect(matchProduct({ productId: "game/x", title: "Unknown", slug: "x" }, bySlug)).toBeNull();
    expect(
      matchProduct({ productId: "game/prey-2017", title: "Prey", slug: "prey-2017" }, bySlug),
    ).toBeNull();
    expect(
      matchProduct({ productId: "game/prey", title: "Prey", slug: "prey" }, bySlug),
    ).toBeNull();
  });

  it("matches the listed edition by title when the page slug names its base game", () => {
    const bySlug = new Map([
      ["hades", { slug: "hades", game_id: "g-hades", search_name: "hades", same_name: 1 }],
      [
        "hades-deluxe",
        {
          slug: "hades-deluxe",
          game_id: "g-hades-deluxe",
          search_name: "hades deluxe",
          same_name: 1,
        },
      ],
    ]);
    const cases = [
      { title: "Hades Deluxe", expected: "g-hades-deluxe" },
      { title: "Hades Deluxe Soundtrack", expected: null },
    ];

    for (const { title, expected } of cases) {
      expect(matchProduct({ productId: "game/hades-deluxe", title, slug: "hades" }, bySlug)).toBe(
        expected,
      );
    }
  });

  it("writes a link once, moves it with the match, and survives an IGDB refresh", async () => {
    await importStoreGames(env.DB, "steam", [{ external_id: "1145360", name: "Hades" }]);
    const hades = await resolveExternalGameId(env.DB, "steam", "1145360");
    const products = [
      { productId: "game/hades", title: "Hades", slug: "hades" },
      { productId: "game/no-such-game", title: "No Such Game", slug: "no-such-game" },
    ];

    expect(await linkStoreProducts(env.DB, "fanatical", products)).toEqual({
      linked: 1,
      written: 1,
      unmatched: 1,
      unlinked: 0,
    });
    expect(await resolveExternalGameId(env.DB, "fanatical", "game/hades")).toBe(hades);
    expect(await linkStoreProducts(env.DB, "fanatical", products)).toEqual({
      linked: 1,
      written: 0,
      unmatched: 1,
      unlinked: 0,
    });

    await importIgdbGames(env.DB, [
      {
        external_id: "113112",
        name: "Hades",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [{ provider: "steam", external_id: "1145360" }],
      },
    ]);
    expect(await resolveExternalGameId(env.DB, "fanatical", "game/hades")).not.toBeNull();
    const canonical = await getGame(env.DB, { provider: "igdb", external_id: "113112" });
    const viaFanatical = await getGame(env.DB, {
      provider: "fanatical",
      external_id: "game/hades",
    });
    expect(viaFanatical?.id).toBe(canonical?.id);
    expect(canonical?.mappings).toContainEqual({
      provider: "fanatical",
      external_id: "game/hades",
    });
    await importIgdbGames(env.DB, [
      {
        external_id: "113112",
        name: "Hades",
        metadata: { first_release_date: null, genres: [], platforms: [] },
        external_ids: [],
      },
    ]);
    expect(await resolveExternalGameId(env.DB, "fanatical", "game/hades")).not.toBeNull();
  });

  it("drops an inferred link once the product's name becomes ambiguous", async () => {
    await importStoreGames(env.DB, "gog", [{ external_id: "1207664663", name: "Ambiguous Title" }]);
    const product = {
      productId: "game/ambiguous-title",
      title: "Ambiguous Title",
      slug: "ambiguous-title",
    };
    expect(await linkStoreProducts(env.DB, "fanatical", [product])).toMatchObject({
      linked: 1,
      written: 1,
    });
    await importStoreGames(env.DB, "steam", [{ external_id: "990001", name: "Ambiguous Title" }]);
    expect(await linkStoreProducts(env.DB, "fanatical", [product])).toEqual({
      linked: 0,
      written: 0,
      unmatched: 1,
      unlinked: 1,
    });
    expect(await resolveExternalGameId(env.DB, "fanatical", "game/ambiguous-title")).toBeNull();
  });

  it("keeps game hints and explicit non-game observations", () => {
    expect(
      storeProductsFromOffers([
        {
          productId: "game/hades-deluxe",
          status: "no_price",
          meta: { kind: "game", title: "Hades Deluxe", slug: "hades-deluxe", parentSlug: "hades" },
        },
        {
          productId: "dlc/hades-ost",
          status: "no_price",
          meta: { kind: "dlc", title: "Hades OST", slug: "hades-ost" },
        },
        { productId: "x", status: "unavailable" },
      ]),
    ).toEqual([
      {
        productId: "game/hades-deluxe",
        title: "Hades Deluxe",
        slug: "hades-deluxe",
        parentSlug: "hades",
      },
      { productId: "dlc/hades-ost" },
    ]);
  });

  it("accepts Humble and Fanatical ids in the external id table", async () => {
    await importStoreGames(env.DB, "gog", [
      { external_id: "1207658924", name: "Unique Linked Title" },
    ]);
    expect(
      await linkStoreProducts(env.DB, "humble", [
        { productId: "uniquelinkedtitle_storefront", title: "Unique Linked Title" },
      ]),
    ).toEqual({ linked: 1, written: 1, unmatched: 0, unlinked: 0 });
    expect(await resolveExternalGameId(env.DB, "humble", "uniquelinkedtitle_storefront")).toBe(
      await resolveExternalGameId(env.DB, "gog", "1207658924"),
    );
  });
});

describe("provider ids (migration 0014)", () => {
  it("accepts any listed store id and rejects ids outside the format", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "990777", name: "Provider Format Game" },
    ]);
    const game = await resolveExternalGameId(env.DB, "steam", "990777");
    expect(
      await linkStoreProducts(env.DB, "allyouplay", [
        { productId: "36033", title: "Provider Format Game" },
      ]),
    ).toMatchObject({ linked: 1, written: 1 });
    expect(await resolveExternalGameId(env.DB, "allyouplay", "36033")).toBe(game);
    const insert = (provider: string) =>
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, 'x', ?2)",
      )
        .bind(provider, game)
        .run();
    await expect(insert("Bad-Id")).rejects.toThrow(/CHECK/);
    await expect(insert("")).rejects.toThrow(/CHECK/);
    await expect(insert("allyouplay\u0000x")).rejects.toThrow(/CHECK/);
  });
});
