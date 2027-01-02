import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { IgdbClient } from "../src/catalog/igdb";
import type { IgdbGame } from "../src/catalog/model";
import { runCatalogRefresh } from "../src/catalog/refresh";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { linkResellerProducts } from "../src/catalog/resellerlinks";
import { linkStoreProducts } from "../src/catalog/storelinks";
import { resolveCatalogMatches } from "../src/stores/catalog-map";

const game = (
  external_id: string,
  name: string,
  platform = "Dreamcast",
  steam?: string,
): IgdbGame => ({
  external_id,
  name,
  metadata: { first_release_date: null, genres: [], platforms: [platform] },
  external_ids: steam ? [{ provider: "steam", external_id: steam }] : [],
});

it.each([true, false])(
  "waits for the resumed backfill before using Steam to break a respelled tie (page two claim: %s)",
  async (claim) => {
    const db = claim ? env.UNMIGRATED_DB : env.DB;
    const first = [
      game("1", "Lake: Sun Deluxe", "Dreamcast", "930009"),
      game("2", "Lake Sun: Deluxe"),
      game("3", "River: Moon Deluxe", "PC (Microsoft Windows)"),
      game("4", "River Moon: Deluxe", "Mac"),
    ];
    await applyD1Migrations(
      db,
      env.TEST_MIGRATIONS.filter(({ name }) => name < "0072"),
    );
    await importIgdbGames(db, first);
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    await db
      .prepare(
        "UPDATE catalog_refresh SET next_at = CASE source WHEN 'igdb' THEN 0 ELSE 9999999999999 END",
      )
      .run();
    const owner = await resolveExternalGameId(db, "igdb", "1");
    const windows = await resolveExternalGameId(db, "igdb", "3");
    const mac = await resolveExternalGameId(db, "igdb", "4");
    const lake = { productId: "lake", title: "Lake Sun Deluxe" };
    const river = { productId: "river", title: "River Moon Deluxe" };
    const products = [
      lake,
      river,
      { productId: "exact", title: "River: Moon Deluxe" },
      { productId: "direct", steamAppId: "930009" },
    ];
    const backfill = () => db.prepare("SELECT cursor FROM pc_store_backfill").first("cursor");
    const checkPending = async (at: number) => {
      const { mapped } = await resolveCatalogMatches(db, products);
      expect.soft(mapped.get("lake")).toBeUndefined();
      expect(mapped.get("river")).toEqual({ gameId: windows, method: "platform" });
      expect(mapped.get("exact")).toEqual({ gameId: windows, method: "title" });
      expect(mapped.get("direct")).toEqual({ gameId: owner, method: "id" });
      await linkResellerProducts(db, "gmg", products, at);
      expect.soft(await resolveExternalGameId(db, "gmg", "lake")).toBeNull();
      expect(await resolveExternalGameId(db, "gmg", "river")).toBe(windows);
      expect(await resolveExternalGameId(db, "gmg", "exact")).toBe(windows);
      expect(await resolveExternalGameId(db, "gmg", "direct")).toBe(owner);
      await linkStoreProducts(db, "macgamestore", [river], at);
      expect(await resolveExternalGameId(db, "macgamestore", "river")).toBe(mac);
    };

    expect(await backfill()).toBe(0);
    await checkPending(1);
    using page = vi.spyOn(IgdbClient.prototype, "page");
    page.mockResolvedValueOnce({ games: first, nextCursor: 4 });
    // Interrupt after the first page commits, before the next job is queued.
    const send = vi.fn().mockRejectedValueOnce(new Error("queue unavailable"));
    const refresh = () =>
      runCatalogRefresh({
        DB: db,
        IGDB_CLIENT_ID: "fixture",
        IGDB_CLIENT_SECRET: "fixture",
        REFRESH_QUEUE: { send } as unknown as Queue,
      });
    await expect(refresh()).rejects.toThrow("queue unavailable");
    expect(await backfill()).toBe(4);
    await checkPending(2);

    const other = game("5", "Other Game", "Dreamcast", claim ? "930009" : undefined);
    page.mockResolvedValueOnce({ games: [other], nextCursor: null });
    await refresh();
    expect(page.mock.calls).toEqual([[0], [4]]);
    expect(await backfill()).toBeNull();
    expect(await resolveExternalGameId(db, "steam", "930009")).toBe(owner);
    const conflict = await db
      .prepare(
        "SELECT game_id FROM pc_store_conflicts WHERE provider='steam' AND external_id='930009'",
      )
      .first("game_id");
    expect(conflict).toBe(claim ? await resolveExternalGameId(db, "igdb", "5") : null);
    await linkResellerProducts(db, "gmg", [lake], 3);
    expect(await resolveExternalGameId(db, "gmg", "lake")).toBe(claim ? null : owner);
    const review = await db
      .prepare(
        "SELECT decided_by FROM catalog_map_review WHERE provider='gmg' AND external_id='lake'",
      )
      .first();
    expect(review).toEqual(claim ? { decided_by: "disputed_pc_id" } : null);
  },
);
