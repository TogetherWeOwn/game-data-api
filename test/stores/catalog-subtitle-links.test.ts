import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { linkEshopProducts } from "../../src/catalog/eshoplinks";
import { runMapDecisions } from "../../src/catalog/mapdecide";
import { linkStoreProducts } from "../../src/catalog/storelinks";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { countD1Usage } from "../../src/d1-usage";
import type { WorkerEnv } from "../../src/env";
import { resolveCatalogMatches } from "../../src/stores/catalog-map";
import { call, createAccount, migrate } from "../helpers";

const pc = "PC (Microsoft Windows)";
const game = (external_id: string, name: string, platform: string, steam?: string) => ({
  external_id,
  name,
  metadata: { first_release_date: null, genres: [], platforms: [platform] },
  external_ids: steam ? [{ provider: "steam" as const, external_id: steam }] : [],
});

async function database(reverse: boolean) {
  if (!reverse) {
    await migrate();
    return env.DB;
  }
  await applyD1Migrations(env.UNMIGRATED_DB, env.TEST_MIGRATIONS);
  return env.UNMIGRATED_DB;
}

it.each([false, true])(
  "holds disputed PC claims for review (reverse import: %s)",
  async (reverse) => {
    const db = await database(reverse);
    const games = [
      game("1101", "Amber: River Song", "Dreamcast", "901001"),
      game("1102", "Amber River: Song", pc, "901001"),
      game("1103", "Copper: River Song", "Dreamcast", "901002"),
      game("1104", "Copper River: Song", "PlayStation 5", "901002"),
    ];
    const products = [
      { productId: "amber", title: "Amber River Song" },
      { productId: "copper", title: "Copper River Song" },
    ];
    const ordered = reverse ? games.toReversed() : games;
    for (const row of ordered) await importIgdbGames(db, [row]);
    const ids = await Promise.all(
      games.map(({ external_id }) => resolveExternalGameId(db, "igdb", external_id)),
    );
    expect(new Set(ids).size).toBe(4);
    expect(ids).not.toContain(null);
    expect(await resolveExternalGameId(db, "steam", "901001")).toBe(ids[reverse ? 1 : 0]);
    for (const at of [1, 2]) {
      if (at === 2) await importIgdbGames(db, ordered.toReversed());
      await linkResellerProducts(db, "gmg", products, at);
      for (const [i, { productId }] of products.entries()) {
        expect.soft(await resolveExternalGameId(db, "gmg", productId), productId).toBeNull();
        const review = await db
          .prepare(
            "SELECT candidates FROM catalog_map_review WHERE provider='gmg' AND external_id=?",
          )
          .bind(productId)
          .first<string>("candidates");
        expect.soft(review, productId).toBe(JSON.stringify(ids.slice(i * 2, i * 2 + 2).sort()));
      }
    }
    const run = vi.fn();
    const worker = { DB: db, AI: { run } } as unknown as WorkerEnv;
    expect(await runMapDecisions(worker, 3)).toMatchObject({ applied: 0 });
    expect(run).not.toHaveBeenCalled();

    // Only a full import can withdraw the competing store claim.
    const withdrawn = { ...games[0], external_ids: [] };
    await importIgdbGames(db, [withdrawn], {}, { metadataOnly: true });
    expect((await resolveCatalogMatches(db, products)).mapped.size).toBe(0);
    await importIgdbGames(db, [withdrawn, games[1]]);
    await linkResellerProducts(db, "gmg", products, 4);
    expect(await resolveExternalGameId(db, "gmg", "amber")).toBe(ids[1]);
    expect(await resolveExternalGameId(db, "gmg", "copper")).toBeNull();
  },
);

