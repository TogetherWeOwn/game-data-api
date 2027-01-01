import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishCatalogLinks } from "../../src/catalog/listing-links";
import { runMapDecisions } from "../../src/catalog/mapdecide";
import { titleSlug } from "../../src/catalog/model";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { linkStoreProducts } from "../../src/catalog/storelinks";
import type { WorkerEnv } from "../../src/env";
import { refreshListingEntry } from "../../src/prices/listing";
import { slugUpsert } from "../../src/prices/slugstore";
import { linkResellerPage } from "../../src/prices/slugs";
import type { CatalogHint, Offer, StoreAdapter } from "../../src/prices/types";
import { gmgAdapter } from "../../src/stores/gmg/adapter";
import { GMG_REGIONS, gmgSliceEntry } from "../../src/stores/gmg/plan";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import gmgSlice from "../fixtures/gmg/algolia-us-58000-60000.json";
import { migrate } from "../helpers";
import { chooseCatalogGame } from "./catalog-review-fixture";
import { onWrites } from "./write-batches";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const t0 = Date.parse("2026-12-03T12:00:00Z");
const stores = { gmg: gmgAdapter, "2game": twoGameAdapter } satisfies Record<string, StoreAdapter>;
type Store = keyof typeof stores;
const providers = Object.keys(stores) as Store[];
const product: Record<Store, string> = { gmg: "synthetic-pc", "2game": "ztorm-900001" };

function hint(store: Store, title: string, productId = product[store]): CatalogHint {
  return stores[store].catalogHint!(
    productId,
    { kind: "game", title },
    `${titleSlug(title)}-steam-key`,
  )!;
}

const observe = (store: Store, title: string, hour: number, db: D1Database = env.DB) =>
  linkResellerProducts(db, store, [hint(store, title)], t0 + hour * HOUR);

async function state(provider: string, externalId: string) {
  const [link, review] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      "SELECT games.display_name AS name, game_id FROM game_external_ids JOIN games ON games.id = game_id WHERE provider = ?1 AND external_id = ?2",
    ).bind(provider, externalId),
    env.DB.prepare(
      "SELECT title, decision, game_id FROM catalog_map_review WHERE provider = ?1 AND external_id = ?2",
    ).bind(provider, externalId),
  ]);
  return { link: link.results[0] ?? null, review: review.results[0] ?? null };
}

/** Counts the rows D1 bills for the batches that publish links, index rows included. */
function metered(failOn?: number) {
  const meter = { batches: 0, rowsWritten: 0 };
  const db = onWrites(async (statements) => {
    meter.batches += 1;
    if (meter.batches === failOn) throw new Error("D1 down");
    const results = await env.DB.batch(statements);
    for (const { meta } of results) meter.rowsWritten += meta.rows_written;
    return results;
  });
  return { meter, db };
}

beforeAll(async () => {
  await migrate();
  await importStoreGames(env.DB, "steam", [
    { external_id: "9100001", name: "Ashen Causeway" },
    { external_id: "9100002", name: "Emberfall" },
    { external_id: "9100003", name: "Emberfall" },
    { external_id: "9100004", name: "Quiet Harbor" },
    { external_id: "4231820", name: "Castlevania: Belmont’s Curse" },
    { external_id: "9100005", name: "Marrow" },
    { external_id: "9100006", name: "Marrow: Definitive Edition" },
    { external_id: "9100007", name: "Rift Runner" },
    // Both titles can produce the same 2Game redirect slug.
    { external_id: "9100008", name: "Copperlight+" },
    { external_id: "9100009", name: "Copperlight" },
  ]);
  const igdb = (external_id: string, name: string, platform: string) => ({
    external_id,
    name,
    external_ids: [],
    metadata: { first_release_date: null, genres: [], platforms: [platform] },
  });
  await importIgdbGames(env.DB, [
    igdb("9200001", "Quarry", "Nintendo DS"),
    igdb("9200002", "Veilbound", "PC (Microsoft Windows)"),
    igdb("9200003", "Veilbound: Ultimate Edition", "PC (Microsoft Windows)"),
  ]);
});

