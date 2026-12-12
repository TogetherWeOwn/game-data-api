import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../src/catalog/repository";
import { imageObjectKey } from "../src/images/mirror";
import { verifySignedImageUrl } from "../src/images/signing";
import { router } from "../src/index";
import { BASE, call, createAccount, migrate } from "./helpers";

let internalKey: string;
let freeKey: string;
let starterKey: string;
let gameId: string;
const igdbCredit = { source: "IGDB", url: "https://www.igdb.com" };
const gameAttribution = {
  ...igdbCredit,
  game_url: "https://www.igdb.com/games/fixture-igdb-display-name",
};

beforeAll(async () => {
  await migrate();
  internalKey = (await createAccount({ name: "Internal catalog", plan: "internal" })).key;
  freeKey = (await createAccount({ name: "Free catalog", plan: "free" })).key;
  starterKey = (await createAccount({ name: "Paid catalog", plan: "starter" })).key;
  await importStoreGames(env.DB, "steam", [{ external_id: "532333", name: "Fixture Old Title" }]);
  await importStoreGames(env.DB, "steam", [{ external_id: "532333", name: "Fixture New Title" }]);
  await importStoreGames(env.DB, "gog", [{ external_id: "432111", name: "Fixture Early GOG" }]);
  await importIgdbGames(env.DB, [
    {
      external_id: "1933",
      name: "Fixture IGDB Display Name",
      metadata: {
        first_release_date: 1577836800,
        genres: ["Fixture Genre"],
        platforms: ["Fixture Platform"],
        cover_image_id: "co1wyy",
        screenshot_image_ids: ["sc2a"],
        igdb_game_url: gameAttribution.game_url,
      },
      external_ids: [
        { provider: "epic", external_id: "namespace/offer" },
        { provider: "gog", external_id: "1951020810" },
      ],
    },
    {
      external_id: "1934",
      name: "Fixture Legacy Game",
      metadata: { first_release_date: null, genres: [], platforms: [] },
      external_ids: [],
    },
  ]);
  gameId = (await resolveExternalGameId(env.DB, "igdb", 1933))!;
});

it("includes only cross-reference IDs and the attribution link on free and paid plans", async () => {
  const path = "/v1/games/external/epic/namespace%2Foffer";
  expect((await call(path)).status).toBe(401);
  const response = await call(path, { key: freeKey });
  expect(response.status).toBe(200);
  expect(response.headers.has("RateLimit-Limit")).toBe(true);
  const data = {
    id: gameId,
    slug: `game-${gameId}`,
    igdb_url: gameAttribution.game_url,
    external_ids: { epic: ["namespace/offer"], gog: ["1951020810"], igdb: ["1933"] },
  };
  expect(await response.json()).toEqual({ data });
  expect(await (await call(`${path}?view=mapping`, { key: internalKey })).json()).toEqual({ data });
  for (const key of [freeKey, starterKey]) {
    for (const selector of [
      gameId,
      `slug/${data.slug}`,
      "external/gog/1951020810",
      "external/epic/namespace%2Foffer",
    ]) {
      const lookup = `/v1/games/${selector}`;
      const mapping = await call(lookup, { key });
      expect(mapping.status).toBe(200);
      expect(await mapping.json()).toEqual({ data });
      const display = await call(`${lookup}?view=display`, { key });
      expect(display.status).toBe(403);
      expect(await display.json()).toMatchObject({ error: { code: "entitlement_required" } });
    }
    for (const path of ["/v1/games?q=fixture%20igdb", "/v1/games/external/igdb/1933"]) {
      const result = await call(path, { key });
      expect(result.status).toBe(403);
      expect(await result.json()).toMatchObject({ error: { code: "entitlement_required" } });
    }
  }
});