it.each([
  ["gog", false, "Pine", "1801"],
  ["gog", true, "Oak", "1802"],
  ["steam", false, "Birch", "1803"],
  ["steam", true, "Cedar", "1804"],
] as const)(
  "uses independent PC evidence despite a %s dispute (reverse import: %s)",
  async (provider, reverse, name, id) => {
    await migrate();
    const { DB: db } = env;
    const { key } = await createAccount();
    const product = { productId: id, title: `${name} Hill Gold Edition` };
    // The same number identifies unrelated products in the two stores.
    const disputed = { provider, external_id: id };
    const independent = {
      provider: provider === "gog" ? "steam" : "gog",
      external_id: id,
    } as const;
    const edition = {
      ...game(id, `${name}: Hill Gold Edition`, "Dreamcast"),
      external_ids: [disputed, independent],
    };
    const other = { ...game(id + "1", "Other Game", pc), external_ids: [disputed] };
    const ordered = reverse ? [other, edition] : [edition, other];
    await importIgdbGames(db, [game(id + "2", `${name} Hill`, pc)]);
    for (const row of ordered) await importIgdbGames(db, [row]);
    const igdb = async (externalId: string) =>
      (await resolveExternalGameId(db, "igdb", externalId))!;
    const target = await igdb(id);
    expect(target).toBeTruthy();
    const owner = await igdb(ordered[0].external_id);
    const ids = [{ provider: "gmg" as const, external_id: id }, disputed, independent];
    const check = async (
      at: number,
      disputedOwner: string,
      clean: string | null,
      candidates: string[] = [],
    ) => {
      await linkResellerProducts(db, "gmg", [product], at);
      const selected = candidates.length ? null : target;
      const expected = [selected, disputedOwner, clean];
      const stored = await Promise.all(
        ids.map((ref) => resolveExternalGameId(db, ref.provider, id)),
      );
      expect.soft(stored).toEqual(expected);
      const response = await call("/v1/games/mappings", {
        key,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      expect(response.status).toBe(200);
      expect.soft(await response.json()).toMatchObject({
        items: expected.map((gameId, i) => ({
          ...ids[i],
          ...(gameId ? { mapping: { id: gameId } } : { mapping: null, error: "game_not_found" }),
        })),
      });
      const review = await db
        .prepare(
          "SELECT candidates, decision FROM catalog_map_review WHERE provider='gmg' AND external_id=?",
        )
        .bind(id)
        .first();
      const held = { candidates: JSON.stringify(candidates.sort()), decision: "review" };
      expect.soft(review).toEqual(selected ? null : held);
    };
    await check(1, owner, target);
    await importIgdbGames(db, ordered.toReversed());
    await check(2, owner, target);

    // Losing the only reliable ID must not promote the weaker base title.
    await importIgdbGames(db, [{ ...edition, external_ids: [disputed] }]);
    await check(3, owner, null, [target]);
    await importIgdbGames(db, [edition]);
    await check(4, owner, target);

    const rival = game(id + "3", `${name} – Hill Gold Edition`, "Dreamcast", id + "4");
    await importIgdbGames(db, [rival]);
    await check(5, owner, target, [target, await igdb(rival.external_id)]);
    // Withdraw the competing claim and the rival's PC release, then replay.
    const withdrawn = [edition, { ...other, external_ids: [] }, { ...rival, external_ids: [] }];
    for (const at of [6, 7]) {
      await importIgdbGames(db, withdrawn);
      await check(at, target, target);
    }
  },
);

it.each(["gog", "epic"] as const)(
  "holds a sole subtitle when another game claims its %s ID",
  async (provider) => {
    await migrate();
    const index = provider === "gog" ? 0 : 1;
    const external_ids = [{ provider, external_id: "902001" }];
    const title = index ? "Blue Cave" : "Green Cave";
    const product = { productId: provider, title };
    const candidate = {
      ...game(String(1700 + index), title.replace(" ", ": "), "Dreamcast"),
      external_ids,
    };
    const other = { ...game(String(1710 + index), "Other Game", pc), external_ids };
    await importIgdbGames(env.DB, index ? [other, candidate] : [candidate, other]);
    await linkResellerProducts(env.DB, "gmg", [product], 1);
    expect(await resolveExternalGameId(env.DB, "gmg", provider)).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT decision FROM catalog_map_review WHERE provider='gmg' AND external_id=?",
      )
        .bind(provider)
        .first("decision"),
    ).toBe("review");
  },
);

it.each([false, true])(
  "keeps the Windows base past nine retired namesakes (reverse import: %s)",
  async (reverse) => {
    const db = await database(reverse);
    const base = game("1200", "Wide Ocean", pc);
    const retired = Array.from({ length: 9 }, (_, i) =>
      game(String(1201 + i), "Wide: Ocean Gold Edition", "Dreamcast"),
    );
    const product = { productId: "wide", title: "Wide Ocean Gold Edition" };
    if (reverse) await importIgdbGames(db, retired);
    await importIgdbGames(db, [base]);
    const id = await resolveExternalGameId(db, "igdb", "1200");
    expect(id).toBeTruthy();
    await linkResellerProducts(db, "gmg", [product], 1);
    expect(await resolveExternalGameId(db, "gmg", "wide")).toBe(id);
    if (!reverse) await importIgdbGames(db, retired);
    const outcome = await linkResellerProducts(db, "gmg", [product], 2);
    expect(await resolveExternalGameId(db, "gmg", "wide")).toBe(id);
    expect(outcome).toMatchObject({ linked: 1, written: 0, unlinked: 0 });
    expect((await resolveCatalogMatches(db, [product])).mapped.get("wide")).toEqual({
      gameId: id,
      method: "edition_base",
    });
    // The ninth entry must also be checked before ruling the whole tier out.
    await importIgdbGames(db, [
      { ...retired[8], metadata: { ...retired[8].metadata, platforms: [] } },
    ]);
    expect((await resolveCatalogMatches(db, [product])).mapped.has("wide")).toBe(false);
  },
);

