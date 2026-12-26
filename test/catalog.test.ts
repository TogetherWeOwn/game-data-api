import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { IgdbClient } from "../src/catalog/igdb";
import type { IgdbGame } from "../src/catalog/model";
import { catalogHealth, runCatalogRefresh, scheduleCatalogRefresh } from "../src/catalog/refresh";
import { fetchStorePage } from "../src/catalog/stores";
import {
  getGame,
  importIgdbGames,
  importStoreGames,
  readGameMetadata,
  resolveExternalGameId,
  searchGames,
} from "../src/catalog/repository";
import { applyOffers } from "../src/prices/refresh";
import { eshopAdapter } from "../src/stores/eshop/adapter";
import { parseAlgoliaResults, parsePriceApi, parseSolrPage } from "../src/stores/eshop/parse";
import { ESHOP_REGIONS } from "../src/stores/eshop/plan";
import { call, createAccount } from "./helpers";
import externalGamesFixture from "./fixtures/catalog/igdb-external-games.json";
import externalGamesRecording from "./fixtures/catalog/igdb-external-games-recorded.json";
import gamesFixture from "./fixtures/catalog/igdb-games.json";
import tokenFixture from "./fixtures/catalog/twitch-token.json";
import usIndex from "./fixtures/eshop/algolia-slice-us.json";
import usSlugIndex from "./fixtures/eshop/algolia-slugs-us.json";
import gbPrices from "./fixtures/eshop/price-api-gb.json";
import gbIndex from "./fixtures/eshop/solr-en-gb.json";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const gameFixture: IgdbGame = {
  external_id: "1942",
  name: "The Witcher 3: Wild Hunt",
  metadata: {
    first_release_date: null,
    genres: ["Adventure", "Role-playing (RPG)"],
    platforms: [],
    cover_image_id: "co1wyy",
    screenshot_image_ids: ["mnljdjtrh44x4snmierh", "em1y2ugcwy2myuhvb9db"],
  },
  external_ids: [
    { provider: "epic", external_id: "fixture-epic-offer" },
    { provider: "eshop", external_id: "70010000000000" },
    { provider: "gog", external_id: "1207664663" },
    { provider: "psn", external_id: "UP0000-CUSA00000_00-FIXTURE000000000" },
    { provider: "steam", external_id: "292030" },
    { provider: "xbox", external_id: "BRVF7Z9QQ2G6" },
  ],
};

