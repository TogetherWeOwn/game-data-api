import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { readXbox360Evidence } from "../scripts/verify-xbox360-mappings";
import { acquireCatalogLease, guardCatalogLease, releaseCatalogLease } from "../src/catalog/lease";
import { snapshotMappingStatus } from "../src/catalog/mapstatus";
import type { IgdbGame } from "../src/catalog/model";
import { runCatalogRefresh } from "../src/catalog/refresh";
import { importIgdbGames, publishXbox360Mappings, resolveExternalGameId } from "../src/catalog/repository";
import { xbox360Mappings } from "../src/catalog/xbox360-mappings";
import { applyOffers } from "../src/prices/refresh";
import { xboxAdapter } from "../src/stores/xbox/adapter";
import { admin, call, createAccount, migrate } from "./helpers";

beforeAll(migrate);

function product() {
  return {
    ProductId: "BPBJ48S1VM0X",
    ProductKind: "Game",
    ProductType: "Game",
    ProductFamily: "Games",
    LocalizedProperties: [{ ProductTitle: "Sniper Elite V2" }],
    Properties: {
      PackageFamilyName: "Xbox360BackwardCompatibil.PrimarySniperEliteV2_ksqcvrsvwz2jp",
      ProductGroupName: "[Fission] Sniper Elite V2 (464F07E8)",
    },
    DisplaySkuAvailabilities: [{
      Sku: { SkuType: "full", Properties: { IsTrial: false, IsBundle: false, FulfillmentType: "XVC", BundledSkus: [] as string[] } },
      Availabilities: [{
        Actions: ["Purchase"], AlternateIds: [{ IdType: "XboxOfferToken", Value: "42d67000-0000-4000-8000-0000464f07e8" }],
      }],
    }],
  };
}

it("requires a standalone backwards-compatible purchase and matching exact Microsoft IDs", () => {
  const good = product();
  const extract = (...Products: unknown[]) => readXbox360Evidence({ Products }, [good.ProductId, "C4TX3X5K111K"]);
  expect(extract(good)).toEqual([{
    productId: good.ProductId, titleId: "464f07e8", purchaseToken: "42d67000-0000-4000-8000-0000464f07e8",
  }]);
  const variants = [
    { ...good, ProductKind: "Durable" },
    { ...good, LocalizedProperties: [{ ProductTitle: "Sniper Elite V2 Deluxe Edition" }] },
    { ...good, Properties: { ...good.Properties, ProductGroupName: "[Fission] Different title (464F07E9)" } },
    { ...good, Properties: { ...good.Properties, PackageFamilyName: "" } },
    { ...good, DisplaySkuAvailabilities: [] },
    { ...good, DisplaySkuAvailabilities: good.DisplaySkuAvailabilities.map(({ Sku, ...row }) =>
      ({ ...row, Sku: { ...Sku, Properties: { ...Sku.Properties, BundledSkus: ["SECOND"] } } })) },
    { ...good, DisplaySkuAvailabilities: good.DisplaySkuAvailabilities.map(({ Sku, ...row }) =>
      ({ ...row, Sku: { ...Sku, SkuType: "trial", Properties: { ...Sku.Properties, IsTrial: true } } })) },
    { ...good, DisplaySkuAvailabilities: good.DisplaySkuAvailabilities.map(({ Availabilities, ...row }) =>
      ({ ...row, Availabilities: [...Availabilities, {
        Actions: ["Purchase"], AlternateIds: [{ IdType: "XboxOfferToken", Value: "12345600-0000-4000-8000-0000464f07e8" }],
      }] })) },
  ];
  for (const variant of variants) expect(extract(variant)).toEqual([]);
  expect(extract(good, good)).toEqual([]);
  expect(extract(good, { ...good, ProductId: "C4TX3X5K111K" })).toEqual([]);
  expect(extract({ ...good, ProductId: "BX3M8L83BBRW" })).toEqual([]);
});

