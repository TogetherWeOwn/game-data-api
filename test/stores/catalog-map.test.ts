import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { importStoreGames, resolveExternalGameId } from "../../src/catalog/repository";
import { IGDB_SQL, NAME_SQL, resolveCatalogGames, SLUG_SQL, STEAM_SQL } from "../../src/stores/catalog-map";
import { twoGameTitleSlug } from "../../src/stores/twogame/parse";

const steam = async (id: string) => (await resolveExternalGameId(env.DB, "steam", id))!;
const gog = async (id: string) => (await resolveExternalGameId(env.DB, "gog", id))!;
const merge = (from: string, into: string) => env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?").bind(into, from).run();

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await importStoreGames(env.DB, "steam", [
    { external_id: "4231820", name: "Castlevania: Belmont’s Curse" },
    { external_id: "3751260", name: "The Blood of Dawnwalker" },
    { external_id: "20001", name: "Old Title" },
    { external_id: "20002", name: "Chain A" },
    { external_id: "20003", name: "Chain B" },
    { external_id: "20004", name: "Chain C" },
    { external_id: "20005", name: "Loop A" },
    { external_id: "20006", name: "Loop B" },
    { external_id: "20007", name: "大神" },
    { external_id: "20010", name: "Game Dev Tycoon" },
  ]);
  await importStoreGames(env.DB, "gog", [{ external_id: "1207666", name: "Absolum" }]);
});

describe("reseller products to catalog games", () => {
  it("maps by Steam app id first, then by current title, and leaves the rest unmapped", async () => {
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "castlevania-belmonts-curse-pc", steamAppId: "4231820", title: "Absolum" },
      { productId: "ztorm-87225", title: twoGameTitleSlug("absolum-steam-key")! },
      { productId: "ztorm-1", title: "ABSOLUM" },
      { productId: "dead-by-daylight-gold-edition", title: "Dead by Daylight - Gold Edition" },
      { productId: "unknown-steam", steamAppId: "999999999" },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({
      "castlevania-belmonts-curse-pc": await steam("4231820"),
      "ztorm-87225": await gog("1207666"),
      "ztorm-1": await gog("1207666"),
    });
  });

  it("pools a product's hints: Steam evidence wins over any title, conflicting Steam ids map nothing", async () => {
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "p", steamAppId: "4231820" },
      { productId: "p", title: "Absolum" },
      { productId: "q", steamAppId: "4231820" },
      { productId: "q", steamAppId: "3751260" },
      { productId: "q", title: "Absolum" },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({ p: await steam("4231820") });
  });

  it("maps by IGDB id like a Steam id: decisive over titles, never confused with a Steam id", async () => {
    const dawnwalker = await steam("3751260");
    await env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('igdb', '4231820', ?)").bind(dawnwalker).run();
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "igdb-only", igdbId: "4231820", title: "Absolum" },
      { productId: "igdb-and-steam-agree", igdbId: "4231820", steamAppId: "3751260" },
      { productId: "igdb-and-steam-conflict", igdbId: "4231820", steamAppId: "4231820" },
      { productId: "igdb-unknown", igdbId: "999999999", title: "Absolum" },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({
      "igdb-only": dawnwalker,
      "igdb-and-steam-agree": dawnwalker,
      "igdb-unknown": await gog("1207666"),
    });
  });

  it("does not match a title another game used before it was renamed", async () => {
    const renamed = await steam("20001");
    await importStoreGames(env.DB, "steam", [{ external_id: "20001", name: "New Title" }]);
    await importStoreGames(env.DB, "gog", [{ external_id: "30001", name: "Old Title" }]);
    // "old-title" still points at the renamed game in game_slugs; the current "Old Title" is another game.
    const mapped = await resolveCatalogGames(env.DB, [{ productId: "x", title: "Old Title" }, { productId: "y", title: "old-title" }]);
    expect(mapped.get("x")).toBe(await gog("30001"));
    expect(mapped.get("x")).not.toBe(renamed);
    expect(mapped.get("y")).not.toBe(renamed);
  });

  it("follows a merge chain to its end and leaves a merge cycle unmapped", async () => {
    const [a, b, c] = [await steam("20002"), await steam("20003"), await steam("20004")];
    await merge(a, b);
    await merge(b, c);
    const [x, y] = [await steam("20005"), await steam("20006")];
    await merge(x, y);
    await merge(y, x);
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "chain", steamAppId: "20002" },
      { productId: "loop", steamAppId: "20005" },
      // A Steam id stuck in a cycle is still decisive: no fallback to the title, nor to another id.
      { productId: "loop-titled", steamAppId: "20005", title: "Absolum" },
      { productId: "loop-and-good", steamAppId: "20005" },
      { productId: "loop-and-good", steamAppId: "4231820" },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({ chain: c });
  });

  it("matches a title whose store record was merged into a differently named game", async () => {
    await importStoreGames(env.DB, "steam", [{ external_id: "20008", name: "Store Name" }, { external_id: "20009", name: "Canonical Name" }]);
    const [record, canonical] = [await steam("20008"), await steam("20009")];
    await merge(record, canonical);
    const mapped = await resolveCatalogGames(env.DB, [{ productId: "m", title: "Store Name" }, { productId: "n", title: "store-name" }]);
    expect(Object.fromEntries(mapped)).toEqual({ m: canonical, n: canonical });
  });

  it("matches the reserved-prefix slug catalog imports store for `game-` titles", async () => {
    const mapped = await resolveCatalogGames(env.DB, [{ productId: "gdt", title: "game-dev-tycoon" }]);
    expect(mapped.get("gdt")).toBe(await steam("20010"));
  });

  it("matches titles that have no slug by name", async () => {
    const mapped = await resolveCatalogGames(env.DB, [{ productId: "okami", title: "大神" }]);
    expect(mapped.get("okami")).toBe(await steam("20007"));
  });

  it("looks titles up through indexes, not by scanning the catalog", async () => {
    for (const sql of [NAME_SQL, SLUG_SQL]) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind("[]").all<{ detail: string }>();
      const games = results.map((row) => row.detail).filter((detail) => /\bgames\b/.test(detail));
      expect(games.length).toBeGreaterThan(0);
      // An equality SEARCH, never a SCAN of the catalog (even one walking an index).
      for (const detail of games) expect(detail).toMatch(/^SEARCH games USING (COVERING )?INDEX \S+ \((search_name|slug)=\?\)/);
    }
  });

  it("looks store ids up one primary-key seek per id, not by walking the provider", async () => {
    for (const sql of [STEAM_SQL, IGDB_SQL]) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind("[]").all<{ detail: string }>();
      expect(results.map((row) => row.detail)).toEqual([
        expect.stringMatching(/^SCAN keys VIRTUAL TABLE/),
        "SEARCH ids USING PRIMARY KEY (provider=? AND external_id=?)",
      ]);
    }
    // Rows read stay proportional to the ids asked for, whatever the provider's size.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
       INSERT INTO game_external_ids (provider, external_id, game_id)
       SELECT 'steam', 'bulk-' || i, (SELECT game_id FROM game_external_ids WHERE provider = 'steam' AND external_id = '20010') FROM n`,
    ).run();
    const keys = Array.from({ length: 500 }, (_, i) => `absent-${i}`);
    const { meta } = await env.DB.prepare(STEAM_SQL).bind(JSON.stringify(keys)).all();
    expect(meta.rows_read).toBeLessThanOrEqual(2 * keys.length);
  });
});
