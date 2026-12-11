import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { snapshotMappingStatus } from "../../src/catalog/mapstatus";
import { importIgdbGames, resolveExternalGameId } from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { linkStoreProducts, storeProductsFromOffers } from "../../src/catalog/storelinks";
import type { Offer } from "../../src/prices/types";
import { resolveCatalogMatches, titleHint } from "../../src/stores/catalog-map";
import { admin, migrate } from "../helpers";

const PC = "PC (Microsoft Windows)";
const t0 = Date.parse("2026-12-03T12:00:00Z");
const game = async (igdbId: string) => (await resolveExternalGameId(env.DB, "igdb", igdbId))!;

beforeAll(async () => {
  await migrate();
  const igdb = (external_id: string, name: string, platforms: string[]) => ({
    external_id,
    name,
    external_ids: [],
    metadata: { first_release_date: null, genres: [], platforms },
  });
  await importIgdbGames(env.DB, [
    igdb("1001", "Chaser", [PC]),
    igdb("1002", "Chaser", ["PlayStation 4"]),
    igdb("1003", "Twin", [PC]),
    igdb("1004", "Twin", [PC, "Mac"]),
    igdb("1005", "Far Cry 6", [PC]),
    igdb("1006", "Dragon Age: Origins", [PC]),
    igdb("1007", "Age of Empires III: Definitive Edition", [PC]),
    igdb("1008", "Age of Empires III", [PC]),
    igdb("1009", "Mac Thing", ["Mac"]),
    igdb("1010", "Mac Thing", [PC]),
    igdb("1011", "Silent Hill 2", [PC]),
    igdb("1012", "Silent Hill 2", []),
  ]);
});

const reviewRows = (provider: string) =>
  env.DB.prepare(
    "SELECT external_id, title, candidates, observed_at FROM catalog_map_review WHERE provider = ? ORDER BY external_id",
  )
    .bind(provider)
    .all<{ external_id: string; title: string; candidates: string; observed_at: number }>()
    .then((rows) => rows.results);

const link = (provider: string, externalId: string) =>
  env.DB.prepare("SELECT game_id FROM game_external_ids WHERE provider = ? AND external_id = ?")
    .bind(provider, externalId)
    .first<string>("game_id");

describe("title tiers after a product's own title", () => {
  it("cleans, strips editions and separates same-name games by platform, in that order", async () => {
    const { mapped, ambiguous } = await resolveCatalogMatches(env.DB, [
      { productId: "chaser", title: "Chaser" },
      { productId: "twin", title: "Twin" },
      { productId: "fc6-deluxe", title: "Far Cry 6 Deluxe Edition", edition: "Deluxe Edition" },
      { productId: "dao", title: "Dragon Age™: Origins", exactTitle: true },
      {
        productId: "aoe3-de",
        title: "Age of Empires III: Definitive Edition (Microsoft Store)",
        edition: "Definitive Edition",
      },
      { productId: "fc6-pass", title: "Far Cry 6 - Season Pass" },
      { productId: "nothing", title: "Not In The Catalog Deluxe Edition" },
    ]);
    expect(Object.fromEntries([...mapped].map(([id, match]) => [id, match]))).toEqual({
      chaser: { gameId: await game("1001"), method: "platform" },
      "fc6-deluxe": { gameId: await game("1005"), method: "edition_base" },
      dao: { gameId: await game("1006"), method: "cleaned" },
      "aoe3-de": { gameId: await game("1007"), method: "cleaned" },
    });
    expect(Object.fromEntries(ambiguous)).toEqual({
      twin: { title: "Twin", candidates: [await game("1003"), await game("1004")].sort() },
    });
  });

  it("finds a remaster by its own name across subtitle punctuation, never its original", async () => {
    const { mapped } = await resolveCatalogMatches(env.DB, [
      {
        productId: "aoe3-de",
        title: "Age of Empires III - Definitive Edition",
        edition: "Definitive Edition",
        exactTitle: true,
      },
    ]);
    expect(mapped.get("aoe3-de")).toEqual({ gameId: await game("1007"), method: "cleaned" });
  });

  it("separates by platform only when every candidate's platforms are known", async () => {
    const { mapped, ambiguous } = await resolveCatalogMatches(env.DB, [
      { productId: "sh2", title: "SILENT HILL 2" },
    ]);
    expect(mapped.has("sh2")).toBe(false);
    expect(ambiguous.get("sh2")?.candidates).toEqual(
      [await game("1011"), await game("1012")].sort(),
    );
  });

  it("keeps id evidence decisive over every title tier", async () => {
    const { mapped, ambiguous } = await resolveCatalogMatches(env.DB, [
      { productId: "p", igdbId: "1003", title: "Chaser" },
    ]);
    expect(mapped.get("p")).toEqual({ gameId: await game("1003"), method: "id" });
    expect(ambiguous.size).toBe(0);
  });

  it("separates by the store's own platform", async () => {
    const pc = await resolveCatalogMatches(env.DB, [{ productId: "m", title: "Mac Thing" }], "pc");
    const mac = await resolveCatalogMatches(
      env.DB,
      [{ productId: "m", title: "Mac Thing" }],
      "mac",
    );
    expect(pc.mapped.get("m")?.gameId).toBe(await game("1010"));
    expect(mac.mapped.get("m")?.gameId).toBe(await game("1009"));
  });

  it("gives title-only stores' games and editions a title, and nothing else any evidence", () => {
    expect(
      titleHint("e", { kind: "edition", title: "Far Cry 6 Gold Edition", edition: "Gold Edition" }),
    ).toEqual({
      productId: "e",
      title: "Far Cry 6 Gold Edition",
      edition: "Gold Edition",
      exactTitle: true,
    });
    expect(titleHint("d", { kind: "dlc", title: "Far Cry 6 - Season Pass" })).toEqual({
      productId: "d",
    });
    expect(titleHint("u", undefined)).toBeNull();
  });
});

