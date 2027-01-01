import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runMapDecisions } from "../../src/catalog/mapdecide";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../../src/catalog/repository";
import { slugUpsert } from "../../src/prices/slugstore";
import { linkResellerPage } from "../../src/prices/slugs";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { chooseCatalogGame } from "./catalog-review-fixture";

const at = Date.parse("2026-12-24T12:00:00Z");
const productId = "ztorm-700006";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    [
      "DELETE FROM catalog_map_review",
      "DELETE FROM reseller_link_confirmed",
      "DELETE FROM reseller_link_judged",
      "DELETE FROM store_product_slug",
      "DELETE FROM job_lease",
      "DELETE FROM game_external_ids",
      "DELETE FROM game_slugs",
      "DELETE FROM games",
    ].map((sql) => env.DB.prepare(sql)),
  );
});

function mockQueue() {
  const metrics = { backlogCount: 0, backlogBytes: 0 };
  return {
    metrics: vi.fn(async () => metrics),
    send: vi.fn(async () => ({ metadata: { metrics } })),
    sendBatch: vi.fn(async () => ({ metadata: { metrics } })),
  } satisfies Queue;
}

async function listProduct(slug?: string, observedAt = at) {
  if (slug !== undefined) await slugUpsert(env.DB, "2game", productId, slug, observedAt).run();
  await linkResellerPage(
    {
      ...env,
      REFRESH_QUEUE: mockQueue(),
      PRICE_ALERT_QUEUE: mockQueue(),
      STEAM_NEWS_QUEUE: mockQueue(),
    },
    twoGameAdapter,
    [
      {
        productId,
        status: "priced",
        currency: "USD",
        initialMinor: 2000,
        finalMinor: 1000,
        discountPercent: 50,
      },
    ],
    observedAt,
  );
  return resolveExternalGameId(env.DB, "2game", productId);
}

const review = () =>
  env.DB.prepare(
    "SELECT decision FROM catalog_map_review WHERE provider = '2game' AND external_id = ?",
  )
    .bind(productId)
    .first<{ decision: string | null }>();