describe("IGDB client", () => {
  afterEach(() => vi.useRealTimers());

  it("uses client credentials, caches its bearer token and paces bulk game and external ID reads", async () => {
    const calls: number[] = [];
    let tokenRequests = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      if (url.hostname === "id.twitch.tv") {
        tokenRequests++;
        expect(url.search).toBe("");
        expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
          client_id: "fixture-client-a",
          client_secret: "test-secret",
          grant_type: "client_credentials",
        });
        return Response.json(tokenFixture);
      }
      calls.push(Date.now());
      const headers = new Headers(init?.headers);
      expect(headers.get("Client-ID")).toBe("fixture-client-a");
      expect(headers.get("Authorization")).toBe("Bearer fixture-app-token");
      if (url.pathname === "/v4/games") {
        expect(init?.body).toMatch(/\bfields [^;]*\burl\b[^;]*;/);
        expect(init?.body).toMatch(/where id > (0|1942); sort id asc; limit 100;/);
        expect(init?.body).toContain("cover.image_id,screenshots.image_id");
        return Response.json(String(init?.body).includes("> 0;") ? gamesFixture : []);
      }
      expect(url.pathname).toBe("/v4/external_games");
      expect(init?.body).toContain("where game = (1942) & id > 0; sort id asc; limit 500;");
      return Response.json(externalGamesFixture);
    };

    const client = new IgdbClient("fixture-client-a", "test-secret", fetcher);
    expect(await client.page(0)).toEqual({ games: [gameFixture], nextCursor: null });
    expect(await client.page(1942)).toEqual({ games: [], nextCursor: null });
    expect(calls).toHaveLength(3);
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(1_000);
    expect(calls[2] - calls[1]).toBeGreaterThanOrEqual(1_000);
    expect(tokenRequests).toBe(1);
  });

  it("walks external-game pages and deduplicates IDs before advancing the game cursor", async () => {
    const externalRow = { game: 100, uid: "292030", external_game_source: { name: "Steam" } };
    const queries: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "id.twitch.tv") return Response.json(tokenFixture);
      const query = String(init?.body);
      queries.push(query);
      if (url.pathname === "/v4/games") {
        return Response.json(
          Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `Game ${i + 1}` })),
        );
      }
      if (query.includes("id > 0")) {
        return Response.json([
          { ...externalRow, id: 1, game: 1, uid: "910001" },
          { ...externalRow, id: 2, game: 1, uid: "910002" },
          ...Array.from({ length: 498 }, (_, i) => ({ ...externalRow, id: i + 3 })),
        ]);
      }
      return Response.json([
        { ...externalRow, id: 501 },
        { id: 502, game: 100, uid: "70010000000000", url: "https://ec.nintendo.com/example" },
        { id: 503, game: 100, uid: "unknown-id", url: "broken url" },
        { ...externalRow, id: 504, game: 1, uid: "910002" },
        { ...externalRow, id: 505, game: 1, uid: "910003" },
      ]);
    };

    const { games, nextCursor } = await new IgdbClient(
      "fixture-pagination-client",
      "test-secret",
      fetcher,
    ).page(0);
    expect(nextCursor).toBe(100);
    expect(queries[2]).toContain("id > 500");
    expect(games[0].external_ids).toEqual([
      { provider: "steam", external_id: "910001" },
      { provider: "steam", external_id: "910002" },
      { provider: "steam", external_id: "910003" },
    ]);
    expect(games.at(-1)?.external_ids).toEqual([
      { provider: "eshop", external_id: "70010000000000" },
      { provider: "steam", external_id: "292030" },
    ]);
  });

  it("re-authenticates once when Twitch revokes the cached access token", async () => {
    let tokenRequests = 0;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("id.twitch.tv")) {
        tokenRequests++;
        return Response.json({ ...tokenFixture, access_token: `test-token-${tokenRequests}` });
      }
      if (new Headers(init?.headers).get("Authorization") === "Bearer test-token-1") {
        return new Response(null, { status: 401 });
      }
      return Response.json([]);
    };
    const client = new IgdbClient("fixture-client-b", "test-secret", fetcher);
    await expect(client.page(0)).resolves.toEqual({ games: [], nextCursor: null });
    expect(tokenRequests).toBe(2);
  });

  it("joins exact Nintendo references to priced US and GB titles through a keyed lookup after replay", async () => {
    const [us, , gb] = ESHOP_REGIONS;
    const gbTitle = "70010000033557";
    const usTitle = "70010000112254";
    const source = { external_game_source: { name: "Nintendo eShop" } };
    const gbUrl = eshopAdapter.productUrl(gbTitle, gb.code);
    const usUrl = eshopAdapter.productUrl(usTitle, us.code);
    const slug = "https://www.nintendo.com/store/products/disney-dreamlight-valley-switch/";
    const fakeHost = `https://www.nintendo.com.example/us/store/products/${gbTitle}/`;
    const gameRows = [
      {
        id: 501,
        name: "Disney Dreamlight Valley",
        url: "https://www.igdb.com/games/disney-dreamlight-valley",
        websites: [{ url: gbUrl }, { url: slug }, { url: fakeHost }],
      },
      { id: 502, name: "Granblue Fantasy: Relink - Endless Ragnarok (Standard Edition)" },
      { id: 503, name: "Ambiguous references" },
    ];
    const externalRows = [
      { id: 1, game: 501, uid: "2232608", url: gbUrl },
      { id: 2, game: 502, url: usUrl },
      { id: 3, game: 502, uid: Number(usTitle), url: usUrl, ...source },
      { id: 4, game: 503, uid: "70010000000691", url: gbUrl, ...source },
      {
        id: 5,
        game: 503,
        uid: "70010000000691",
        url: "https://ec.nintendo.com/GB/en/titles/70050000000583",
        ...source,
      },
      { id: 6, game: 503, url: "https://ec.nintendo.com/GB/en/titles/70050000000583", ...source },
      { id: 7, game: 503, uid: "70070000027899", ...source },
      { id: 8, game: 503, uid: "disney-dreamlight-valley-switch", url: slug },
      { id: 9, game: 503, url: fakeHost, ...source },
      {
        id: 10,
        game: 503,
        url: `https://www.nintendo.com/us/store/products/bundle-${gbTitle}/?nsuid=${gbTitle}`,
        ...source,
      },
      {
        id: 11,
        game: 503,
        url: "https://www.nintendo.com/en-gb/Games/Nintendo-Switch-download-software/RIVE-Ultimate-Edition-1025152.html",
        ...source,
      },
    ];
    const fetcher: typeof fetch = async (input) => {
      const { hostname, pathname } = new URL(String(input));
      if (hostname === "id.twitch.tv") return Response.json(tokenFixture);
      return Response.json(pathname === "/v4/games" ? gameRows : externalRows);
    };
    const { games } = await new IgdbClient("fixture-nintendo-client", "test-secret", fetcher).page(
      500,
    );
    expect(games.map(({ external_ids }) => external_ids)).toEqual([
      [{ provider: "eshop", external_id: gbTitle }],
      [{ provider: "eshop", external_id: usTitle }],
      [],
    ]);

    const now = Date.parse("2026-12-05T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now + 3_600_000);
    const usBody = JSON.stringify({ results: [usIndex] });
    const gbBody = JSON.stringify(gbPrices);
    const gbOffer = parsePriceApi(gbBody, gb, now, [gbTitle]).offers.find(
      ({ productId }) => productId === gbTitle,
    );
    expect(gbOffer).toMatchObject({ status: "priced", currency: "GBP", finalMinor: 2009 });
    expect(
      parseSolrPage(JSON.stringify(gbIndex), gb).offers.find(
        ({ productId }) => productId === gbTitle,
      ),
    ).toMatchObject({ status: "priced", currency: "GBP" });
    await importIgdbGames(env.DB, games);
    await importIgdbGames(env.DB, games);
    for (const [region, body, offer, url] of [
      [gb, gbBody, gbOffer, gbUrl],
      [
        us,
        usBody,
        parseAlgoliaResults(usBody, us, now).offers.find(({ productId }) => productId === usTitle),
        usUrl,
      ],
    ] as const) {
      if (!offer || offer.status !== "priced")
        throw new Error(`Fixture is missing a ${region.code} price`);
      await applyOffers(env, eshopAdapter, {
        region: region.code,
        checkKey: "eshop-catalog-test",
        fetchedAt: now,
        bodyHash: "fixture",
        offers: [offer],
        unconfirmedIds: [],
        rawResponses: [{ url, body }],
      });
    }

    const { key } = await createAccount({ plan: "free" });
    for (const [productId, region, url] of [
      [gbTitle, "gb", gbUrl],
      [usTitle, "us", usUrl],
    ]) {
      const lookup = await call(`/v1/games/external/eshop/${productId}`, { key });
      expect(lookup.status).toBe(200);
      const { data } = await lookup.json<{
        data: { id: string; external_ids: { eshop: string[] } };
      }>();
      expect(data.external_ids.eshop).toEqual([productId]);
      const prices = await call(`/v1/games/${data.id}/prices?region=${region}`, { key });
      expect(prices.status).toBe(200);
      expect(await prices.json()).toMatchObject({
        data: {
          attribution: { source: "IGDB" },
          offers: [{ store: "eshop", productId, region, storeUrl: url, status: "priced" }],
        },
      });
    }
    for (const id of [
      "2232608",
      "70010000000691",
      "70050000000583",
      "70070000027899",
      "disney-dreamlight-valley-switch",
    ]) {
      expect((await call(`/v1/games/external/eshop/${id}`, { key })).status).toBe(404);
    }
  });

  it("joins four verified Nintendo slug references to their priced US Switch listings", async () => {
    const [disney, hollowKnight, stardew, celeste] = usSlugIndex.hits;
    const nintendo = "https://www.nintendo.com";
    const gameRows = [
      { id: 14593, name: hollowKnight.title },
      {
        id: 17000,
        name: stardew.title,
        websites: [{ url: `${nintendo}/games/detail/${stardew.urlKey}/` }],
      },
      { id: 26226, name: celeste.title },
      {
        id: 198506,
        name: disney.title,
        websites: [{ url: `${nintendo}/store/products/${disney.urlKey}/` }],
      },
      { id: 365702, name: hollowKnight.title, websites: [{ url: nintendo + hollowKnight.url }] },
    ];
    const externalRows = [
      { id: 1, game: 14593, uid: hollowKnight.urlKey, url: nintendo + hollowKnight.url },
      {
        id: 2,
        game: 26226,
        uid: celeste.urlKey,
        url: `${nintendo}/games/detail/${celeste.urlKey}/`,
      },
      { id: 3, game: 198506, uid: "70010000033557", url: nintendo + disney.url },
      { id: 4, game: 365702, uid: hollowKnight.nsuid, url: nintendo + hollowKnight.url },
      { id: 5, game: 14593, uid: "70010000003207", url: nintendo + hollowKnight.url },
    ];
    const fetcher: typeof fetch = async (input) => {
      const { hostname, pathname } = new URL(String(input));
      if (hostname === "id.twitch.tv") return Response.json(tokenFixture);
      return Response.json(pathname === "/v4/games" ? gameRows : externalRows);
    };
    const { games } = await new IgdbClient("fixture-nintendo-slugs", "test-secret", fetcher).page(
      0,
    );
    const products = [hollowKnight.nsuid, stardew.nsuid, celeste.nsuid, disney.nsuid];
    expect(games.map(({ external_ids }) => external_ids)).toEqual([
      ...products.map((external_id) => [{ provider: "eshop", external_id }]),
      [],
    ]);

    await importIgdbGames(env.DB, games);
    await importIgdbGames(env.DB, games);
    const [us] = ESHOP_REGIONS;
    const now = Date.parse("2026-12-05T06:26:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now + 3_600_000);
    const body = JSON.stringify({ results: [usSlugIndex] });
    const { offers } = parseAlgoliaResults(body, us, now);
    expect(offers).toHaveLength(4);
    await applyOffers(env, eshopAdapter, {
      region: us.code,
      checkKey: "eshop-slug-test",
      fetchedAt: now,
      bodyHash: "fixture",
      offers,
      unconfirmedIds: [],
      rawResponses: [{ url: nintendo, body }],
    });

    const { key } = await createAccount({ plan: "free" });
    for (const [index, productId] of products.entries()) {
      const lookup = await call(`/v1/games/external/eshop/${productId}`, { key });
      expect(lookup.status).toBe(200);
      const { data } = await lookup.json<{
        data: { id: string; external_ids: { igdb: string[]; eshop: string[] } };
      }>();
      expect(data.external_ids).toMatchObject({
        igdb: [games[index].external_id],
        eshop: [productId],
      });
      const prices = await call(`/v1/games/${data.id}/prices?region=us`, { key });
      expect(prices.status).toBe(200);
      expect(await prices.json()).toMatchObject({
        data: {
          attribution: { source: "IGDB" },
          offers: [
            {
              store: "eshop",
              productId,
              region: "us",
              price: { currency: "USD" },
              status: "priced",
              storeUrl: eshopAdapter.productUrl(productId, "us"),
            },
          ],
        },
      });
    }
    expect((await call("/v1/games/external/eshop/70010000003207", { key })).status).toBe(404);
  });

  it("rejects unverified Nintendo slug paths and slug-only UIDs", async () => {
    const paths = [
      "https://www.nintendo.com/en-ca/store/products/hollow-knight-switch/",
      "https://www.nintendo.com/en-gb/store/products/hollow-knight-switch/",
      "https://www.nintendo.com/us/store/products/hollow-knight-nintendo-switch-2-edition-switch-2/",
      "https://www.nintendo.com/us/store/products/hollow-knight-silksong-switch/",
      "https://www.nintendo.com/us/store/products/hollow-knight-nintendo-switch-2-edition-upgrade-pack-switch-2/",
      "https://www.nintendo.com/us/store/products/unknown-switch/?nsuid=70010000003208",
      "https://www.nintendo.com.example/us/store/products/hollow-knight-switch/",
      "https://user@www.nintendo.com/us/store/products/hollow-knight-switch/",
      "http://www.nintendo.com/us/store/products/hollow-knight-switch/",
    ];
    const fetcher: typeof fetch = async (input) => {
      const { hostname, pathname } = new URL(String(input));
      if (hostname === "id.twitch.tv") return Response.json(tokenFixture);
      if (pathname === "/v4/games") {
        return Response.json([
          { id: 14593, name: "Hollow Knight", websites: paths.map((url) => ({ url })) },
        ]);
      }
      return Response.json([
        {
          id: 1,
          game: 14593,
          uid: "hollow-knight-switch",
          external_game_source: { name: "Nintendo eShop" },
        },
      ]);
    };
    const { games } = await new IgdbClient(
      "fixture-rejected-nintendo-slugs",
      "test-secret",
      fetcher,
    ).page(0);
    expect(games[0].external_ids).toEqual([]);
  });
});