it("serves attributed metadata and name search to the display entitlement", async () => {
  const lookup = `/v1/games/${gameId}?view=display`;
  const search = "/v1/games?q=fixture%20igdb";
  const response = await call(lookup, { key: internalKey });
  expect(response.status).toBe(200);
  const body = await response.json<{ data: { display: { metadata: { cover_url: string } } } }>();
  const expected = {
    id: gameId,
    igdb_url: gameAttribution.game_url,
    attribution: gameAttribution,
    display: {
      name: "Fixture IGDB Display Name",
      source: "igdb",
      usage: "attribution-display-only",
      attribution: gameAttribution,
      metadata: {
        genres: ["Fixture Genre"],
        first_release_date: 1577836800,
        platforms: ["Fixture Platform"],
        cover_url: expect.stringMatching(
          /^https:\/\/game-data-api\.test\/v1\/img\/t_cover_big\/co1wyy\?expires=\d+&sig=[0-9a-f]{64}$/,
        ),
        screenshot_urls: [
          expect.stringMatching(
            /^https:\/\/game-data-api\.test\/v1\/img\/t_screenshot_med\/sc2a\?expires=\d+&sig=[0-9a-f]{64}$/,
          ),
        ],
      },
    },
  };
  expect(body).toMatchObject({ data: expected });
  expect(JSON.stringify(body)).not.toMatch(/image_id|images\.igdb\.com|igdb_game_url/);
  expect(await (await call(search, { key: internalKey })).json()).toMatchObject({
    data: [expected],
  });

  const cover = new URL(body.data.display.metadata.cover_url);
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
  await env.DATA.put(imageObjectKey("t_cover_big", "co1wyy"), jpeg);
  const image = await call(cover.pathname + cover.search);
  expect(image.status).toBe(200);
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(jpeg);
  expect((await call("/v1/games?limit=51&q=fixture", { key: internalKey })).status).toBe(400);
  expect((await call("/v1/games/external/steam/111111111", { key: freeKey })).status).toBe(404);
});

it("reuses a catalog cache entry across isolates after enforcing plan and quota", async () => {
  const { key } = await createAccount({ plan: "internal", monthlyQuota: 2 });
  const origin = `https://${crypto.randomUUID()}.test`;
  const path = `/v1/games/${gameId}?view=display`;
  const request = () => new Request(origin + path, { headers: { Authorization: `Bearer ${key}` } });
  const background: Promise<unknown>[] = [];
  const ctx = createExecutionContext();
  const waitUntil = ctx.waitUntil.bind(ctx);
  ctx.waitUntil = (work) => {
    background.push(work);
    waitUntil(work);
  };
  const first = await router.handle(request(), env, ctx);
  expect(first.headers.get("X-Read-Cache")).toBe("miss");
  await background.at(-1);

  const DB = new Proxy(env.DB, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const second = await router.handle(request(), { ...env, DB }, createExecutionContext());
  expect(second.headers.get("X-Read-Cache")).toBe("edge");
  expect(second.headers.get("Cache-Control")).toBe("private, no-store");
  expect(second.headers.get("X-Request-Id")).not.toBe(first.headers.get("X-Request-Id"));
  expect(await second.json()).toEqual(await first.json());
  expect((await call(path, { origin })).status).toBe(401);
  expect((await call(path, { origin, key: freeKey })).status).toBe(403);
  expect((await call(path, { origin, key })).status).toBe(429);
});

it("searches literal wildcard characters in normalized names", async () => {
  await importStoreGames(env.DB, "steam", [
    { external_id: "532334", name: "Literal [*?%_ \\]" },
    { external_id: "532335", name: "Literal a matching title" },
  ]);
  const response = await call("/v1/games?" + new URLSearchParams({ q: "LITERAL [*?%_ \\]" }), {
    key: internalKey,
  });
  const { data } = await response.json<{ data: { display: { name: string } }[] }>();
  expect(data.map((game) => game.display.name)).toEqual(["Literal [*?%_ \\]"]);
  const maximum = await call("/v1/games?" + new URLSearchParams({ q: "\u{10ffff}" }), {
    key: internalKey,
  });
  expect(await maximum.json()).toEqual({ data: [] });
});

it("keeps otherwise identical mapping entries separate by plan", async () => {
  const origin = `https://${crypto.randomUUID()}.test`;
  const path = `/v1/games/${gameId}`;
  const free = (await call(path, { origin, key: freeKey })).headers;
  const paid = (await call(path, { origin, key: starterKey })).headers;
  const repeat = (await call(path, { origin, key: starterKey })).headers;
  expect(free.get("X-Read-Cache")).toBe("miss");
  expect(paid.get("X-Read-Cache")).toBe("miss");
  expect(repeat.get("X-Read-Cache")).toBe("isolate");
});

it("refreshes cached display URLs when the signing key changes within a build", async () => {
  const path = `https://${crypto.randomUUID()}.test/v1/games/${gameId}?view=display`;
  const request = () => new Request(path, { headers: { Authorization: `Bearer ${internalKey}` } });
  const first = await router.handle(request(), env, createExecutionContext());
  expect(first.headers.get("X-Read-Cache")).toBe("miss");
  const rotatedKey = "cd".repeat(32);
  const rotated = await router.handle(
    request(),
    { ...env, IGDB_IMAGE_SIGNING_KEY: rotatedKey },
    createExecutionContext(),
  );
  expect(rotated.headers.get("X-Read-Cache")).toBe("miss");
  const { data } = await rotated.json<{ data: { display: { metadata: { cover_url: string } } } }>();
  const cover = new URL(data.display.metadata.cover_url);
  expect(await verifySignedImageUrl(rotatedKey, cover.pathname, cover.searchParams)).toBe(true);
});

it("keeps display attribution when the image signing key is absent", async () => {
  const request = new Request(`${BASE}/v1/games/${gameId}?view=display`, {
    headers: { Authorization: `Bearer ${internalKey}` },
  });
  const response = await router.handle(
    request,
    { ...env, IGDB_IMAGE_SIGNING_KEY: undefined },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    data: {
      attribution: gameAttribution,
      display: { metadata: { cover_url: null, screenshot_urls: [] } },
    },
  });
});

