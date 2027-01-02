import { applyD1Migrations } from "cloudflare:test";
import { IgdbClient } from "../../../src/catalog/igdb";
import { runCatalogRefresh } from "../../../src/catalog/refresh";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { IgdbGame } from "../../../src/catalog/model";
import { importIgdbGames, resolveExternalGameId } from "../../../src/catalog/repository";
import { DAY_MS } from "../../../src/prices/engine";
import { refreshListingEntry } from "../../../src/prices/listing";
import type { PlanEntry } from "../../../src/prices/types";
import { psnAdapter } from "../../../src/stores/psn/adapter";
import { call, createAccount, migrate } from "../../helpers";

beforeAll(migrate);
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM price_check").run();
});

const sku = (n: number) => `UP0001-PPSA00076_00-FIXTURE${String(n).padStart(9, "0")}`;
const mapped = (id: string) => resolveExternalGameId(env.DB, "psn", id);

function fixture(n: number) {
  const conceptId = String(8800000 + n);
  const game: IgdbGame = {
    external_id: String(76000 + n),
    name: "Harbor Lights II",
    metadata: { first_release_date: 1735689600, genres: [], platforms: ["PlayStation 5"] },
    external_ids: [{ provider: "psn", external_id: conceptId }],
  };

  async function detail(
    id: string,
    options: {
      name?: string;
      concept?: unknown;
      at?: number;
      entry?: PlanEntry;
      region?: string;
      db?: D1Database;
    } = {},
  ) {
    const {
      name = game.name,
      concept = { id: conceptId },
      at = Date.now(),
      region = "us",
    } = options;
    const market = psnAdapter.regions.find((r) => r.code === region)!;
    const entry = options.entry ?? psnAdapter.detailRequest(id, market);
    const price = {
      currencyCode: market.currency,
      basePriceValue: 2000,
      discountedValue: 1000,
      discountText: "-50%",
    };
    const productRetrieve = { id, name, concept, webctas: [{ type: "ADD_TO_CART", price }] };
    const result = await refreshListingEntry(
      { ...env, DB: options.db ?? env.DB },
      psnAdapter,
      { kind: "price.detail", store: "psn", region, entry, sweepAt: at },
      async () => Response.json({ data: { productRetrieve } }),
      () => at,
    );
    expect(result).toMatchObject({ storeCalls: 1, productsChecked: 1, rejected: 0 });
    return result.changes;
  }

  async function checkOffers(expected: string[], unmapped: string[] = []) {
    const gameId = await resolveExternalGameId(env.DB, "igdb", game.external_id);
    expect(gameId).toBeTruthy();
    const { key } = await createAccount({ plan: "starter" });
    const get = async (path: string) => {
      const response = await call(path, { key, origin: `https://${crypto.randomUUID()}.test` });
      expect(response.status).toBe(200);
      return response;
    };
    const { data } = await (
      await get(`/v1/games/${gameId}/prices?region=us`)
    ).json<{
      data: { offers: { productId: string }[] };
    }>();
    const { items } = await (
      await get("/v1/deals?store=psn&region=us")
    ).json<{
      items: { productId: string; gameId: string | null }[];
    }>();
    const deals = new Map(items.map((item) => [item.productId, item.gameId]));
    expect.soft(data.offers.map(({ productId }) => productId).sort()).toEqual(expected);
    for (const id of expected) expect.soft(deals.get(id)).toBe(gameId);
    for (const id of unmapped) expect(deals.get(id)).toBeNull();
  }
  const grid = (id: string, name: string, at: number, concept = conceptId) =>
    refreshListingEntry(
      env,
      psnAdapter,
      {
        kind: "price.listing",
        store: "psn",
        region: "us",
        sweep: "full",
        first: true,
        sweepAt: at,
        entry: psnAdapter.listingPlan(psnAdapter.regions[0])[0],
      },
      async () =>
        Response.json({
          data: {
            categoryGridRetrieve: {
              products: [
                {
                  id,
                  name,
                  concept: { id: concept },
                  storeDisplayClassification: "FULL_GAME",
                  price: {
                    upsellServiceBranding: ["NONE"],
                    upsellText: null,
                    basePrice: "$20.00",
                    discountedPrice: "$10.00",
                    discountText: "-50%",
                    isFree: false,
                  },
                },
              ],
              pageInfo: { offset: 0, size: 1000, totalCount: 1, isLast: true },
            },
          },
        }),
      () => at,
    );
  return { game, detail, checkOffers, conceptId, grid };
}