describe("official store data", () => {
  it("extracts numeric Steam app IDs and decodes storefront title entities", async () => {
    const fetcher: typeof fetch = async () =>
      Response.json({
        items: [
          {
            logo: "https://cdn.fastly.steamstatic.com/store_item_assets/steam/apps/12345/header.jpg",
            name: "À &amp; B: &#x1F680;",
          },
          { logo: "https://cdn.fastly.steamstatic.com/steam/apps/12346/header.jpg", name: null },
          {
            logo: "https://cdn.fastly.steamstatic.com/steam/subs/12347/header.jpg",
            name: "Bundle",
          },
        ],
      });
    expect(await fetchStorePage("steam", 100, fetcher)).toEqual({
      games: [
        { external_id: "12345", name: "À & B: 🚀" },
        { external_id: "12346", name: "Steam App 12346" },
      ],
      nextCursor: 200,
    });
  });

  it("ends a resumed GOG sweep if its last page moved earlier", async () => {
    const fetcher: typeof fetch = async () => Response.json({ products: [], pages: 66 });
    expect(await fetchStorePage("gog", 67, fetcher)).toEqual({ games: [], nextCursor: null });
    await expect(fetchStorePage("gog", 66, fetcher)).rejects.toThrow("invalid_gog_catalog");
  });

  it.each([
    {
      title: "empty first page",
      fetcher: async () => Response.json({ items: [] }),
      error: "invalid_steam_index",
    },
    {
      title: "missing IDs",
      fetcher: async () => Response.json({ items: [{ name: "No ID" }] }),
      error: "invalid_store_page",
    },
    {
      title: "wrong response format",
      fetcher: async () => new Response("<html/>"),
      error: "invalid_upstream_json",
    },
    {
      title: "transport failure",
      fetcher: async () => {
        throw new Error("unreachable");
      },
      error: "upstream_unreachable",
    },
    {
      title: "redirect",
      fetcher: async () => new Response(null, { status: 302 }),
      error: "upstream_http_302",
    },
  ])("rejects $title without applying a Steam page", async ({ fetcher, error }) => {
    await expect(fetchStorePage("steam", 0, fetcher)).rejects.toThrow(error);
  });
});

