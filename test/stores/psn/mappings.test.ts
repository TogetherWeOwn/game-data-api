import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import type { IgdbGame } from "../../../src/catalog/model";
import { importIgdbGames, resolveExternalGameId } from "../../../src/catalog/repository";
import { refreshListingEntry } from "../../../src/prices/listing";
import type { PlanEntry } from "../../../src/prices/types";
import { psnAdapter } from "../../../src/stores/psn/adapter";
import { call, createAccount, migrate } from "../../helpers";

beforeAll(migrate);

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
      env,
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
  return { game, detail, checkOffers, conceptId };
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