it("links each matching product under its own ID and keeps the links on IGDB replay", async () => {
  const { game, detail, checkOffers } = fixture(1);
  await importIgdbGames(env.DB, [game]);
  expect(await detail(sku(1), { name: "Harbor Lights™ 2 Standard Edition PS4 & PS5" })).toBe(1);
  expect(await detail(sku(2))).toBe(1);
  await checkOffers([sku(1), sku(2)]);
  await importIgdbGames(env.DB, [game]);
  await checkOffers([sku(1), sku(2)]);
});

it("uses a late concept import and withdraws a derived link when the concept goes away", async () => {
  const { game, detail, checkOffers } = fixture(2);
  await detail(sku(3));
  expect(await mapped(sku(3))).toBeNull();
  await importIgdbGames(env.DB, [game]);
  await checkOffers([sku(3)]);
  await importIgdbGames(env.DB, [{ ...game, external_ids: [] }]);
  await checkOffers([], [sku(3)]);
});

it("does not map by title, shared product group or concept alone", async () => {
  const { game, detail, checkOffers } = fixture(3);
  await importIgdbGames(env.DB, [game]);
  await detail(sku(4), { concept: null });
  await detail(sku(5), { concept: { id: "bad" } });
  await detail(sku(6), { concept: { id: "8899999" } });
  await detail(sku(7), { name: "Harbor Lights II + Another Game Bundle" });
  await detail(sku(8), { name: "Harbor Lights II Ultimate Edition" });
  await detail(sku(9), { name: "Harbor Lights II (2001)" });
  await detail(sku(10), { name: "Harbor Lights III" });
  await checkOffers([], [4, 5, 6, 7, 8, 9, 10].map(sku));
});

it("rechecks platform and competing catalog claims, including claims on another page", async () => {
  const { game, detail, conceptId } = fixture(4);
  await importIgdbGames(env.DB, [
    { ...game, metadata: { ...game.metadata, platforms: ["Xbox One"] } },
  ]);
  await detail(sku(11));
  expect(await mapped(sku(11))).toBeNull();
  await importIgdbGames(env.DB, [game], {}, { metadataOnly: true });
  const owner = await mapped(conceptId);
  expect(owner).toBeTruthy();
  expect(await mapped(sku(11))).toBe(owner);
  const competing = { ...game, external_id: "76999" };
  await importIgdbGames(env.DB, [competing]);
  expect(await mapped(sku(11))).toBeNull();
  await importIgdbGames(env.DB, [{ ...competing, external_ids: [] }]);
  expect(await mapped(sku(11))).toBe(owner);
});

it("honors newer conflicting titles even at the same price and preserves direct IGDB links", async () => {
  const { game, detail, conceptId } = fixture(5);
  await importIgdbGames(env.DB, [game]);
  const start = Date.now();
  await detail(sku(12), { at: start });
  expect(await mapped(sku(12))).toBe(await mapped(conceptId));
  expect(await detail(sku(12), { name: "Another Game", at: start + 2 })).toBe(0);
  await detail(sku(12), { at: start + 1 });
  expect(await mapped(sku(12))).toBeNull();
  await detail(sku(13));
  const direct: IgdbGame = {
    ...game,
    external_id: "76998",
    name: "Other edition",
    external_ids: [{ provider: "psn", external_id: sku(13) }],
  };
  await importIgdbGames(env.DB, [direct]);
  await detail(sku(13));
  await importIgdbGames(env.DB, [game]);
  expect(await mapped(sku(13))).toBe(
    await resolveExternalGameId(env.DB, "igdb", direct.external_id),
  );
});

it("uses the grid only to rule out bundles, add-ons and conflicting titles", async () => {
  const { game, detail, checkOffers } = fixture(6);
  await importIgdbGames(env.DB, [game]);
  const products = [
    ["FULL_GAME", "Harbor Lights II PS5"],
    ["GAME_BUNDLE", game.name],
    ["ADD_ON_PACK", game.name],
    ["FULL_GAME", "Other title"],
  ].map(([storeDisplayClassification, name], i) => ({
    id: sku(14 + i),
    name,
    storeDisplayClassification,
    price: { basePrice: "$20.00", discountedPrice: "$10.00", discountText: "-50%", isFree: false },
  }));
  const pageInfo = { offset: 0, size: 1000, totalCount: products.length, isLast: true };
  const entry = psnAdapter.listingPlan(psnAdapter.regions[0])[0];
  const at = Date.now();
  const grid = await refreshListingEntry(
    env,
    psnAdapter,
    {
      kind: "price.listing",
      store: "psn",
      region: "us",
      sweep: "full",
      first: true,
      sweepAt: at,
      entry,
    },
    async () => Response.json({ data: { categoryGridRetrieve: { products, pageInfo } } }),
    () => at,
  );
  expect(grid.storeCalls).toBe(1);
  expect(grid.details).toHaveLength(4);
  await checkOffers(
    [],
    products.map((product) => product.id),
  );
  for (const [i, request] of grid.details.entries())
    expect(await detail(products[i].id, { at: at + 1, entry: request })).toBe(0);
  await checkOffers([sku(14)], [15, 16, 17].map(sku));
});

