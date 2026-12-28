import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../src/catalog/repository";
import { call, createAccount, migrate } from "./helpers";

const steamBase = "1091500";
const xboxBase = "BX3M8L83BBRW";
const igdbGame = {
  external_id: "44333",
  name: "Fixture catalog name",
  metadata: {
    first_release_date: 1577836800,
    genres: ["Fixture genre"],
    platforms: ["Fixture platform"],
    cover_image_id: "co1wyy",
    screenshot_image_ids: ["sc2a"],
    igdb_game_url: "https://www.igdb.com/games/fixture",
  },
  external_ids: [
    { provider: "steam" as const, external_id: steamBase },
    { provider: "xbox" as const, external_id: xboxBase },
  ],
};

const steam = (namespace: "app" | "bundle", id: string, kind: string) => ({ namespace, id, kind });
const xbox = (id: string, kind: string) => ({ namespace: "product", id, kind });
const checked = { source_market: "US", checked_on: "2026-12-04" };
const steamAddon = steam("app", "2138330", "dlc");
const steamEdition = steam("bundle", "32470", "edition");
const xboxAddon = xbox("9NMJD11KCRL0", "dlc");
const xboxEdition = xbox("9P9G5WX8C0VH", "edition");
const xboxBundle = xbox("9PPKBQ18XR47", "bundle");
const steamEdge = (relation: string, subject: typeof steamAddon, object: typeof steamAddon) => ({
  ...checked,
  store: "steam",
  relation,
  subject,
  object,
  source_url: `https://store.steampowered.com/${subject.namespace}/${subject.id}/`,
});
const xboxEdge = (relation: string, subject: typeof xboxAddon, object: typeof xboxAddon) => ({
  ...checked,
  store: "xbox",
  relation,
  subject,
  object,
  source_url: `https://www.xbox.com/en-US/games/store/_/${subject.id}`,
});
const expectedSteam = [
  steamEdge("dlc_for", steamAddon, steam("app", steamBase, "base_game")),
  steamEdge("contains", steamEdition, steam("app", steamBase, "base_game")),
  steamEdge("contains", steamEdition, steamAddon),
  steamEdge("edition_of", steamEdition, steam("app", steamBase, "base_game")),
];
const expectedXbox = [
  xboxEdge("dlc_for", xboxAddon, xbox(xboxBase, "base_game")),
  xboxEdge("contains", xboxEdition, xboxAddon),
  xboxEdge("contains", xboxEdition, xbox(xboxBase, "base_game")),
  xboxEdge("edition_of", xboxEdition, xbox(xboxBase, "base_game")),
  xboxEdge("contains", xboxBundle, xboxAddon),
  xboxEdge("contains", xboxBundle, xbox(xboxBase, "base_game")),
];

const path = (id: string) => `/v1/games/${id}/relationships`;
let starter: string;

beforeAll(async () => {
  await migrate();
  starter = (await createAccount({ plan: "starter" })).key;
});

