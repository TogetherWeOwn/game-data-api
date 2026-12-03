import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { importStoreGames, resolveExternalGameId } from "../../src/catalog/repository";
import { resolveCatalogGames } from "../../src/stores/catalog-map";
import { twoGameTitleSlug } from "../../src/stores/twogame/parse";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await importStoreGames(env.DB, "steam", [
    { external_id: "4231820", name: "Castlevania: Belmont’s Curse" },
    { external_id: "3751260", name: "The Blood of Dawnwalker" },
  ]);
  await importStoreGames(env.DB, "gog", [{ external_id: "1207666", name: "Absolum" }]);
});

describe("reseller products to catalog games", () => {
  it("maps by Steam app id first, then by exact title slug, and leaves the rest unmapped", async () => {
    const castlevania = await resolveExternalGameId(env.DB, "steam", "4231820");
    const absolum = await resolveExternalGameId(env.DB, "gog", "1207666");
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "castlevania-belmonts-curse-pc", steamAppId: "4231820", title: "Something Else Entirely" },
      { productId: "ztorm-87225", title: twoGameTitleSlug("absolum-steam-key") },
      { productId: "dead-by-daylight-gold-edition", title: "Dead by Daylight - Gold Edition" },
      { productId: "unknown-steam", steamAppId: "999999999" },
    ]);
    expect(castlevania).not.toBeNull();
    expect(Object.fromEntries(mapped)).toEqual({ "castlevania-belmonts-curse-pc": castlevania, "ztorm-87225": absolum });
  });

  it("answers for the game a match was merged into", async () => {
    const from = (await resolveExternalGameId(env.DB, "steam", "3751260"))!;
    const into = (await resolveExternalGameId(env.DB, "gog", "1207666"))!;
    await env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?").bind(into, from).run();
    const mapped = await resolveCatalogGames(env.DB, [{ productId: "the-blood-of-dawnwalker-pc", steamAppId: "3751260" }]);
    expect(mapped.get("the-blood-of-dawnwalker-pc")).toBe(into);
  });
});
