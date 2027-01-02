import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { type decisionInput, runMapDecisions } from "../../src/catalog/mapdecide";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { linkStoreProducts } from "../../src/catalog/storelinks";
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

const gameIds = async (...ids: string[]) =>
  (await Promise.all(ids.map((id) => resolveExternalGameId(env.DB, "igdb", id)))).sort();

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
    const run = vi.fn<(model: string, input: ReturnType<typeof decisionInput>) => Promise<unknown>>(
      async () => ({
        answers: { game: { choice: "none", probabilities: { none: 1 } } },
      }),
    );
    const worker = { ...env, DB: db, AI: { run } as unknown as Ai };
    expect(await runMapDecisions(worker, 3)).toMatchObject({ decided: 1, applied: 0 });
    expect(run).toHaveBeenCalledOnce();
    const { g1, g2 } = run.mock.calls[0][1].questions.game.criteria;
    expect([g1, g2]).toEqual(
      expect.arrayContaining(games.map(({ name }) => expect.stringContaining(name))),
    );
    const { mapped } = await resolveCatalogMatches(db, [{ ...product, steamAppId: "900001" }]);
    expect(mapped.get("quiet")).toEqual({
      gameId: await resolveExternalGameId(db, "igdb", "1013"),
      method: "id",
    });
  },
);

it("keeps a PC store release alongside an exact Windows namesake", async () => {
  await migrate();
  const title = "Brûme du Nord";
  await importIgdbGames(env.DB, [
    game("1801", title, "PlayStation 5", "901801"),
    game("1802", title, pc),
    game("1803", "Brûme: du Nord", pc),
  ]);
  const { mapped, ambiguous } = await resolveCatalogMatches(env.DB, [{ productId: "fog", title }]);
  expect(mapped.has("fog")).toBe(false);
  expect(ambiguous.get("fog")?.candidates).toEqual(await gameIds("1801", "1802"));
});

it("weighs a subtitle against punctuation before a release suffix", async () => {
  await migrate();
  await importIgdbGames(env.DB, [
    game("1811", "Café: Lune Deluxe", pc),
    game("1812", "Café Lune: Deluxe", pc),
    game("1813", "Café: Lune Gold Edition", pc),
    game("1814", "Café Lune - Gold Edition", pc),
    game("1815", "星空: 夜明け", pc),
  ]);
  const { mapped, ambiguous } = await resolveCatalogMatches(env.DB, [
    { productId: "deluxe", title: "Café Lune Deluxe" },
    { productId: "gold", title: "Café Lune Gold Edition" },
    { productId: "dawn", title: "星空 夜明け" },
  ]);
  expect([...mapped]).toEqual([
    ["dawn", { gameId: await resolveExternalGameId(env.DB, "igdb", "1815"), method: "platform" }],
  ]);
  expect(ambiguous.get("deluxe")?.candidates).toEqual(await gameIds("1811", "1812"));
  expect(ambiguous.get("gold")?.candidates).toEqual(await gameIds("1813", "1814"));
});

it("does not let a store slug choose one subtitle break", async () => {
  await migrate();
  await importStoreGames(env.DB, "steam", [{ external_id: "901820", name: "Sea: Glass Dawn" }]);
  await importIgdbGames(env.DB, [game("1821", "Sea Glass: Dawn", pc)]);
  const { ambiguous } = await resolveCatalogMatches(env.DB, [
    { productId: "glass", title: "Sea Glass Dawn" },
  ]);
  expect(ambiguous.get("glass")?.candidates).toHaveLength(2);
});

it("keeps both Switch editions when the missing separator can go in either place", async () => {
  await migrate();
  await importIgdbGames(env.DB, [
    game("1822", "星空: 海 Deluxe", "Nintendo Switch"),
    game("1823", "星空 海: Deluxe", "Nintendo Switch 2"),
  ]);
  const { ambiguous } = await resolveCatalogMatches(
    env.DB,
    [{ productId: "stars", title: "星空 海 Deluxe" }],
    "switch",
  );
  expect(ambiguous.get("stars")?.candidates).toEqual(await gameIds("1822", "1823"));
});

it("does not resolve an ambiguous edition parent by guessing a colon", async () => {
  await migrate();
  await importIgdbGames(env.DB, [
    game("1831", "Misty Wood", pc),
    game("1832", "Misty Wood", pc),
    game("1833", "Misty: Wood Deluxe", pc),
  ]);
  const product = { productId: "mist", title: "Misty Wood Deluxe", parentSlug: "misty-wood" };
  await linkStoreProducts(env.DB, "fanatical", [product], 1);
  expect(await resolveExternalGameId(env.DB, "fanatical", "mist")).toBeNull();
  const review = await env.DB.prepare(
    "SELECT candidates FROM catalog_map_review WHERE provider='fanatical' AND external_id='mist'",
  ).first<string>("candidates");
  expect(review).toBe(JSON.stringify(await gameIds("1831", "1832")));
});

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