describe("catalog persistence", () => {
  it("does not rewrite an IGDB game when only its metadata key order changes", async () => {
    const original = {
      external_id: "87654321",
      name: "Tracked catalog fixture",
      metadata: { first_release_date: null, genres: ["Adventure"], platforms: ["PC"] },
      external_ids: [],
    };
    await importIgdbGames(env.DB, [original], {}, { observedAt: 1 });
    await importIgdbGames(
      env.DB,
      [
        {
          ...original,
          metadata: { platforms: ["PC"], genres: ["Adventure"], first_release_date: null },
        },
      ],
      {},
      { observedAt: 2 },
    );
    expect(
      await env.DB.prepare("SELECT igdb_metadata_at FROM games WHERE display_name = ?")
        .bind(original.name)
        .first("igdb_metadata_at"),
    ).toBe(1);
  });

  it("preserves stable IDs and slug history when a store renames a game", async () => {
    await importStoreGames(env.DB, "steam", [{ external_id: "10001", name: "A & B: Old Name" }]);
    const id = await resolveExternalGameId(env.DB, "steam", "10001");
    await importStoreGames(env.DB, "steam", [{ external_id: "10001", name: "A & B II" }]);
    const old = await getGame(env.DB, { slug: "a-b-old-name" });
    expect(old).toMatchObject({ id, slug: "a-b-ii" });
    expect(await getGame(env.DB, { slug: "a-b-ii" })).toEqual(old);
    expect(await searchGames(env.DB, "  A & B ", 10)).toEqual([old]);
    expect(await searchGames(env.DB, "%", 10)).toEqual([]);

    await importStoreGames(env.DB, "gog", [{ external_id: "10002", name: "A & B: Old Name" }]);
    const collision = await getGame(env.DB, { provider: "gog", external_id: "10002" });
    expect(collision?.slug).toBe(`game-${collision?.id}`);
    expect(await getGame(env.DB, { slug: "a-b-old-name" })).toEqual(old);
  });

  it("links only evidence-backed IDs, retains old API identities and restores a detached store mapping", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "292030", name: "Witcher Steam" },
      { external_id: "302000", name: "Same Name" },
    ]);
    await importStoreGames(env.DB, "gog", [
      { external_id: "1207664663", name: "Witcher GOG" },
      { external_id: "302001", name: "Same Name" },
    ]);
    const steamId = await resolveExternalGameId(env.DB, "steam", 292030);
    const gogId = await resolveExternalGameId(env.DB, "gog", "1207664663");
    expect(await resolveExternalGameId(env.DB, "steam", 302000)).not.toBe(
      await resolveExternalGameId(env.DB, "gog", 302001),
    );

    await importIgdbGames(env.DB, [gameFixture]);
    const id = await resolveExternalGameId(env.DB, "igdb", 1942);
    expect(id).toBeTruthy();
    expect(await getGame(env.DB, { id: steamId! })).toMatchObject({ id, display_source: "igdb" });
    expect(await getGame(env.DB, { id: gogId! })).toMatchObject({ id });
    expect(await getGame(env.DB, { slug: "witcher-steam" })).toMatchObject({ id });
    expect((await getGame(env.DB, { id: id! }))?.mappings).toHaveLength(7);

    await importStoreGames(env.DB, "steam", [{ external_id: "292030", name: "New Witcher Steam" }]);
    expect(await resolveExternalGameId(env.DB, "steam", 292030)).toBe(id);
    await importIgdbGames(env.DB, [
      {
        ...gameFixture,
        external_ids: gameFixture.external_ids.filter(
          ({ provider }) => provider !== "steam" && provider !== "eshop",
        ),
      },
    ]);
    expect(await resolveExternalGameId(env.DB, "steam", 292030)).toBe(steamId);
    expect(await resolveExternalGameId(env.DB, "eshop", "70010000000000")).toBeNull();
    expect(await getGame(env.DB, { slug: "witcher-steam" })).toMatchObject({
      id: steamId,
      slug: "new-witcher-steam",
    });
    expect(await resolveExternalGameId(env.DB, "igdb", 1942)).toBe(id);
  });

  it("keeps conflicting IGDB game identities separate", async () => {
    const mapping = { provider: "psn" as const, external_id: "TEST-COLLISION" };
    await importIgdbGames(env.DB, [
      { ...gameFixture, external_id: "12341", name: "Original", external_ids: [mapping] },
      { ...gameFixture, external_id: "12342", name: "Remaster", external_ids: [mapping] },
    ]);
    const original = await resolveExternalGameId(env.DB, "igdb", 12341);
    const remaster = await resolveExternalGameId(env.DB, "igdb", 12342);
    expect(original).not.toBe(remaster);
    expect(await resolveExternalGameId(env.DB, "psn", "TEST-COLLISION")).toBe(original);

    await importIgdbGames(env.DB, [
      { ...gameFixture, external_id: "12341", name: "Original", external_ids: [] },
      { ...gameFixture, external_id: "12342", name: "Remaster", external_ids: [mapping] },
    ]);
    expect(await resolveExternalGameId(env.DB, "psn", "TEST-COLLISION")).toBe(remaster);
  });
});