it.each([false, true])("keeps Fanatical's explicit parent (edition first: %s)", async (reverse) => {
  const db = await database(reverse);
  const edition = game("1301", "Misty: Wood Deluxe", pc);
  if (reverse) await importIgdbGames(db, [edition]);
  await importStoreGames(db, "steam", [{ external_id: "901301", name: "Misty Wood" }]);
  const id = await resolveExternalGameId(db, "steam", "901301");
  expect(id).toBeTruthy();
  const product = { productId: "misty", title: "Misty Wood Deluxe", parentSlug: "misty-wood" };
  for (const at of [1, 2]) {
    if (at === 2 && !reverse) await importIgdbGames(db, [edition]);
    await linkStoreProducts(db, "fanatical", [product], at);
    expect(await resolveExternalGameId(db, "fanatical", "misty")).toBe(id);
  }
});

it("batches four-word misses and still finds the last subtitle", async () => {
  await migrate();
  await importIgdbGames(env.DB, [game("1601", "Quiet Garden Lake: Shore", pc)]);
  const missing = Array.from({ length: 1000 }, (_, i) => ({
    productId: String(i),
    title: `Quiet Garden Lake a${i}`,
  }));
  const { db, usage } = countD1Usage(env.DB);
  const batches = vi.spyOn(db, "batch");
  const { mapped } = await resolveCatalogMatches(db, [
    ...missing,
    { productId: "last", title: "Quiet Garden Lake Shore" },
  ]);
  expect([...mapped.keys()]).toEqual(["last"]);
  // Three batches each of names and slugs, three tier statements,
  // and a PC evidence check for the hit.
  expect(batches.mock.calls.map(([statements]) => statements.length)).toEqual([6, 3, 1]);
  expect(usage().d1_rows_read).toBeLessThan(3 * missing.length);
});

it("does not infer separators for packs or collections", async () => {
  await migrate();
  const labels = ["Pack", "Collection", "Trilogy", "Bundle", "Twin Pack", "2Pack"];
  await importIgdbGames(
    env.DB,
    labels.map((label, i) => game(String(1400 + i), "Fog: Coast " + label, pc)),
  );
  const products = labels.map((label, i) => ({
    productId: "fog-" + i,
    title: "Fog Coast " + label,
  }));
  await importIgdbGames(env.DB, [game("1410", "Fog: Coast", pc)]);
  expect(
    (
      await resolveCatalogMatches(env.DB, [
        ...products,
        { productId: "fog", title: "Fog Coast", edition: "Collection" },
      ])
    ).mapped.size,
  ).toBe(0);
});

it("preserves apostrophes and digits on PC and Switch and checks competing spellings", async () => {
  await migrate();
  const games = [
    game("1501", "Wren’s Wake 2: Dawn", pc),
    game("1502", "Wren’s Wake 3 – Dawn", "Nintendo Switch"),
    game("1503", "Stone: Garden", "Nintendo Switch 2"),
  ];
  await importIgdbGames(env.DB, games);
  const product = { productId: "wren", title: "Wren's Wake 2 Dawn" };
  const offers = ["Wren's Wake 3 Dawn", "Stone Garden"].map((title, i) => ({
    productId: "7001990000000" + i,
    status: "no_price" as const,
    meta: { title, kind: "game" as const },
  }));
  await linkResellerProducts(env.DB, "gmg", [product], 1);
  await linkEshopProducts(env.DB, offers, 1);
  const ids = await Promise.all(
    games.map(({ external_id }) => resolveExternalGameId(env.DB, "igdb", external_id)),
  );
  const stored = () =>
    Promise.all([
      resolveExternalGameId(env.DB, "gmg", "wren"),
      ...offers.map(({ productId }) => resolveExternalGameId(env.DB, "eshop", productId)),
    ]);
  expect(await stored()).toEqual(ids);
  await importIgdbGames(env.DB, [
    game("1504", "Wren's: Wake 2 Dawn", pc),
    game("1505", "Wren's Wake: 3 Dawn", "Nintendo Switch 2"),
  ]);
  await linkResellerProducts(env.DB, "gmg", [product], 2);
  await linkEshopProducts(env.DB, offers, 2);
  expect(await stored()).toEqual([null, null, ids[2]]);
});