describe("listing links with the review list", () => {
  it("lists ambiguous reseller products for review and clears them once they map", async () => {
    await linkResellerProducts(
      env.DB,
      "fortuna",
      [
        { productId: "twin", title: "Twin" },
        { productId: "chaser", title: "Chaser" },
      ],
      t0,
    );
    expect(await link("fortuna", "twin")).toBeNull();
    expect(await link("fortuna", "chaser")).toBe(await game("1001"));
    expect(await reviewRows("fortuna")).toEqual([
      {
        external_id: "twin",
        title: "Twin",
        candidates: JSON.stringify([await game("1003"), await game("1004")].sort()),
        observed_at: t0,
      },
    ]);

    await linkResellerProducts(
      env.DB,
      "fortuna",
      [{ productId: "twin", title: "Twin Deluxe Edition" }],
      t0 - 1000,
    );
    expect((await reviewRows("fortuna"))[0].title).toBe("Twin");

    await linkResellerProducts(
      env.DB,
      "fortuna",
      [{ productId: "twin", title: "Far Cry 6" }],
      t0 + 1000,
    );
    expect(await link("fortuna", "twin")).toBe(await game("1005"));
    expect(await reviewRows("fortuna")).toEqual([]);
  });

  it("links store editions to their base game and lists ambiguous store titles", async () => {
    const offer = (productId: string, meta: Offer["meta"]) =>
      ({ productId, status: "unavailable", meta }) as Offer;
    const products = storeProductsFromOffers([
      offer("fc6-gold", {
        kind: "edition",
        title: "Far Cry 6 Gold Edition",
        edition: "Gold Edition",
      }),
      offer("twin", { kind: "game", title: "Twin" }),
      offer("fc6-pass", { kind: "dlc", title: "Far Cry 6 - Season Pass" }),
    ]);
    expect(products.map((product) => product.productId)).toEqual(["fc6-gold", "twin", "fc6-pass"]);
    const outcome = await linkStoreProducts(env.DB, "fanatical", products, t0);
    expect(outcome).toMatchObject({ linked: 1, unmatched: 2 });
    expect(await link("fanatical", "fc6-gold")).toBe(await game("1005"));
    expect((await reviewRows("fanatical")).map((row) => row.external_id)).toEqual(["twin"]);
  });
});