describe("catalog refresh", () => {
  it("seeds scheduled Steam and GOG pages, skips unchanged imports and keeps IGDB disabled", async () => {
    const send = vi.fn(async () => {});
    const bindings = { DB: env.DB, REFRESH_QUEUE: { send } as unknown as Queue };
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "catalog.gog.com") {
        expect(url.searchParams.get("productType")).toBe("in:game");
        return Response.json({ pages: 1, products: [{ id: "1511212118", title: "#DRIVE Rally" }] });
      }
      expect(url.hostname).toBe("store.steampowered.com");
      expect(url.searchParams.get("json")).toBe("1");
      if (url.searchParams.get("start") !== "0") return Response.json({ items: [] });
      return Response.json({
        items: [
          {
            name: "A &amp; B",
            logo: "https://cdn.fastly.steamstatic.com/steam/apps/396420/header.jpg",
          },
        ],
      });
    };

    await scheduleCatalogRefresh(bindings);
    expect(send).toHaveBeenLastCalledWith({ kind: "catalog.refresh" });
    await runCatalogRefresh(bindings, fetcher);
    await runCatalogRefresh(bindings, fetcher);
    expect(await catalogHealth(bindings)).toMatchObject({
      steam: { status: "ready", mapped_count: expect.any(Number) },
      gog: { status: "ready", mapped_count: expect.any(Number) },
      igdb: { status: "disabled: no credentials" },
    });
    const steam = await getGame(env.DB, { provider: "steam", external_id: "396420" });
    expect(steam).toMatchObject({ display_name: "A & B" });
    expect(await resolveExternalGameId(env.DB, "gog", "1511212118")).toBeTruthy();

    await env.DB.prepare("UPDATE catalog_refresh SET next_at=0 WHERE source='steam'").run();
    await env.DB.prepare(`
      CREATE TRIGGER reject_game_update BEFORE UPDATE ON games BEGIN SELECT RAISE(FAIL, 'unchanged page rewrote game'); END
    `).run();
    await runCatalogRefresh(bindings, fetcher);
    expect(await catalogHealth(bindings)).toMatchObject({ steam: { status: "ready" } });
    expect(await getGame(env.DB, { provider: "steam", external_id: "396420" })).toEqual(steam);
    await env.DB.prepare("DROP TRIGGER reject_game_update").run();
  });

  it("checks the resume cursor and rate-limit backoff after an upstream failure", async () => {
    await env.DB.prepare(`
      UPDATE catalog_refresh SET cursor = 200, failures = 0,
        next_at = CASE WHEN source = 'steam' THEN 0 ELSE 9999999999999 END
    `).run();
    const fetcher: typeof fetch = async (input) => {
      expect(new URL(String(input)).searchParams.get("start")).toBe("200");
      return new Response(null, { status: 429 });
    };
    const bindings = { DB: env.DB, REFRESH_QUEUE: { send: vi.fn() } as unknown as Queue };
    const now = Date.now();
    await runCatalogRefresh(bindings, fetcher);
    expect(
      await env.DB.prepare(
        "SELECT cursor, next_at, failures FROM catalog_refresh WHERE source='steam'",
      ).first(),
    ).toMatchObject({ cursor: 200, failures: 1, next_at: expect.any(Number) });
    expect(
      await env.DB.prepare(
        "SELECT next_at FROM catalog_refresh WHERE source='steam'",
      ).first<number>("next_at"),
    ).toBeGreaterThanOrEqual(now + 900_000);
    expect(await catalogHealth(bindings)).toMatchObject({
      steam: { status: "degraded", error: "upstream_http_429" },
    });
  });
});

