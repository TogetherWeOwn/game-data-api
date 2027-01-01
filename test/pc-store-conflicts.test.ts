import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { IgdbClient } from "../src/catalog/igdb";
import type { IgdbGame } from "../src/catalog/model";
import { runCatalogRefresh } from "../src/catalog/refresh";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { linkResellerProducts } from "../src/catalog/resellerlinks";
import { countD1Usage } from "../src/d1-usage";
import { resolveCatalogMatches } from "../src/stores/catalog-map";
import { migrate } from "./helpers";

const owner: IgdbGame = {
  external_id: "1",
  name: "Amber: River Song",
  metadata: { first_release_date: null, genres: [], platforms: ["Dreamcast"] },
  external_ids: [{ provider: "steam", external_id: "901001" }],
};
const other = { ...owner, external_id: "2", name: "Other Game" };

// The earlier writer cached the SHA-256 of the sorted games without recording claims.
async function legacyHash(game: IgdbGame) {
  const bytes = new TextEncoder().encode(JSON.stringify([game]));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

it("waits for all legacy pages and reconciles a withdrawal cached during rollback", async () => {
  const db = env.UNMIGRATED_DB;
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter(({ name }) => name < "0071"),
  );
  for (const game of [owner, other]) {
    await db
      .prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      VALUES (?1, 'game-' || ?1, ?2, lower(?2), 'igdb', ?3)`)
      .bind(game.external_id, game.name, JSON.stringify(game.metadata))
      .run();
    await db
      .prepare("INSERT INTO game_external_ids VALUES ('igdb', ?1, ?1, NULL)")
      .bind(game.external_id)
      .run();
  }
  await db
    .prepare(
      "INSERT INTO game_external_ids VALUES ('steam','901001','1',NULL), ('gmg','manual','2',NULL)",
    )
    .run();
  await db
    .prepare(
      `INSERT INTO catalog_map_review VALUES ('gmg','manual','Unrelated','["1","2"]',1,'applied','2',1,2,'operator',1)`,
    )
    .run();
  const manual = () =>
    db.prepare("SELECT * FROM catalog_map_review WHERE external_id='manual'").first();
  const saved = await manual();
  await db
    .prepare("INSERT INTO catalog_page_hashes VALUES ('igdb',0,?)")
    .bind("psn-claims-v1:" + (await legacyHash(owner)))
    .run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  // The PSN migration resets the cursor. Simulate the PSN-only writer
  // advancing it before the PC backfill worker takes over.
  await db.prepare("UPDATE catalog_refresh SET cursor=2 WHERE source='igdb'").run();

  const products = [{ productId: "amber", title: "Amber River Song" }];
  const matches = () => resolveCatalogMatches(db, products);
  using page = vi.spyOn(IgdbClient.prototype, "page");
  async function refresh(games: IgdbGame[], nextCursor: number | null) {
    await db
      .prepare(
        "UPDATE catalog_refresh SET next_at = CASE source WHEN 'igdb' THEN 0 ELSE 9999999999999 END",
      )
      .run();
    page.mockResolvedValueOnce({ games, nextCursor });
    await runCatalogRefresh({
      DB: db,
      IGDB_CLIENT_ID: "fixture",
      IGDB_CLIENT_SECRET: "fixture",
      REFRESH_QUEUE: { send: vi.fn() } as unknown as Queue,
    });
    expect(
      await db.prepare("SELECT cursor, failures FROM catalog_refresh WHERE source='igdb'").first(),
    ).toEqual({ cursor: nextCursor ?? 0, failures: 0 });
  }

  expect.soft((await matches()).mapped.size).toBe(0);
  // Finishing a sweep begun by the old writer cannot certify its earlier pages.
  await refresh([], null);
  expect.soft((await matches()).mapped.size).toBe(0);
  await refresh([owner], 1);
  expect.soft((await matches()).mapped.size).toBe(0);
  await refresh([other], null);
  await linkResellerProducts(db, "gmg", products, 3);
  const review = () =>
    db
      .prepare("SELECT decided_by FROM catalog_map_review WHERE external_id='amber'")
      .first("decided_by");
  expect(await review()).toBe("disputed_pc_id");

  // Only the losing claim changed. The previous writer updated just the page hash.
  const withdrawn = { ...other, external_ids: [] };
  await db
    .prepare("INSERT INTO catalog_page_hashes VALUES ('igdb',1,?)")
    .bind(await legacyHash(withdrawn))
    .run();
  for (const at of [4, 5]) {
    await refresh([owner], 1);
    await refresh([withdrawn], null);
    await linkResellerProducts(db, "gmg", products, at);
    expect.soft(await resolveExternalGameId(db, "gmg", "amber")).toBe("1");
    expect.soft(await review()).toBeNull();
    expect(await resolveExternalGameId(db, "steam", "901001")).toBe("1");
    expect(await resolveExternalGameId(db, "gmg", "manual")).toBe("2");
    expect(await manual()).toEqual(saved);
  }
});

it("writes only changed PC claims on repeated full imports", async () => {
  await migrate();
  const external_ids = Array.from({ length: 100 }, (_, i) => ({
    provider: (["steam", "gog", "epic"] as const)[i % 3],
    external_id: String(800000 + i),
  }));
  const page = [owner, other].map((game) => ({ ...game, external_ids }));
  await importIgdbGames(env.DB, page);
  const { db, usage } = countD1Usage(env.DB);
  await importIgdbGames(db, page);
  expect.soft(usage().d1_rows_written).toBe(0);
  await importIgdbGames(db, [{ ...other, external_ids: external_ids.slice(1) }]);
  expect(usage().d1_rows_written).toBeLessThanOrEqual(2);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM pc_store_conflicts").first("n")).toBe(99);
});