beforeEach(async () => {
  await env.DB.batch(
    [
      "DELETE FROM game_external_ids WHERE provider IN ('gmg', '2game', 'fanatical')",
      "DELETE FROM reseller_link_judged",
      "DELETE FROM catalog_map_review",
      "DELETE FROM store_product_slug",
      "DELETE FROM price_check",
      "DELETE FROM reseller_link_confirmed",
    ].map((sql) => env.DB.prepare(sql)),
  );
});

describe.each(providers)("a delayed %s read between a change and its confirmation", (store) => {
  const reviewTitle = store === "2game" ? "Copperlight" : "Emberfall";
  it.each([
    ["removes no confirmed link", "Ashen Causeway", "Pine Moss"],
    ["erases no confirmed review", reviewTitle, "Pine Moss"],
    ["adds no link after a confirmed miss", "Pine Moss", "Ashen Causeway"],
  ])("%s", async (_, title, late) => {
    await observe(store, title, 0);
    const before = await state(store, product[store]);
    if (title === reviewTitle) expect(before.review).toMatchObject({ decision: null });
    await observe(store, title, 2);
    await observe(store, late, 1);
    expect(await state(store, product[store])).toEqual(before);
    await observe(store, late, 1);
    expect(await state(store, product[store])).toEqual(before);
  });

  it("keeps an applied review and its link, and a valid later change still wins", async () => {
    await observe(store, reviewTitle, 0);
    const decided = await runMapDecisions(
      { ...(env as unknown as WorkerEnv), AI: chooseCatalogGame(reviewTitle) },
      t0 + HOUR / 2,
    );
    expect(decided).toMatchObject({ applied: 1 });
    const before = await state(store, product[store]);
    expect(before).toMatchObject({
      link: { name: reviewTitle },
      review: { decision: "applied" },
    });
    await observe(store, reviewTitle, 2);
    await observe(store, "Pine Moss", 1);
    expect(await state(store, product[store])).toEqual(before);

    await observe(store, "Quiet Harbor", 3);
    expect(await state(store, product[store])).toMatchObject({
      link: { name: "Quiet Harbor" },
      review: null,
    });
    await observe(store, reviewTitle, 2.5);
    expect(await state(store, product[store])).toMatchObject({
      link: { name: "Quiet Harbor" },
      review: null,
    });
  });

  it("applies later changes in order and takes the same read again without a write", async () => {
    await observe(store, "Ashen Causeway", 0);
    await observe(store, "Ashen Causeway", 2);
    const { meter, db } = metered();
    await observe(store, "Ashen Causeway", 2, db);
    expect(meter).toEqual({ batches: 1, rowsWritten: 0 });
    await observe(store, "Pine Moss", 3);
    expect(await state(store, product[store])).toEqual({ link: null, review: null });
    await observe(store, "Pine Moss", 4);
    await observe(store, "Ashen Causeway", 3.5);
    expect(await state(store, product[store])).toEqual({ link: null, review: null });
    await observe(store, "Ashen Causeway", 5);
    expect(await state(store, product[store])).toMatchObject({ link: { name: "Ashen Causeway" } });
  });

  it("lets the catalog change what the confirmed evidence resolves to", async () => {
    await observe(store, "Ashen Causeway", 0);
    await observe(store, "Ashen Causeway", 2);
    await env.DB.prepare("DELETE FROM game_external_ids WHERE provider = ?1 AND external_id = ?2")
      .bind(store, product[store])
      .run();
    await observe(store, "Ashen Causeway", 2);
    expect(await state(store, product[store])).toMatchObject({ link: { name: "Ashen Causeway" } });
  });
});