it("imports the IGDB fixture through a credential-enabled queue refresh", async () => {
  const gameUrl = "https://www.igdb.com/games/the-witcher-3-wild-hunt";
  await env.DB.prepare(`
    UPDATE catalog_refresh SET cursor = 0, failures = 0,
      next_at = CASE WHEN source = 'igdb' THEN 0 ELSE 9999999999999 END
  `).run();
  const bindings = {
    DB: env.DB,
    REFRESH_QUEUE: { send: vi.fn() } as unknown as Queue,
    IGDB_CLIENT_ID: "fixture-queue-client",
    IGDB_CLIENT_SECRET: "fixture-queue-secret",
  };
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "id.twitch.tv") return Response.json(tokenFixture);
    if (url.pathname === "/v4/games")
      return Response.json([
        { ...gamesFixture[0], url: gameUrl },
        {
          id: 1943,
          name: "Fixture with an invalid URL",
          url: "https://www.igdb.com.example/games/invalid",
        },
      ]);
    if (url.pathname === "/v4/external_games") return Response.json(externalGamesRecording);
    throw new Error("Unexpected catalog source");
  };

  await runCatalogRefresh(bindings, fetcher);
  expect(await catalogHealth(bindings)).toMatchObject({
    igdb: { enabled: true, status: "ready", mapped_count: expect.any(Number) },
  });
  const linked = await getGame(env.DB, { provider: "steam", external_id: "292030" });
  expect(linked).toMatchObject({ display_name: gameFixture.name, display_source: "igdb" });
  expect(readGameMetadata(linked!)).toHaveProperty("igdb_game_url", gameUrl);
  const invalid = await getGame(env.DB, { provider: "igdb", external_id: "1943" });
  expect(readGameMetadata(invalid!)).not.toHaveProperty("igdb_game_url");
  expect(linked?.mappings).toEqual([
    { provider: "gog", external_id: "1207664643" },
    { provider: "gog", external_id: "1207664663" },
    { provider: "igdb", external_id: "1942" },
    { provider: "psn", external_id: "204794" },
    { provider: "steam", external_id: "292030" },
    { provider: "xbox", external_id: "BR765873CQJD" },
  ]);
});