it("credits older IGDB records that have no stored game URL", async () => {
  const response = await call("/v1/games/external/igdb/1934?view=display", { key: internalKey });
  expect(response.status).toBe(200);
  const { data } = await response.json<{ data: { id: string } }>();
  expect(data).toHaveProperty("attribution", igdbCredit);
  expect(data).toHaveProperty("display.attribution", igdbCredit);
  expect(data).not.toHaveProperty("igdb_url");
  const publicLookup = await call(`/v1/games/${data.id}`, { key: starterKey });
  expect(await publicLookup.json()).toEqual({
    data: { id: data.id, slug: `game-${data.id}`, external_ids: {} },
  });
  const internalLookup = await call("/v1/games/external/igdb/1934", { key: internalKey });
  expect(await internalLookup.json()).toHaveProperty("data.external_ids.igdb", ["1934"]);
});

it("keeps Steam and GOG titles behind the display entitlement", async () => {
  for (const selector of ["steam/532333", "gog/432111"]) {
    const path = `/v1/games/external/${selector}`;
    const mapping = await call(path, { key: freeKey });
    expect(mapping.status).toBe(200);
    expect(await mapping.json()).not.toHaveProperty("data.display");
    const display = await call(`${path}?view=display`, { key: freeKey });
    expect(display.status).toBe(403);
    expect(await display.json()).toMatchObject({ error: { code: "entitlement_required" } });
  }

  const search = "/v1/games?q=fixture&limit=1";
  const internal = await call(search, { key: internalKey });
  expect(await internal.json()).toMatchObject({
    data: [{ display: { name: "Fixture Early GOG", source: "gog" } }],
  });
});

it("redirects renamed slugs and preserves the entitled view for store games", async () => {
  const response = await call("/v1/games/slug/fixture-old-title?view=display", {
    key: internalKey,
    redirect: "manual",
  });
  expect(response.status).toBe(307);
  expect(response.headers.get("Location")).toBe("/v1/games/slug/fixture-new-title?view=display");
  const current = await call(response.headers.get("Location")!, { key: internalKey });
  const { data } = await current.json<{ data: unknown }>();
  expect(data).toMatchObject({
    slug: "fixture-new-title",
    external_ids: { steam: ["532333"] },
    display: {
      name: "Fixture New Title",
      usage: "attribution-display-only",
      attribution: { label: "Steam", url: "https://store.steampowered.com/" },
    },
  });
  expect(data).not.toHaveProperty("attribution");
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
    const response = await call(path, { key: internalKey });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  const doc = (await (await call("/v1/openapi.json")).json()) as { paths: Record<string, unknown> };
  for (const path of [
    "/v1/games",
    "/v1/games/{id}",
    "/v1/games/slug/{slug}",
    "/v1/games/external/{provider}/{externalId}",
  ]) {
    expect(doc.paths[path]).toHaveProperty("get.security", [{ apiKey: [] }]);
  }
  expect(doc).toHaveProperty("components.schemas.IgdbAttribution.required", ["source", "url"]);
  expect(doc.paths["/v1/games"]).toHaveProperty(
    "get.description",
    "Name search requires the internal display entitlement.",
  );
  const docs = await call("/docs");
  expect(docs.status).toBe(200);
  expect(docs.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(await docs.text()).toContain(
    'Data from <a href="https://www.igdb.com">IGDB</a> is available for internal display only.',
  );
});
