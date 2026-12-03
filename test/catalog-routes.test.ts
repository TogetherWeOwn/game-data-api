import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { importIgdbGames, importStoreGames, resolveExternalGameId } from "../src/catalog/repository";
import { imageObjectKey } from "../src/images/mirror";
import { router } from "../src/index";
import { BASE, call, createAccount, migrate } from "./helpers";

let displayKey: string;
let mappingKey: string;
let gameId: string;

beforeAll(async () => {
  await migrate();
  displayKey = (await createAccount({ name: "Catalog display", plan: "internal" })).key;
  mappingKey = (await createAccount({ name: "Catalog mapping", plan: "pro" })).key;
  await importStoreGames(env.DB, "steam", [{ external_id: "532333", name: "Fixture Old Title" }]);
  await importStoreGames(env.DB, "steam", [{ external_id: "532333", name: "Fixture New Title" }]);
  await importIgdbGames(env.DB, [{
    external_id: "1933",
    name: "Fixture IGDB Display Name",
    metadata: {
      first_release_date: 1577836800, genres: ["Fixture Genre"], platforms: ["Fixture Platform"],
      cover_image_id: "co1wyy", screenshot_image_ids: ["sc2a"],
    },
    external_ids: [
      { provider: "epic", external_id: "namespace/offer" },
      { provider: "gog", external_id: "1951020810" },
    ],
  }]);
  gameId = (await resolveExternalGameId(env.DB, "igdb", 1933))!;
});

it("uses the account key and returns only IDs, mappings and attribution by default", async () => {
  const path = "/v1/games/external/epic/namespace%2Foffer";
  expect((await call(path)).status).toBe(401);
  const response = await call(path, { key: mappingKey });
  expect(response.status).toBe(200);
  expect(response.headers.has("RateLimit-Limit")).toBe(true);
  const data = {
    id: gameId,
    slug: `game-${gameId}`,
    external_ids: { epic: ["namespace/offer"], gog: ["1951020810"], igdb: ["1933"] },
    attribution: { ids: { label: "IGDB.com", url: "https://www.igdb.com/" } },
  };
  expect(await response.json()).toEqual({ data });
  expect(await (await call(`${path}?view=mapping`, { key: displayKey })).json()).toEqual({ data });
  for (const selector of [gameId, `slug/${data.slug}`, "external/gog/1951020810"]) {
    expect(await (await call(`/v1/games/${selector}`, { key: displayKey })).json()).toEqual({ data });
  }
});

it("enforces display entitlement on metadata and name search and marks the returned display fields", async () => {
  const lookup = `/v1/games/${gameId}?view=display`;
  const search = "/v1/games?q=fixture%20igdb";
  for (const path of [lookup, search]) {
    const response = await call(path, { key: mappingKey });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "entitlement_required" } });
  }
  const response = await call(lookup, { key: displayKey });
  expect(response.status).toBe(200);
  const body = await response.json() as { data: { display: { metadata: { cover_url: string } } } };
  const data = {
    id: gameId,
    display: {
      name: "Fixture IGDB Display Name", usage: "attribution-display-only", source: "igdb",
      attribution: { label: "IGDB.com" },
      metadata: {
        genres: ["Fixture Genre"], first_release_date: 1577836800,
        cover_url: expect.stringMatching(/^https:\/\/game-data-api\.test\/v1\/img\/t_cover_big\/co1wyy\?expires=\d+&sig=[0-9a-f]{64}$/),
        screenshot_urls: [expect.stringMatching(/^https:\/\/game-data-api\.test\/v1\/img\/t_screenshot_med\/sc2a\?expires=\d+&sig=[0-9a-f]{64}$/)],
      },
    },
  };
  expect(body).toMatchObject({ data });
  expect(JSON.stringify(body)).not.toMatch(/image_id|images\.igdb\.com/);
  expect(await (await call(search, { key: displayKey })).json()).toMatchObject({ data: [data] });

  const cover = new URL(body.data.display.metadata.cover_url);
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
  await env.DATA.put(imageObjectKey("t_cover_big", "co1wyy"), jpeg);
  const image = await call(cover.pathname + cover.search);
  expect(image.status).toBe(200);
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(jpeg);
  expect((await call("/v1/games?limit=51&q=fixture", { key: displayKey })).status).toBe(400);
  expect((await call("/v1/games/external/steam/111111111", { key: mappingKey })).status).toBe(404);
});

it("omits image links from display results when there is no signing key", async () => {
  const request = new Request(`${BASE}/v1/games/${gameId}?view=display`, {
    headers: { Authorization: `Bearer ${displayKey}` },
  });
  const response = await router.handle(request, { ...env, IGDB_IMAGE_SIGNING_KEY: undefined }, createExecutionContext());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { display: { metadata: { cover_url: null, screenshot_urls: [] } } } });
});

it("redirects renamed slugs and preserves the entitled view", async () => {
  const response = await call("/v1/games/slug/fixture-old-title?view=display", { key: displayKey, redirect: "manual" });
  expect(response.status).toBe(307);
  expect(response.headers.get("Location")).toBe("/v1/games/slug/fixture-new-title?view=display");
  const current = await call(response.headers.get("Location")!, { key: displayKey });
  expect(await current.json()).toMatchObject({ data: {
    slug: "fixture-new-title", external_ids: { steam: ["532333"] }, display: { name: "Fixture New Title" },
  } });
});

it("validates catalog selectors and documents every catalog path", async () => {
  for (const [path, code] of [
    ["/v1/games", "invalid_query"],
    ["/v1/games/bad-id", "invalid_game_id"],
    ["/v1/games/slug/Upper-Case", "invalid_slug"],
    ["/v1/games/external/unknown/1", "invalid_provider"],
    ["/v1/games/external/steam/not-numeric", "invalid_external_id"],
    [`/v1/games/${gameId}?view=unknown`, "invalid_view"],
  ]) {
    const response = await call(path, { key: displayKey });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  const doc = await (await call("/v1/openapi.json")).json() as { paths: Record<string, unknown> };
  for (const path of ["/v1/games", "/v1/games/{id}", "/v1/games/slug/{slug}", "/v1/games/external/{provider}/{externalId}"]) {
    expect(doc.paths[path]).toHaveProperty("get.security", [{ apiKey: [] }]);
  }
});