it("backs off a credential-enabled IGDB import after HTTP 429", async () => {
  await env.DB.prepare(`
    UPDATE catalog_refresh SET cursor = 0, failures = 0,
      next_at = CASE WHEN source = 'igdb' THEN 0 ELSE 9999999999999 END
  `).run();
  const bindings = {
    DB: env.DB,
    REFRESH_QUEUE: { send: vi.fn() } as unknown as Queue,
    IGDB_CLIENT_ID: "fixture-backoff-client",
    IGDB_CLIENT_SECRET: "fixture-backoff-secret",
  };
  const fetcher: typeof fetch = async (input) =>
    String(input).includes("id.twitch.tv")
      ? Response.json(tokenFixture)
      : new Response(null, { status: 429 });
  const now = Date.now();

  await runCatalogRefresh(bindings, fetcher);
  expect(await catalogHealth(bindings)).toMatchObject({
    igdb: { enabled: true, status: "degraded", error: "upstream_http_429" },
  });
  const retry = await env.DB.prepare(
    "SELECT cursor, next_at, failures FROM catalog_refresh WHERE source='igdb'",
  ).first<{ cursor: number; next_at: number; failures: number }>();
  expect(retry).toMatchObject({ cursor: 0, failures: 1 });
  expect(retry?.next_at).toBeGreaterThanOrEqual(now + 900_000);
});