it("leaves a SKU with conflicting store concepts unmapped across regions", async () => {
  const { game, detail, conceptId } = fixture(7);
  const other = { id: "8800700" };
  await importIgdbGames(env.DB, [
    { ...game, external_ids: [...game.external_ids, { provider: "psn", external_id: other.id }] },
  ]);
  await detail(sku(18));
  expect(await mapped(sku(18))).toBe(await mapped(conceptId));
  await detail(sku(18), { region: "gb", concept: other });
  expect(await mapped(sku(18))).toBeNull();
});

it("restores the latest detail after a direct SKU claim is withdrawn", async () => {
  const { game, detail, conceptId } = fixture(8);
  const id = sku(19);
  const direct: IgdbGame = {
    ...game,
    external_id: "76997",
    external_ids: [{ provider: "psn", external_id: id }],
  };
  await importIgdbGames(env.DB, [game]);
  await detail(id, { at: 100 });
  await importIgdbGames(env.DB, [direct]);
  await detail(id, { at: 200, concept: null });
  await detail(id, { at: 300 });
  await importIgdbGames(env.DB, [direct]);
  expect(await mapped(id)).toBe(await resolveExternalGameId(env.DB, "igdb", direct.external_id));
  await importIgdbGames(env.DB, [{ ...direct, external_ids: [] }]);
  expect(await mapped(id)).toBe(await mapped(conceptId));
});

it("withdraws missing concepts and ignores delayed evidence", async () => {
  const { game, detail, conceptId } = fixture(9);
  await importIgdbGames(env.DB, [game]);
  const id = sku(20);
  await detail(id, { at: 100 });
  await detail(id, { at: 300, concept: null });
  await detail(id, { at: 200 });
  expect(await mapped(id)).toBeNull();
  await detail(id, { at: 400 });
  expect(await mapped(id)).toBe(await mapped(conceptId));
});

it("keeps the latest grid veto across standalone and delayed details", async () => {
  const { game, detail, conceptId, grid } = fixture(10);
  const id = sku(21);
  await importIgdbGames(env.DB, [game]);
  const at = Date.now();
  await detail(id, { at });
  await grid(id, "Wrong", at + 2);
  expect.soft(await mapped(id)).toBeNull();
  await grid(id, game.name, at + 1);
  await detail(id, { at: at + 3 });
  expect.soft(await mapped(id)).toBeNull();
  await grid(id, game.name, at + 4, "8888888");
  expect(await mapped(id)).toBeNull();
  await grid(id, game.name, at + 5);
  expect(await mapped(id)).toBe(await mapped(conceptId));
});

it("waits for a complete IGDB replay across migration, interruption and cached pages", async () => {
  const db = env.UNMIGRATED_DB;
  const { game, detail, conceptId } = fixture(11);
  const id = sku(22);
  const migration = env.TEST_MIGRATIONS.find((m) => m.name.includes("psn_product_concepts"))!;
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m !== migration),
  );
  const bindings = {
    DB: db,
    REFRESH_QUEUE: env.REFRESH_QUEUE,
    IGDB_CLIENT_ID: "synthetic",
    IGDB_CLIENT_SECRET: "synthetic",
  };
  const first = { games: [game], nextCursor: 76011 };
  const last = { games: [], nextCursor: null };
  const spy = vi.spyOn(IgdbClient.prototype, "page").mockResolvedValue(first);
  const run = () =>
    runCatalogRefresh(bindings, async () => {
      throw Error("unexpected fetch");
    });
  const due = () =>
    db
      .prepare(
        "UPDATE catalog_refresh SET next_at=CASE WHEN source='igdb' THEN 0 ELSE 9999999999999 END",
      )
      .run();
  await due();
  const legacyHash = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(first.games))),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  // Pre-migration IDs and a cached page, with the old sweep partway through.
  await db.batch([
    db
      .prepare(
        "INSERT INTO games(id,slug,display_name,search_name,display_source,display_metadata) VALUES ('owner','harbor',?,'harbor lights ii','igdb',?)",
      )
      .bind(game.name, JSON.stringify(game.metadata)),
    db
      .prepare(
        "INSERT INTO game_external_ids(provider,external_id,game_id) VALUES ('igdb',?,'owner'),('psn',?,'owner')",
      )
      .bind(game.external_id, conceptId),
    db.prepare("INSERT INTO catalog_page_hashes VALUES ('igdb',0,?)").bind(legacyHash),
    db.prepare("UPDATE catalog_refresh SET cursor=76011 WHERE source='igdb'"),
  ]);
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect(
    await db
      .prepare("SELECT hash FROM catalog_page_hashes WHERE source = 'igdb' AND cursor = 0")
      .first("hash"),
  ).toBe(legacyHash);
  await detail(id, { db });
  const link = () => resolveExternalGameId(db, "psn", id);
  expect.soft(await link()).toBeNull();
  await run();
  expect.soft(spy).toHaveBeenCalledWith(0);
  spy.mockRejectedValueOnce(new Error("interrupted"));
  await run();
  expect.soft(await link()).toBeNull();
  await due();
  spy.mockResolvedValue(last);
  await run();
  expect(await link()).toBe("owner");
  await due();
  spy.mockResolvedValueOnce(first);
  await run();
  await run();
  expect(await link()).toBe("owner");
  spy.mockRestore();
});