it("returns the attributed Steam and Xbox edges via current and old catalog IDs", async () => {
  await importStoreGames(env.DB, "steam", [{ external_id: steamBase, name: "Fixture store name" }]);
  const old = (await resolveExternalGameId(env.DB, "steam", steamBase))!;
  expect(await (await call(path(old), { key: starter })).json()).toEqual({
    data: { game_id: old, relationships: expectedSteam },
  });

  await importIgdbGames(env.DB, [igdbGame]);
  const canonical = (await resolveExternalGameId(env.DB, "xbox", xboxBase))!;
  expect(canonical).not.toBe(old);
  const earlier = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into)
    VALUES (?1, ?1, 'Earlier fixture', 'earlier fixture', 'steam', ?2)
  `)
    .bind(earlier, old)
    .run();
  const merged = {
    data: { game_id: canonical, relationships: [...expectedSteam, ...expectedXbox] },
  };
  for (const id of [canonical, old.toUpperCase(), earlier]) {
    const response = await call(`${path(id)}?view=display`, { key: starter });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(merged);
  }
  for (const plan of ["pro", "business", "internal"]) {
    const { key } = await createAccount({ plan });
    expect(await (await call(path(old), { key })).json()).toEqual(merged);
  }

  await importIgdbGames(env.DB, [{ ...igdbGame, external_ids: igdbGame.external_ids.slice(1) }]);
  expect(await (await call(path(old), { key: starter })).json()).toEqual({
    data: { game_id: old, relationships: expectedSteam },
  });
  expect(await (await call(path(canonical), { key: starter })).json()).toEqual({
    data: { game_id: canonical, relationships: expectedXbox },
  });
});

it("withholds competing parents while retaining independently attested bundle membership", async () => {
  const base = "900000001";
  const other = "900000002";
  await importIgdbGames(env.DB, [
    {
      ...igdbGame,
      external_id: "44334",
      external_ids: [base, other].map((external_id) => ({ provider: "steam", external_id })),
    },
  ]);
  const id = (await resolveExternalGameId(env.DB, "steam", base))!;
  await env.DB.prepare(`
    INSERT INTO product_relationships VALUES
      ('steam', 'app', '900000003', 'dlc', 'dlc_for', ?1, 'base_game', '2026-12-04'),
      ('steam', 'app', '900000003', 'dlc', 'dlc_for', ?2, 'base_game', '2026-12-04'),
      ('steam', 'bundle', '900001', 'edition', 'edition_of', ?1, 'base_game', '2026-12-04'),
      ('steam', 'bundle', '900001', 'edition', 'edition_of', ?2, 'base_game', '2026-12-04'),
      ('steam', 'bundle', '900001', 'edition', 'contains', ?1, 'base_game', '2026-12-04'),
      ('steam', 'bundle', '900001', 'edition', 'contains', ?2, 'base_game', '2026-12-04')
  `)
    .bind(base, other)
    .run();
  const subject = steam("bundle", "900001", "edition");
  expect(await (await call(path(id), { key: starter })).json()).toEqual({
    data: {
      game_id: id,
      relationships: [base, other].map((product) =>
        steamEdge("contains", subject, steam("app", product, "base_game")),
      ),
    },
  });
});

it("withholds a Steam DLC relationship when an unmapped app becomes a competing parent", async () => {
  const base = steam("app", "900000005", "base_game");
  const dlc = steam("app", "900000006", "dlc");
  await importStoreGames(env.DB, "steam", [{ external_id: base.id, name: "DLC parent" }]);
  const id = (await resolveExternalGameId(env.DB, "steam", base.id))!;
  const insert = env.DB.prepare(`
    INSERT INTO product_relationships VALUES
      ('steam', 'app', ?1, 'dlc', 'dlc_for', ?2, 'base_game', '2026-12-04')
  `);
  await insert.bind(dlc.id, base.id).run();
  expect(await (await call(path(id), { key: starter })).json()).toEqual({
    data: { game_id: id, relationships: [steamEdge("dlc_for", dlc, base)] },
  });

  await insert.bind(dlc.id, "900000007").run();
  expect(await (await call(path(id), { key: starter })).json()).toEqual({
    data: { game_id: id, relationships: [] },
  });
});

it("requires a paid entitlement and treats a mapped edition as distinct from the base product", async () => {
  await importIgdbGames(env.DB, [
    {
      ...igdbGame,
      external_id: "44335",
      external_ids: [{ provider: "xbox", external_id: "9P9G5WX8C0VH" }],
    },
  ]);
  const id = (await resolveExternalGameId(env.DB, "xbox", "9P9G5WX8C0VH"))!;
  const { key } = await createAccount({ plan: "free" });
  expect((await call(path(id))).status).toBe(401);
  expect((await call(path(id), { key })).status).toBe(403);
  expect((await call(path("wrong"), { key: starter })).status).toBe(400);
  expect((await call(path(crypto.randomUUID()), { key: starter })).status).toBe(404);
  expect(await (await call(path(id), { key: starter })).json()).toEqual({
    data: { game_id: id, relationships: [] },
  });
});

it("preserves Free plan lookup for a game with the slug relationships", async () => {
  const external_id = "900000004";
  await importStoreGames(env.DB, "steam", [{ external_id, name: "Relationships" }]);
  const id = await resolveExternalGameId(env.DB, "steam", external_id);
  const { key } = await createAccount({ plan: "free" });
  const response = await call("/v1/games/slug/relationships", { key });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    data: { id, slug: "relationships", external_ids: { steam: [external_id] } },
  });
});