describe("a delayed read after a mismatched link was corrected", () => {
  const review = { title: expect.stringMatching(/^quarry$/i), decision: null };
  it.each<[store: Store, title: string, old: string, corrected: object, late: string]>([
    [
      "gmg",
      "Veilbound Ultimate Edition",
      "Veilbound",
      { link: { name: "Veilbound: Ultimate Edition" }, review: null },
      "Veilbound",
    ],
    [
      "2game",
      "Marrow Definitive Edition",
      "Marrow",
      { link: { name: "Marrow: Definitive Edition" }, review: null },
      "Marrow",
    ],
    ["gmg", "Rift Runner+", "Rift Runner", { link: null, review: null }, "Rift Runner"],
    ["gmg", "Quarry", "Quarry", { link: null, review }, "Ashen Causeway"],
    ["2game", "Quarry", "Quarry", { link: null, review }, "Ashen Causeway"],
  ])("%s: %s, linked to %s", async (store, title, old, corrected, late) => {
    const id = product[store];
    const gameId = (await env.DB.prepare("SELECT id FROM games WHERE display_name = ?1")
      .bind(old)
      .first<string>("id"))!;
    const mismatch = {
      mapped: new Map([[id, { gameId, method: "title" as const }]]),
      ambiguous: new Map(),
    };
    await publishCatalogLinks(env.DB, store, [id], mismatch, () => t0);
    expect(await state(store, id)).toMatchObject({ link: { name: old } });

    await observe(store, title, 2);
    const after = await state(store, id);
    expect(after).toMatchObject(corrected);
    await observe(store, late, 1);
    expect(await state(store, id)).toEqual(after);
    await observe(store, title, 4);
    await observe(store, late, 3);
    expect(await state(store, id)).toEqual(after);

    await observe(store, late, 5);
    expect(await state(store, id)).toMatchObject({ link: { name: late }, review: null });
  });
});

