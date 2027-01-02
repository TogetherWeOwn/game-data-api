import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { importIgdbGames, resolveExternalGameId } from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { resolveCatalogMatches } from "../../src/stores/catalog-map";
import { call, createAccount, migrate } from "../helpers";
import { onWrites } from "./write-batches";

const game = (external_id: string, name: string) => ({
  external_id,
  name,
  metadata: { first_release_date: null, genres: [], platforms: ["PC (Microsoft Windows)"] },
  external_ids: [],
});

it("keeps a disputed subtitle ahead of the base across cosmetic listing changes", async () => {
  await migrate();
  const { DB: db } = env;
  const { key } = await createAccount();
  const title = "Brûme du Lac Deluxe";
  const productId = "brume";
  const observe = (at: number, name: string, database = db) =>
    linkResellerProducts(database, "gmg", [{ productId, title: name }], at);
  const check = async (expected: string | null, review: unknown) => {
    const stored = await resolveExternalGameId(db, "gmg", productId);
    const row = await db
      .prepare(
        "SELECT candidates, decision, game_id, decided_by FROM catalog_map_review WHERE provider='gmg' AND external_id='brume'",
      )
      .first();
    const response = await call("/v1/games/mappings", {
      key,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [{ provider: "gmg", external_id: productId }] }),
    });
    expect(response.status).toBe(200);
    expect.soft(await response.json()).toMatchObject({
      items: [
        expected ? { mapping: { id: expected } } : { mapping: null, error: "game_not_found" },
      ],
    });
    expect({ stored, row }).toEqual({ stored: expected, row: review });
  };

  await importIgdbGames(db, [game("400", "Brûme du Lac"), game("401", "Brûme: du Lac Deluxe")]);
  const first = await resolveExternalGameId(db, "igdb", "401");
  expect(first).toBeTruthy();
  await observe(1, title);
  await check(first, null);

  await importIgdbGames(db, [game("402", "Brûme du: Lac Deluxe")]);
  const second = await resolveExternalGameId(db, "igdb", "402");
  expect(second).toBeTruthy();
  const candidates = JSON.stringify([first, second].sort());
  const pending = { candidates, decision: null, game_id: null, decided_by: null };
  await observe(2, title);
  await check(null, pending);

  const tagged = title + " (PC)";
  const interrupted = onWrites((batch) =>
    db.batch([...batch, db.prepare("SELECT * FROM missing_table")]),
  );
  await expect(observe(4, tagged, interrupted)).rejects.toThrow("missing_table");
  await check(null, pending);
  for (const at of [4, 4, 5]) {
    await observe(at, tagged);
    await check(null, pending);
  }
  await observe(3, "Brûme du Lac");
  await check(null, pending);

  await db.batch([
    db
      .prepare(`UPDATE catalog_map_review SET decision='applied', decided_by='manual', game_id=?, decided_at=6
      WHERE provider='gmg' AND external_id='brume'`)
      .bind(second),
    db
      .prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('gmg','brume',?)",
      )
      .bind(second),
  ]);
  await observe(7, title + "™ (Ubisoft Connect)");
  await check(second, { candidates, decision: "applied", game_id: second, decided_by: "manual" });

  await importIgdbGames(db, [game("402", "Another Game")]);
  await observe(8, tagged);
  await check(first, null);
  await observe(9, "Another Game");
  await check(second, null);
});

it("checks every break before Deluxe on a tagged publisher listing and still prefers exact titles", async () => {
  await migrate();
  const { DB: db } = env;
  const title = "Café Lune Deluxe";
  await importIgdbGames(db, [
    game("410", "Café: Lune Deluxe"),
    game("411", "Café Lune: Deluxe"),
    game("412", "Quiet Bay (EA app)"),
    game("413", "Quiet Bay"),
  ]);
  const { mapped, ambiguous } = await resolveCatalogMatches(db, [
    { productId: "cafe", title: title + " (EA app)", exactTitle: true },
    { productId: "bay", title: "Quiet Bay (EA app)", exactTitle: true },
  ]);
  const id = (value: string) => resolveExternalGameId(db, "igdb", value);
  expect([...mapped]).toEqual([["bay", { gameId: await id("412"), method: "title" }]]);
  expect(ambiguous.get("cafe")).toMatchObject({
    title,
    candidates: [await id("410"), await id("411")].sort(),
  });
});