it("enqueues and dispatches a catalog refresh through the shared Worker handlers", async () => {
  await env.DB.prepare("UPDATE catalog_refresh SET next_at = 0").run();
  const send = vi.fn(async () => {});
  const queue = { send, sendBatch: vi.fn(async () => {}) } as unknown as Queue;
  const bindings = { ...env, REFRESH_QUEUE: queue };
  const controller = {
    cron: "7 * * * *",
    scheduledTime: Date.now(),
    noRetry() {},
  } as ScheduledController;
  await worker.scheduled(controller, bindings);
  expect(send).toHaveBeenCalledWith({ kind: "catalog.refresh" });

  await env.DB.batch([
    env.DB.prepare("UPDATE catalog_refresh SET next_at = 9999999999999"),
    env.DB.prepare("UPDATE catalog_refresh_lock SET owner = 'expired-lease', expires_at = 1"),
  ]);
  const ack = vi.fn();
  const message = {
    id: "catalog-message",
    body: { kind: "catalog.refresh" },
    attempts: 1,
    ack,
    retry: vi.fn(),
  };
  await worker.queue({ messages: [message] } as unknown as MessageBatch<unknown>, bindings);
  expect(ack).toHaveBeenCalledOnce();
  expect(
    await env.DB.prepare("SELECT owner, expires_at FROM catalog_refresh_lock").first(),
  ).toEqual({ owner: null, expires_at: 0 });
});