describe("link confirmations", () => {
  const ids = Array.from({ length: 800 }, (_, n) => `bulk-${String(n).padStart(4, "0")}-pc`);
  const page = (title: string) => ids.map((id) => hint("gmg", title, id));
  const linked = () =>
    env.DB.prepare(
      "SELECT count(*) AS n FROM game_external_ids WHERE provider = 'gmg'",
    ).first<number>("n");

  it("cost one row per chunk of an unchanged sweep, plus one when it expires", async () => {
    await linkResellerProducts(env.DB, "gmg", page("Ashen Causeway"), t0);
    const { meter, db } = metered();
    for (let hour = 1; hour <= 72; hour++) {
      await linkResellerProducts(db, "gmg", page("Ashen Causeway"), t0 + hour * HOUR);
    }
    expect(meter.batches).toBe(144);
    expect(meter.rowsWritten).toBeGreaterThanOrEqual(144);
    expect(meter.rowsWritten).toBeLessThanOrEqual(288);
    const kept = await env.DB.prepare(
      "SELECT count(*) AS n FROM reseller_link_confirmed WHERE provider = 'gmg'",
    ).first<number>("n");
    expect(kept).toBe(50);
  });

  it("cover the batches an interrupted sweep finished, and its retry covers the rest", async () => {
    await linkResellerProducts(env.DB, "gmg", page("Ashen Causeway"), t0);
    const { db } = metered(2);
    const sweep = (target: D1Database, at: number) =>
      linkResellerProducts(target, "gmg", page("Ashen Causeway"), at);
    await expect(sweep(db, t0 + 2 * HOUR)).rejects.toThrow("D1 down");
    await linkResellerProducts(env.DB, "gmg", [hint("gmg", "Pine Moss", ids[0])], t0 + HOUR);
    expect(await linked()).toBe(800);
    const retry = metered();
    await sweep(retry.db, t0 + 2 * HOUR);
    expect(retry.meter).toEqual({ batches: 2, rowsWritten: 1 });
    await linkResellerProducts(env.DB, "gmg", page("Pine Moss"), t0 + HOUR);
    expect(await linked()).toBe(800);
  });

  it("protect the products a mixed batch left alone and the ones it changed", async () => {
    await linkResellerProducts(env.DB, "gmg", page("Ashen Causeway").slice(0, 3), t0);
    await linkResellerProducts(
      env.DB,
      "gmg",
      [
        hint("gmg", "Ashen Causeway", ids[0]),
        hint("gmg", "Quiet Harbor", ids[1]),
        hint("gmg", "Emberfall", ids[2]),
      ],
      t0 + 2 * HOUR,
    );
    await linkResellerProducts(env.DB, "gmg", page("Pine Moss").slice(0, 3), t0 + HOUR);
    expect(await state("gmg", ids[0])).toMatchObject({ link: { name: "Ashen Causeway" } });
    expect(await state("gmg", ids[1])).toMatchObject({ link: { name: "Quiet Harbor" } });
    expect(await state("gmg", ids[2])).toMatchObject({
      link: null,
      review: { title: "Emberfall" },
    });
  });

  it("protect store links, which have no page check in front of them", async () => {
    const read = (title: string, hour: number) =>
      linkStoreProducts(env.DB, "fanatical", [{ productId: "synthetic", title }], t0 + hour * HOUR);
    await read("Ashen Causeway", 0);
    await read("Ashen Causeway", 2);
    await read("Pine Moss", 1);
    expect(await state("fanatical", "synthetic")).toMatchObject({
      link: { name: "Ashen Causeway" },
    });
  });

  it("hold when a GMG product moves to another price slice, whose page check does not know it", async () => {
    const id = "castlevania-belmonts-curse-pc";
    const recorded = gmgSliceEntry(GMG_REGIONS[0], 58_000, 60_000);
    const sweep = async (from: number, hour: number, kind: "game" | "dlc") => {
      const outcome = await refreshListingEntry(
        env,
        {
          ...gmgAdapter,
          parseListing(body, region, _entry, fetchedAt) {
            const parsed = gmgAdapter.parseListing!(body, region, recorded, fetchedAt);
            const offers = parsed.offers.map((offer) => ({
              ...offer,
              meta: { ...offer.meta, kind },
            }));
            return { ...parsed, offers };
          },
        },
        {
          kind: "price.listing",
          store: "gmg",
          region: "us",
          entry: gmgSliceEntry(GMG_REGIONS[0], from, from + 2_000),
          sweep: "full",
          sweepAt: t0,
          first: true,
        },
        async () => new Response(JSON.stringify(gmgSlice), { status: 200 }),
        () => t0 + hour * HOUR,
      );
      expect(outcome.result).toMatch(/^(written|unchanged)$/);
    };
    await sweep(58_000, 0, "game");
    const before = await state("gmg", id);
    expect(before.link?.game_id).toBe(await resolveExternalGameId(env.DB, "steam", "4231820"));
    await sweep(58_000, 2, "game");
    await sweep(56_000, 1, "dlc");
    expect(await state("gmg", id)).toEqual(before);
    await sweep(56_000, 3, "dlc");
    expect((await state("gmg", id)).link).toBeNull();
  });

  it("settle on 2Game slugs older than the kept window, which every sweep sends again", async () => {
    const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
    const id = product["2game"];
    const see = (title: string, at: number) =>
      slugUpsert(env.DB, "2game", id, `${titleSlug(title)}-steam-key`, at).run();
    const sweep = (at: number, db: D1Database = env.DB) =>
      linkResellerPage(
        { ...env, DB: db, REFRESH_QUEUE: queue } as unknown as WorkerEnv,
        twoGameAdapter,
        [{ productId: id }] as Offer[],
        at,
      );
    const newer = (at: number) =>
      linkResellerProducts(env.DB, "2game", [hint("2game", "Ashen Causeway", "ztorm-900002")], at);
    await see("Pine Moss", t0);
    await sweep(t0);
    await see("Pine Moss Two", t0 + 2 * HOUR);
    await sweep(t0 + 2 * HOUR);
    await newer(t0);
    for (const [day, rowsWritten] of [
      [2, 1],
      [4, 0],
      [5, 0],
    ]) {
      await newer(t0 + day * DAY);
      const { meter, db } = metered();
      await sweep(t0 + day * DAY, db);
      expect(meter).toEqual({ batches: 1, rowsWritten });
    }
    await observe("2game", "Ashen Causeway", 1);
    expect(await state("2game", id)).toEqual({ link: null, review: null });
  });
});