it("rechecks a changed grid concept until a fresh detail confirms it", async () => {
  const { game, detail, grid, conceptId } = fixture(10);
  const id = sku(22);
  const start = Date.now();
  await importIgdbGames(env.DB, [game]);
  await detail(id, { at: start });
  const owner = await mapped(conceptId);
  expect(owner).toBeTruthy();
  expect(await mapped(id)).toBe(owner);
  const next = "8888888";
  await importIgdbGames(env.DB, [
    { ...game, external_ids: [{ provider: "psn", external_id: next }] },
  ]);
  const reads = async (at: number, concept = next) =>
    (await grid(id, game.name, start + at, concept)).details.length;
  expect(await reads(1)).toBe(0);
  const scheduled = [];
  for (const day of [1, 2, 40]) {
    scheduled.push(await reads(day * DAY_MS));
    expect(await mapped(id)).toBeNull();
  }
  expect.soft(scheduled).toEqual([1, 1, 1]);
  await detail(id, { at: start + 40 * DAY_MS + 1, concept: { id: next } });
  expect(await mapped(id)).toBe(owner);
  expect(await reads(44 * DAY_MS)).toBe(0);
  expect(await reads(43 * DAY_MS, conceptId)).toBe(0);
  await detail(id, { at: start + 39 * DAY_MS });
  expect(await mapped(id)).toBe(owner);
});

it("retries a replacement concept with a stale detail title until the titles agree", async () => {
  const { game, detail, grid, conceptId } = fixture(12);
  const id = sku(23);
  const start = Date.now();
  await importIgdbGames(env.DB, [game]);
  await detail(id, { at: start });
  const owner = await mapped(conceptId);
  expect(owner).toBeTruthy();
  expect(await mapped(id)).toBe(owner);

  const next = "8888823";
  const name = "Harbor Lights III";
  await importIgdbGames(env.DB, [
    { ...game, name, external_ids: [{ provider: "psn", external_id: next }] },
  ]);
  const page = async (day: number, title = name) =>
    (await grid(id, title, start + day * DAY_MS, next)).details;
  const [entry] = await page(1);
  expect(entry).toBeDefined();
  const concept = { id: next };
  await detail(id, { at: start + DAY_MS + 1, entry, concept });
  expect(await mapped(id)).toBeNull();
  expect(await page(2)).toHaveLength(0);

  // Leave the first retries undelivered, then use the actual scheduled request.
  const retries = [];
  for (const day of [3, 4, 40]) {
    retries.push(await page(day));
    expect(await mapped(id)).toBeNull();
  }
  expect(retries.map((entries) => entries.length)).toEqual([1, 1, 1]);
  await detail(id, { at: start + 40 * DAY_MS + 1, entry: retries[2][0], concept, name });
  expect(await mapped(id)).toBe(owner);
  expect(await page(44, "Harbor Lights™ 3 Standard Edition PS4 & PS5")).toHaveLength(0);
  expect(await page(43, game.name)).toHaveLength(0);
  await detail(id, { at: start + 4 * DAY_MS + 1, entry: retries[1][0], concept });
  expect(await mapped(id)).toBe(owner);
  expect(await page(45)).toHaveLength(0);
});