describe("2Game namesakes", () => {
  it.each([
    {
      names: ["Game Bird+", "Game Bird"],
      slug: "title-game-bird",
      redirect: "game-bird-steam-key",
    },
    {
      names: ["River Ford+"],
      slug: "river-ford",
      redirect: "river--ford-steam-key",
    },
  ])("rejects a differently named slug owner for $redirect", async ({ names, slug, redirect }) => {
    await importStoreGames(
      env.DB,
      "steam",
      names.map((name, index) => ({ external_id: String(990000005 + index), name })),
    );
    expect(
      await env.DB.prepare("SELECT display_name FROM games WHERE slug = ?")
        .bind(slug)
        .first("display_name"),
    ).toBe(names[0]);
    expect(await listProduct(redirect)).toBeNull();
  });

  it("keeps a pending review when multiple rejected slug owners do not match sameName", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "990000010", name: "Game Finch+" },
      { external_id: "990000011", name: "Game Finch+" },
      { external_id: "990000012", name: "Game-Finch" },
      { external_id: "990000013", name: "Game-Finch" },
      { external_id: "990000014", name: "Finch Foundry" },
      { external_id: "990000015", name: "Finch Estuary" },
    ]);
    const aliasOne = await resolveExternalGameId(env.DB, "steam", "990000012");
    const aliasTwo = await resolveExternalGameId(env.DB, "steam", "990000013");
    const foundry = await resolveExternalGameId(env.DB, "steam", "990000014");
    const estuary = await resolveExternalGameId(env.DB, "steam", "990000015");
    await env.DB.batch([
      env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?").bind(foundry, aliasOne),
      env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?").bind(estuary, aliasTwo),
    ]);
    expect(await listProduct("game-finch-steam-key")).toBeNull();
    expect(await review()).toEqual({ decision: null });
  });

  it.each([
    ["990000005", "990000006"],
    ["990000006", "990000005"],
  ])("abstains when Steam app %s owns the shared slug", async (first, second) => {
    await importStoreGames(
      env.DB,
      "steam",
      [first, second].map((external_id) => ({
        external_id,
        name: "Brass Orchard",
      })),
    );
    const owner = await resolveExternalGameId(env.DB, "steam", first);
    const other = await resolveExternalGameId(env.DB, "steam", second);
    expect(owner).toEqual(expect.any(String));
    expect(other).toEqual(expect.any(String));
    expect(owner).not.toBe(other);
    expect(
      await env.DB.prepare("SELECT id FROM games WHERE slug = 'brass-orchard'").first("id"),
    ).toBe(owner);

    const linked = await listProduct("brass-orchard-steam-key");
    expect(linked === owner ? first : linked).toBeNull();
    expect(await review()).toBeNull();
  });

  it("removes a slug-based link when a second namesake enters the catalog", async () => {
    await importStoreGames(env.DB, "steam", [{ external_id: "990000005", name: "Brass Orchard" }]);
    expect(await listProduct("brass-orchard-steam-key")).toBe(
      await resolveExternalGameId(env.DB, "steam", "990000005"),
    );

    await importStoreGames(env.DB, "steam", [{ external_id: "990000006", name: "Brass Orchard" }]);
    expect(await listProduct()).toBeNull();
  });

  it("clears an applied review left by an older observation of a namesake slug", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "990000005", name: "Silverglass" },
      { external_id: "990000006", name: "Silverglass" },
    ]);
    // Older versions passed the slug spelling as a title without recording its source.
    await linkResellerProducts(env.DB, "2game", [{ productId, title: "silverglass" }], at);
    const decided = await runMapDecisions({ ...env, AI: chooseCatalogGame("Silverglass") }, at + 1);
    expect(decided.applied).toBe(1);
    expect(await review()).toEqual({ decision: "applied" });
    expect(await resolveExternalGameId(env.DB, "2game", productId)).toEqual(expect.any(String));

    expect(await listProduct("silverglass-steam-key", at + 2)).toBeNull();
    expect(await review()).toBeNull();
  });

  it.each([
    { platforms: [], links: false, description: "an unknown platform" },
    { platforms: ["PlayStation 4"], links: true, description: "a known console platform" },
  ])("handles a namesake with $description", async ({ platforms, links }) => {
    await importStoreGames(env.DB, "steam", [{ external_id: "990000005", name: "Brass Orchard" }]);
    await importIgdbGames(env.DB, [
      {
        external_id: "990006",
        name: "Brass Orchard",
        external_ids: [],
        metadata: { first_release_date: null, genres: [], platforms },
      },
    ]);
    const steam = await resolveExternalGameId(env.DB, "steam", "990000005");
    const igdb = await resolveExternalGameId(env.DB, "igdb", "990006");
    expect(steam).toEqual(expect.any(String));
    expect(igdb).toEqual(expect.any(String));
    expect(steam).not.toBe(igdb);
    expect(await listProduct("brass-orchard-steam-key")).toBe(links ? steam : null);
  });

  it("links a uniquely named game whose slug drops punctuation", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "990000005", name: "Copper Vale: Oath's End" },
    ]);
    expect(await listProduct("copper-vale-oath-s-end-steam-key")).toBe(
      await resolveExternalGameId(env.DB, "steam", "990000005"),
    );
  });

  it("keeps a link supported by an explicit Steam ID", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "990000005", name: "Brass Orchard" },
      { external_id: "990000006", name: "Brass Orchard" },
    ]);
    await linkResellerProducts(env.DB, "2game", [{ productId, steamAppId: "990000006" }], at);
    expect(await resolveExternalGameId(env.DB, "2game", productId)).toBe(
      await resolveExternalGameId(env.DB, "steam", "990000006"),
    );
  });
});