describe("mapping admin routes", () => {
  it("reports per-store coverage of priced products and the review list with candidate names", async () => {
    const statusPath = "/v1/catalog/mappings/status";
    expect(await (await admin(statusPath)).json()).toEqual({ computed_at: null, stores: [] });
    const priced = (store: string, productId: string, region: string) =>
      env.DB.prepare(
        `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
         state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
       VALUES (?1, ?2, ?3, 'priced', 'USD', 1000, 500, 50, 'k', ?4, 'store_api', 'direct', 1, 'raw', ?4)`,
      ).bind(store, productId, region, t0);
    const unavailable = (store: string, productId: string, region: string) =>
      env.DB.prepare(
        `INSERT INTO price_current (store, product_id, region, status, state_key, changed_at,
         source_route, fetch_step, api_sellable, source_ref, first_seen_at)
       VALUES (?1, ?2, ?3, 'unavailable', 'k', ?4, 'store_api', 'direct', 1, 'raw', ?4)`,
      ).bind(store, productId, region, t0);
    await env.DB.batch([
      unavailable("fortuna", "chaser", "au"),
      priced("fortuna", "chaser", "gb"),
      unavailable("fortuna", "chaser", "jp"),
      priced("fortuna", "chaser", "us"),
      priced("fortuna", "twin", "us"),
      priced("fortuna", "unknown", "us"),
      unavailable("epic", "chaser", "us"),
    ]);

    expect(await snapshotMappingStatus(env, t0, 1)).toMatchObject({ r2_heads: 1, r2_puts: 1 });
    const status = await (
      await admin(statusPath)
    ).json<{ computed_at: string; stores: unknown[] }>();
    expect(status).toEqual({
      computed_at: new Date(t0).toISOString(),
      stores: [
        { store: "fortuna", priced: 3, mapped: 2, mappedPercent: 66.7, reviewPending: 0 },
        { store: "fanatical", priced: 0, mapped: 0, mappedPercent: null, reviewPending: 1 },
      ],
    });
    await env.DB.prepare("DELETE FROM price_current WHERE product_id = 'unknown'").run();
    expect(await (await admin(statusPath)).json()).toEqual(status);

    let queries = 0;
    const failingDb = new Proxy(env.DB, {
      get(db, key) {
        if (key === "prepare")
          return (query: string) =>
            db.prepare(
              ++queries === 2
                ? "SELECT * FROM missing_coverage_page WHERE ?1 OR ?2 OR ?3 OR ?4"
                : query,
            );
        return Reflect.get(db, key, db);
      },
    });
    await expect(
      snapshotMappingStatus({ DB: failingDb, DATA: env.DATA }, t0 + 1, 1),
    ).rejects.toThrow("missing_coverage_page");
    expect(queries).toBe(2);
    expect(await (await admin(statusPath)).json()).toEqual(status);

    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const delayedData = new Proxy(env.DATA, {
      get(data, key) {
        if (key === "put")
          return async (...args: Parameters<R2Bucket["put"]>) => {
            waiting.resolve();
            await resume.promise;
            return data.put(...args);
          };
        if (key === "head") return data.head.bind(data);
        return Reflect.get(data, key, data);
      },
    });
    const older = snapshotMappingStatus({ DB: env.DB, DATA: delayedData }, t0 + 1);
    await Promise.race([older, waiting.promise]);
    try {
      await snapshotMappingStatus(env, t0 + 2);
    } finally {
      resume.resolve();
    }
    expect(await older).toMatchObject({ r2_heads: 2, r2_puts: 1 });
    expect(await snapshotMappingStatus(env, t0 + 1)).toEqual({
      d1_rows_read: 0,
      r2_heads: 1,
      r2_puts: 0,
    });
    expect(await snapshotMappingStatus(env, t0 + 2)).toEqual({
      d1_rows_read: 0,
      r2_heads: 1,
      r2_puts: 0,
    });
    expect(await (await admin(statusPath)).json()).toEqual({
      computed_at: new Date(t0 + 2).toISOString(),
      stores: [
        { store: "fortuna", priced: 2, mapped: 2, mappedPercent: 100, reviewPending: 0 },
        { store: "fanatical", priced: 0, mapped: 0, mappedPercent: null, reviewPending: 1 },
      ],
    });

    const review = await (
      await admin("/v1/catalog/mappings/review/fanatical")
    ).json<{ data: unknown[]; next: string | null }>();
    expect(review).toEqual({
      data: [
        {
          productId: "twin",
          title: "Twin",
          observedAt: new Date(t0).toISOString(),
          candidates: [await game("1003"), await game("1004")]
            .sort()
            .map((gameId) => ({ gameId, name: "Twin" })),
        },
      ],
      next: null,
    });
    expect((await admin("/v1/catalog/mappings/review/Not-A-Store")).status).toBe(400);
  });
});