it.each(["metadata", "backfill", "overlap", "competitor"])(
  "rechecks subtitle publication during %s changes",
  async (scenario) => {
    await migrate();
    const { DB: db } = env;
    const { key } = await createAccount();
    const pending = scenario === "backfill";
    const overlap = scenario === "overlap";
    const competitor = game("424", "Copper Hollow: Tide");
    const edition =
      pending || overlap
        ? game("421", "Flint: Heath Gold Edition")
        : game("422", scenario === "competitor" ? "Copper: Hollow Tide" : "Saffron: Hollow Tide");
    const consoleGame = game("425", "Flint Heath: Gold Edition");
    consoleGame.metadata.platforms = ["Dreamcast"];
    await importIgdbGames(db, [
      overlap ? consoleGame : game("420", "Flint Heath"),
      game("423", "Winter Sky"),
      edition,
    ]);
    const id = await resolveExternalGameId(db, "igdb", edition.external_id);
    expect(id).toBeTruthy();
    const exact = pending ? id : await resolveExternalGameId(db, "igdb", "423");
    expect(exact).toBeTruthy();
    const products = [
      { productId: scenario, title: edition.name.replace(":", "") },
      { productId: scenario + "-exact", title: pending ? edition.name : "Winter Sky" },
    ];
    const observe = async (at: number, expected: string | null, database = db) => {
      await linkResellerProducts(database, "gmg", products, at);
      const ids = products.map(({ productId }) => ({
        provider: "gmg" as const,
        external_id: productId,
      }));
      const response = await call("/v1/games/mappings", {
        key,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      expect(response.status).toBe(200);
      expect.soft(await response.json()).toMatchObject({
        items: [
          expected ? { mapping: { id: expected } } : { mapping: null, error: "game_not_found" },
          { mapping: { id: exact } },
        ],
      });
      expect.soft(await resolveExternalGameId(db, "gmg", scenario)).toBe(expected);
      expect(await resolveExternalGameId(db, "gmg", scenario + "-exact")).toBe(exact);
    };
    if (pending) {
      await db.prepare("INSERT INTO pc_store_backfill VALUES (0)").run();
      await observe(1, null);
    } else {
      let changed = false;
      const racing = onWrites(async (batch) => {
        if (!changed) {
          changed = true;
          if (scenario === "competitor") await importIgdbGames(db, [competitor]);
          else {
            await importIgdbGames(
              db,
              [{ ...edition, metadata: { ...edition.metadata, platforms: ["Dreamcast"] } }],
              {},
              { metadataOnly: true },
            );
          }
        }
        return db.batch(batch);
      });
      await observe(1, null, racing);
      expect(changed).toBe(true);
    }
    for (const at of [1, 2]) await observe(at, null);
    if (pending) await db.prepare("DELETE FROM pc_store_backfill").run();
    else if (scenario === "competitor") await importIgdbGames(db, [game("424", "Other Game")]);
    else await importIgdbGames(db, [edition]);
    for (const at of [3, 4]) await observe(at, id);
  },
);

it("retries a sole edition match when a competing subtitle arrives", async () => {
  await migrate();
  const { DB: db } = env;
  const edition = game("501", "Amber Heath: Gold Edition");
  await importIgdbGames(db, [edition]);
  const id = await resolveExternalGameId(db, "igdb", "501");
  expect(id).toBeTruthy();

  const listing = { productId: "amber", title: "Amber Heath Gold Edition" };
  const observe = (at: number, database = db) =>
    linkResellerProducts(database, "gmg", [listing], at);
  const stored = () => resolveExternalGameId(db, "gmg", listing.productId);
  let attempts = 0;
  const racing = onWrites(async (batch) => {
    attempts++;
    if (attempts === 1) await importIgdbGames(db, [game("502", "Amber: Heath Gold Edition")]);
    return db.batch(batch);
  });

  expect(await observe(1, racing)).toMatchObject({ written: 0, unmatched: 1, unlinked: 0 });
  expect(attempts).toBe(2);
  expect(await stored()).toBeNull();
  expect(await observe(2)).toMatchObject({ written: 0, unmatched: 1, unlinked: 0 });
  expect(await stored()).toBeNull();

  await linkResellerProducts(db, "gmg", [{ productId: "exact", title: edition.name }], 3);
  expect(await resolveExternalGameId(db, "gmg", "exact")).toBe(id);

  await importIgdbGames(db, [game("502", "Other Game")]);
  expect(await observe(4)).toMatchObject({ written: 1 });
  expect(await stored()).toBe(id);
});

it.each([
  ["base", "510", "511", "Birch Vale", "Birch: Vale Gold Edition", "Birch Vale Gold Edition"],
  [
    "edition",
    "512",
    "513",
    "Slate: Heath Gold Edition",
    "Slate Heath Gold Edition",
    "Slate Heath Gold Edition",
  ],
  ["plain", "514", "515", "Cedar: Hill", "Cedar Hill", "Cedar Hill"],
])(
  "retries %s when a higher priority title arrives",
  async (scenario, initialId, arrivingId, initial, arriving, title) => {
    await migrate();
    const { DB: db } = env;
    await importIgdbGames(db, [game(initialId, initial)]);
    const listing = { productId: scenario, title };
    let attempts = 0;
    const racing = onWrites(async (batch) => {
      if (++attempts === 1) await importIgdbGames(db, [game(arrivingId, arriving)]);
      return db.batch(batch);
    });
    const result = await linkResellerProducts(racing, "gmg", [listing], 1);
    expect(attempts).toBe(2);
    expect(result.written).toBe(1);
    const winner = await resolveExternalGameId(db, "igdb", arrivingId);
    expect(winner).toBeTruthy();
    expect(await resolveExternalGameId(db, "gmg", scenario)).toBe(winner);
  },
);
