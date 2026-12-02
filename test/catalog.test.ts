import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { IgdbClient } from "../src/catalog/igdb";
import type { IgdbGame } from "../src/catalog/model";
import { catalogHealth, runCatalogRefresh, scheduleCatalogRefresh } from "../src/catalog/refresh";
import { getGame, importIgdbGames, importStoreGames, resolveExternalGameId, searchGames } from "../src/catalog/repository";
import externalGamesFixture from "./fixtures/catalog/igdb-external-games.json";
import externalGamesRecording from "./fixtures/catalog/igdb-external-games-recorded.json";
import gamesFixture from "./fixtures/catalog/igdb-games.json";
import tokenFixture from "./fixtures/catalog/twitch-token.json";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const gameFixture: IgdbGame = {
  external_id: "1942",
  name: "The Witcher 3: Wild Hunt",
  metadata: { first_release_date: null, genres: ["Adventure", "Role-playing (RPG)"], platforms: [] },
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
          client_id: "fixture-client-a", client_secret: "test-secret", grant_type: "client_credentials",
        });
        return Response.json(tokenFixture);
      }
      calls.push(Date.now());
      const headers = new Headers(init?.headers);
      expect(headers.get("Client-ID")).toBe("fixture-client-a");
      expect(headers.get("Authorization")).toBe("Bearer fixture-app-token");
      if (url.pathname === "/v4/games") {
        expect(init?.body).toMatch(/where id > (0|1942); sort id asc; limit 100;/);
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
});

describe("catalog persistence", () => {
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
    expect(await resolveExternalGameId(env.DB, "steam", 302000))
      .not.toBe(await resolveExternalGameId(env.DB, "gog", 302001));

    await importIgdbGames(env.DB, [gameFixture]);
    const id = await resolveExternalGameId(env.DB, "igdb", 1942);
    expect(id).toBeTruthy();
    expect(await getGame(env.DB, { id: steamId! })).toMatchObject({ id, display_source: "igdb" });
    expect(await getGame(env.DB, { id: gogId! })).toMatchObject({ id });
    expect(await getGame(env.DB, { slug: "witcher-steam" })).toMatchObject({ id });
    expect((await getGame(env.DB, { id: id! }))?.mappings).toHaveLength(7);

    await importStoreGames(env.DB, "steam", [{ external_id: "292030", name: "New Witcher Steam" }]);
    expect(await resolveExternalGameId(env.DB, "steam", 292030)).toBe(id);
    await importIgdbGames(env.DB, [{ ...gameFixture, external_ids: gameFixture.external_ids.filter(({ provider }) => provider !== "steam" && provider !== "eshop") }]);
    expect(await resolveExternalGameId(env.DB, "steam", 292030)).toBe(steamId);
    expect(await resolveExternalGameId(env.DB, "eshop", "70010000000000")).toBeNull();
    expect(await getGame(env.DB, { slug: "witcher-steam" })).toMatchObject({ id: steamId, slug: "new-witcher-steam" });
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
      return Response.json({ items: [{ name: "A &amp; B", logo: "https://cdn.fastly.steamstatic.com/steam/apps/396420/header.jpg" }] });
    };

    await scheduleCatalogRefresh(bindings);
    expect(send).toHaveBeenLastCalledWith({ kind: "catalog.refresh" });
    await runCatalogRefresh(bindings, fetcher);
    await runCatalogRefresh(bindings, fetcher);
    expect(await catalogHealth(bindings)).toMatchObject({
      steam: { status: "ready", mapped_count: expect.any(Number) }, gog: { status: "ready", mapped_count: expect.any(Number) }, igdb: { status: "disabled: no credentials" },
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
    expect(await env.DB.prepare("SELECT cursor, next_at, failures FROM catalog_refresh WHERE source='steam'").first())
      .toMatchObject({ cursor: 200, failures: 1, next_at: expect.any(Number) });
    expect(await env.DB.prepare("SELECT next_at FROM catalog_refresh WHERE source='steam'").first<number>("next_at"))
      .toBeGreaterThanOrEqual(now + 900_000);
    expect(await catalogHealth(bindings)).toMatchObject({ steam: { status: "degraded", error: "upstream_http_429" } });
  });
});

it("imports the IGDB fixture through a credential-enabled queue refresh", async () => {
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
    if (url.pathname === "/v4/games") return Response.json(gamesFixture);
    if (url.pathname === "/v4/external_games") return Response.json(externalGamesRecording);
    throw new Error("Unexpected catalog source");
  };

  await runCatalogRefresh(bindings, fetcher);
  expect(await catalogHealth(bindings)).toMatchObject({ igdb: { enabled: true, status: "ready", mapped_count: expect.any(Number) } });
  const linked = await getGame(env.DB, { provider: "steam", external_id: "292030" });
  expect(linked).toMatchObject({ display_name: gameFixture.name, display_source: "igdb" });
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
  const fetcher: typeof fetch = async (input) => String(input).includes("id.twitch.tv")
    ? Response.json(tokenFixture)
    : new Response(null, { status: 429 });
  const now = Date.now();

  await runCatalogRefresh(bindings, fetcher);
  expect(await catalogHealth(bindings)).toMatchObject({
    igdb: { enabled: true, status: "degraded", error: "upstream_http_429" },
  });
  const retry = await env.DB.prepare("SELECT cursor, next_at, failures FROM catalog_refresh WHERE source='igdb'")
    .first<{ cursor: number; next_at: number; failures: number }>();
  expect(retry).toMatchObject({ cursor: 0, failures: 1 });
  expect(retry?.next_at).toBeGreaterThanOrEqual(now + 900_000);
});