it("publishes seven exact priced IDs via catalog refresh and keeps deal joins on replay", async () => {
  const metadata = { first_release_date: null, genres: [], platforms: [] };
  const rows: IgdbGame[] = xbox360Mappings.map(({ igdbId, legacyIds }) => ({
    external_id: igdbId, name: `Catalog fixture ${igdbId}`, metadata,
    external_ids: legacyIds.map((external_id) => ({ provider: "xbox", external_id })),
  }));
  const split = rows[0];
  const foreign: IgdbGame = { external_id: "9999998", name: "Separate game", metadata, external_ids: [split.external_ids[1]] };
  await importIgdbGames(env.DB, [foreign, { ...split, external_ids: split.external_ids.slice(0, 1) }, ...rows.slice(1)]);

  const control = "C4TX3X5K111K";
  const ids = [...xbox360Mappings.map(({ productId }) => productId), control];
  const now = Date.now();
  const writePrices = (region: string, currency: string) => applyOffers(env, xboxAdapter, {
    region, checkKey: "bucket:0", fetchedAt: now, bodyHash: `xbox360-${region}`,
    rawResponses: [], unconfirmedIds: [],
    offers: ids.map((productId) => ({
      productId, status: "priced", currency, initialMinor: 1999, finalMinor: 999, discountPercent: 50,
    })),
  });
  await writePrices("us", "USD");
  await writePrices("ca", "CAD");
  const coverage = async (slot: number) => {
    await snapshotMappingStatus(env, now + slot);
    const { stores } = await (await admin("/v1/catalog/mappings/status")).json<{ stores: unknown[] }>();
    return stores;
  };
  const { key } = await createAccount({ plan: "starter" });
  const readDeals = async () => {
    const response = await call("/v1/deals?store=xbox&region=us", { key, origin: `https://${crypto.randomUUID()}.test` });
    expect(response.status).toBe(200);
    return (await response.json<{ items: { productId: string; gameId: string | null }[] }>()).items;
  };
  expect(await coverage(0)).toEqual([expect.objectContaining({ store: "xbox", priced: 8, mapped: 0 })]);
  expect((await readDeals()).map(({ gameId }) => gameId)).toEqual(Array(8).fill(null));

  const bindings = { DB: env.DB, REFRESH_QUEUE: { send: vi.fn() } as unknown as Queue };
  const refresh = async () => {
    await env.DB.prepare("UPDATE catalog_refresh SET next_at = CASE WHEN source = 'gog' THEN 0 ELSE 9999999999999 END").run();
    await runCatalogRefresh(bindings, async () => Response.json({ pages: 1, products: [{ id: "1511212118", title: "Catalog refresh fixture" }] }));
  };
  await refresh();
  expect(await coverage(1)).toEqual([expect.objectContaining({ store: "xbox", priced: 8, mapped: 6 })]);
  expect(await resolveExternalGameId(env.DB, "xbox", xbox360Mappings[0].productId)).toBeNull();

  // The anchors can disappear or move on a later IGDB import. Only unambiguous rows can backfill.
  await importIgdbGames(env.DB, [{ ...foreign, external_ids: [] }, ...rows]);
  await refresh();
  expect(await coverage(2)).toEqual([expect.objectContaining({ store: "xbox", priced: 8, mapped: 7 })]);
  const joined = await Promise.all(xbox360Mappings.map(async ({ productId, igdbId }) =>
    ({ productId, gameId: await resolveExternalGameId(env.DB, "igdb", igdbId) })));
  expect((await readDeals()).map(({ productId, gameId }) => ({ productId, gameId })))
    .toEqual([...joined, { productId: control, gameId: null }]);

  await env.DB.prepare(`
    CREATE TRIGGER reject_xbox_replay BEFORE INSERT ON game_external_ids WHEN NEW.provider = 'xbox'
    BEGIN SELECT RAISE(FAIL, 'Xbox mapping replay wrote rows'); END
  `).run();
  const owner = (await acquireCatalogLease(env.DB, Date.now()))!;
  try {
    await publishXbox360Mappings(env.DB, guardCatalogLease(env.DB, owner));
    await importIgdbGames(env.DB, rows.map((row) => ({ ...row, name: `${row.name} updated` })));
    expect(await coverage(3)).toEqual([expect.objectContaining({ store: "xbox", priced: 8, mapped: 7 })]);
  } finally {
    await releaseCatalogLease(env.DB, owner);
    await env.DB.prepare("DROP TRIGGER reject_xbox_replay").run();
  }
  await importIgdbGames(env.DB, [{ ...split, external_ids: split.external_ids.slice(0, 1) }]);
  await refresh();
  expect(await coverage(4)).toEqual([expect.objectContaining({ store: "xbox", priced: 8, mapped: 6 })]);

  await importIgdbGames(env.DB, [split]);
  const foreignId = await resolveExternalGameId(env.DB, "igdb", foreign.external_id);
  const { productId } = xbox360Mappings[0];
  const competing = env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('xbox', ?, ?)")
    .bind(productId, foreignId);
  const batch = vi.fn(async (statements: D1PreparedStatement[]) => {
    await competing.run();
    return env.DB.batch(statements);
  });
  const racingDb = { prepare: env.DB.prepare.bind(env.DB), batch } as unknown as D1Database;
  const replayOwner = (await acquireCatalogLease(env.DB, Date.now()))!;
  try {
    await publishXbox360Mappings(racingDb, guardCatalogLease(env.DB, replayOwner));
    expect(batch).toHaveBeenCalledOnce();
    expect(await resolveExternalGameId(env.DB, "xbox", productId)).toBe(foreignId);
  } finally {
    await releaseCatalogLease(env.DB, replayOwner);
  }
});
