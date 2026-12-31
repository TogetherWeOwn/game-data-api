import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { importIgdbGames, resolveExternalGameId } from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { countD1Usage } from "../../src/d1-usage";
import { resolveCatalogMatches } from "../../src/stores/catalog-map";
import { migrate } from "../helpers";

const pc = "PC (Microsoft Windows)";
const game = (external_id: string, name: string, platform: string, steam?: string) => ({
  external_id,
  name,
  metadata: { first_release_date: null, genres: [], platforms: [platform] },
  external_ids: steam ? [{ provider: "steam" as const, external_id: steam }] : [],
});

it.each([false, true])(
  "keeps both PC subtitle candidates in review on rematch (reverse import: %s)",
  async (reverse) => {
    const db = reverse ? env.UNMIGRATED_DB : env.DB;
    if (reverse) await applyD1Migrations(db, env.TEST_MIGRATIONS);
    else await migrate();
    const games = [
      game("1013", "Quiet: River Song", "PlayStation 5", "900001"),
      game("1014", "Quiet River: Song", pc),
    ];
    await importIgdbGames(db, reverse ? games.toReversed() : games);
    const candidates = await Promise.all(
      games.map(({ external_id }) => resolveExternalGameId(db, "igdb", external_id)),
    );
    const product = { productId: "quiet", title: "Quiet River Song" };
    for (const at of [1, 2]) {
      await linkResellerProducts(db, "gmg", [product], at);
      expect(await resolveExternalGameId(db, "gmg", "quiet")).toBeNull();
      const review = await db
        .prepare(
          "SELECT candidates FROM catalog_map_review WHERE provider = 'gmg' AND external_id = 'quiet'",
        )
        .first<string>("candidates");
      expect(review).toBe(JSON.stringify(candidates.sort()));
    }
    const { mapped } = await resolveCatalogMatches(db, [{ ...product, steamAppId: "900001" }]);
    expect(mapped.get("quiet")).toEqual({
      gameId: await resolveExternalGameId(db, "igdb", "1013"),
      method: "id",
    });
  },
);

it("keeps a Windows edition link when only a retired console has the inferred title", async () => {
  await migrate();
  await importIgdbGames(env.DB, [game("1015", "Wide Ocean", pc)]);
  const base = await resolveExternalGameId(env.DB, "igdb", "1015");
  const products = [
    { productId: "plain", title: "Wide Ocean Gold Edition" },
    { productId: "regional", title: "Wide Ocean Gold Edition EU" },
  ];
  await linkResellerProducts(env.DB, "gmg", products, 1);
  await importIgdbGames(env.DB, [game("1016", "Wide: Ocean Gold Edition", "Dreamcast")]);
  const outcome = await linkResellerProducts(env.DB, "gmg", products, 2);
  expect(outcome).toMatchObject({ linked: 2, written: 0, unlinked: 0 });
  for (const { productId } of products)
    expect(await resolveExternalGameId(env.DB, "gmg", productId)).toBe(base);
  const { mapped } = await resolveCatalogMatches(env.DB, products);
  expect([...mapped.values()]).toEqual(
    products.map(() => ({ gameId: base, method: "edition_base" })),
  );

  // An actual PC release of the full edition still outranks the base.
  await importIgdbGames(env.DB, [game("1016", "Wide: Ocean Gold Edition", "Dreamcast", "900002")]);
  const edition = await resolveExternalGameId(env.DB, "igdb", "1016");
  expect((await resolveCatalogMatches(env.DB, products)).mapped.get("plain")).toEqual({
    gameId: edition,
    method: "platform",
  });
});

it("bounds D1 reads across batches of missing subtitle spellings", async () => {
  await migrate();
  await importIgdbGames(env.DB, [game("1017", "Silent Sky: Dawn", pc)]);
  const missing = Array.from({ length: 100 }, (_, i) => ({
    productId: String(i),
    title: `Silent Sky ${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}`,
  }));
  const { db, usage } = countD1Usage(env.DB);
  const { mapped } = await resolveCatalogMatches(db, [
    ...missing,
    { productId: "last", title: "Silent Sky Dawn" },
  ]);
  expect([...mapped.keys()]).toEqual(["last"]);
  // One name and slug per title, with room for the hit and the two variant batches.
  expect(usage().d1_rows_read).toBeLessThan(3 * missing.length);
});
