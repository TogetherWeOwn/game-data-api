import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { importStoreGames, resolveExternalGameId } from "../../src/catalog/repository";
import {
  GAME_SQL,
  IGDB_SQL,
  NAME_SQL,
  resolveCatalogGames,
  SLUG_SQL,
  STEAM_SQL,
  terminals,
} from "../../src/stores/catalog-map";
import { countD1Usage } from "../../src/d1-usage";
import { twoGameTitleSlug } from "../../src/stores/twogame/parse";

const steam = async (id: string) => (await resolveExternalGameId(env.DB, "steam", id))!;
const gog = async (id: string) => (await resolveExternalGameId(env.DB, "gog", id))!;
const merge = (from: string, into: string) =>
  env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?").bind(into, from).run();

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
    { external_id: "20011", name: "Fern Hollow+" },
    { external_id: "20012", name: "Fern Hollow Complete" },
  ]);
  await importStoreGames(env.DB, "gog", [{ external_id: "1207666", name: "Absolum" }]);

  await env.DB.prepare(
    "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('igdb', '4231820', ?)",
  )
    .bind(await steam("3751260"))
    .run();

  const [a, b, c] = [await steam("20002"), await steam("20003"), await steam("20004")];
  await merge(a, b);
  await merge(b, c);
  const [x, y] = [await steam("20005"), await steam("20006")];
  await merge(x, y);
  await merge(y, x);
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
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "x", title: "Old Title" },
      { productId: "y", title: "old-title" },
    ]);
    expect(mapped.get("x")).toBe(await gog("30001"));
    expect(mapped.get("x")).not.toBe(renamed);
    expect(mapped.get("y")).not.toBe(renamed);
  });

  it("follows a merge chain to its end and leaves a merge cycle unmapped", async () => {
    const c = await steam("20004");
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "chain", steamAppId: "20002" },
      { productId: "loop", steamAppId: "20005" },
      { productId: "loop-titled", steamAppId: "20005", title: "Absolum" },
      { productId: "loop-and-good", steamAppId: "20005" },
      { productId: "loop-and-good", steamAppId: "4231820" },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({ chain: c });
  });

  it("matches a title whose store record was merged into a differently named game", async () => {
    await importStoreGames(env.DB, "steam", [
      { external_id: "20008", name: "Store Name" },
      { external_id: "20009", name: "Canonical Name" },
    ]);
    const [record, canonical] = [await steam("20008"), await steam("20009")];
    await merge(record, canonical);
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "m", title: "Store Name" },
      { productId: "n", title: "store-name" },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({ m: canonical, n: canonical });
  });

  it("maps one or two Fanatical rows to the surviving game of a merged parent", async () => {
    const record = await steam("20001");
    const survivor = await steam("20010");
    await merge(record, survivor);
    const upgrade = {
      title: "Game Dev Tycoon: Mega Upgrade",
      exactTitle: true,
      parent: { gameIds: [record], linkable: true },
    };
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "base", title: "Game Dev Tycoon", exactTitle: true },
      { productId: "upgrade", ...upgrade },
      { productId: "double", ...upgrade },
      { productId: "double", title: "Game Dev Tycoon", exactTitle: true },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({
      base: survivor,
      upgrade: survivor,
      double: survivor,
    });
  });

  it("compares a title found by its slug with the merged record, not with the game it became", async () => {
    const [record, complete] = [await steam("20011"), await steam("20012")];
    await merge(record, complete);
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "plus", title: "Fern-Hollow+" },
      { productId: "plain", title: "Fern-Hollow" },
    ]);
    expect(Object.fromEntries(mapped)).toEqual({ plus: complete });
  });

  it("matches the reserved-prefix slug catalog imports store for `game-` titles", async () => {
    const mapped = await resolveCatalogGames(env.DB, [
      { productId: "gdt", title: "game-dev-tycoon" },
    ]);
    expect(mapped.get("gdt")).toBe(await steam("20010"));
  });

  it("matches titles that have no slug by name", async () => {
    const mapped = await resolveCatalogGames(env.DB, [{ productId: "okami", title: "大神" }]);
    expect(mapped.get("okami")).toBe(await steam("20007"));
  });

  it("looks every key up by a seek, not by scanning the catalog or walking a provider", async () => {
    const seeks = {
      [STEAM_SQL]: "ids USING PRIMARY KEY (provider=? AND external_id=?)",
      [IGDB_SQL]: "ids USING PRIMARY KEY (provider=? AND external_id=?)",
      [NAME_SQL]: "games USING INDEX games_search_name_all (search_name=?)",
      [SLUG_SQL]: "games USING INDEX sqlite_autoindex_games_2 (slug=?)",
      [GAME_SQL]: "games USING INDEX sqlite_autoindex_games_1 (id=?)",
    };
    const byId = "SEARCH games USING INDEX sqlite_autoindex_games_1 (id=?)";
    for (const [sql, seek] of Object.entries(seeks)) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind("[]")
        .all<{ detail: string }>();
      const reads = results
        .map((row) => row.detail)
        .filter((detail) => /^(SCAN|SEARCH)/.test(detail));
      expect(reads).toEqual([
        expect.stringMatching(/^SCAN keys VIRTUAL TABLE/),
        `SEARCH ${seek}`,
        ...(seek.startsWith("ids") ? [byId] : []),
        "SCAN chain",
        byId,
        "SCAN chain",
      ]);
    }
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
       INSERT INTO game_external_ids (provider, external_id, game_id)
       SELECT 'steam', 'bulk-' || i, (SELECT game_id FROM game_external_ids WHERE provider = 'steam' AND external_id = '20010') FROM n`,
    ).run();
    const keys = Array.from({ length: 500 }, (_, i) => `absent-${i}`);
    const { meta } = await env.DB.prepare(STEAM_SQL).bind(JSON.stringify(keys)).all();
    expect(meta.rows_read).toBeLessThanOrEqual(2 * keys.length);
  });

  it("gives the end of each merge chain, and nothing for a loop or an unknown game", async () => {
    const [a, c, loop] = [await steam("20002"), await steam("20004"), await steam("20005")];
    expect(Object.fromEntries(await terminals(env.DB, [a, c, loop, "unknown"]))).toEqual({
      [a]: c,
      [c]: c,
    });
  });

  it("asks D1 three times about a page, whatever the page says", async () => {
    const absolum = await gog("1207666");
    const page = [
      { productId: "steam", steamAppId: "20002" },
      { productId: "igdb", igdbId: "4231820" },
      { productId: "slug", title: "game-dev-tycoon" },
      {
        productId: "parent",
        title: "Absolum: Gold Edition",
        exactTitle: true,
        parent: { gameIds: [absolum], linkable: true },
      },
      // More names than one statement takes, with a known one in the first and in the last.
      { productId: "first", title: "Castlevania: Belmont’s Curse" },
      ...Array.from({ length: 600 }, (_, n) => ({
        productId: `new-${n}`,
        title: `Unlisted Game ${n}: Deluxe Edition (EU)`,
      })),
      { productId: "last", title: "The Blood of Dawnwalker" },
    ];
    const mapped = {
      steam: await steam("20004"),
      igdb: await steam("3751260"),
      slug: await steam("20010"),
      parent: absolum,
      first: await steam("4231820"),
      last: await steam("3751260"),
    };
    const batches = vi.spyOn(env.DB, "batch");
    const queries = vi.spyOn(Object.getPrototypeOf(env.DB.prepare("SELECT 1")), "all");
    try {
      expect(Object.fromEntries(await resolveCatalogGames(env.DB, page))).toEqual(mapped);
      expect(batches.mock.calls.length + queries.mock.calls.length).toBe(3);
    } finally {
      batches.mockRestore();
      queries.mockRestore();
    }
  });

  it("reads the game of a title once, not again for its merges", async () => {
    const page = Array.from({ length: 100 }, (_, n) => ({
      productId: `absolum-${n}`,
      title: "Absolum",
      exactTitle: true,
    }));
    const { db, usage } = countD1Usage(env.DB);
    expect((await resolveCatalogGames(db, page)).size).toBe(100);
    // One key, its index entry, the game, and two steps of the merge walk. A second statement for
    // the merges read eight.
    expect(usage().d1_rows_read).toBeLessThanOrEqual(5);
  });
});
