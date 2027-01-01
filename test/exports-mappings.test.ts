import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { externalKey } from "../src/catalog/model";
import { getGame, getGamesByExternalIds } from "../src/catalog/repository";
import { mappingRows } from "../src/exports/data";
import { migrate } from "./helpers";

beforeAll(migrate);

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM game_external_ids"),
    env.DB.prepare("DELETE FROM games"),
  ]);
});

const collect = async (db = env.DB) => {
  const rows = [];
  for await (const row of mappingRows(db)) rows.push(row);
  return rows;
};

const mapping = (store: string, store_product_id: string, game_id: string) => ({
  game_id,
  store,
  store_product_id,
});

it("exports direct and merged mappings under the surviving game ID", async () => {
  await env.DB.batch([
    env.DB.prepare(`
      WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM seq WHERE n < 33)
      INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into)
      SELECT printf('g%02d', n), printf('g%02d', n), 'Game', 'game', 'igdb',
        CASE WHEN n > 0 THEN printf('g%02d', n - 1) END FROM seq
    `),
    env.DB.prepare(`
      INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into)
      VALUES ('cycle-a', 'cycle-a', 'Cycle A', 'cycle a', 'igdb', 'cycle-b'),
        ('cycle-b', 'cycle-b', 'Cycle B', 'cycle b', 'igdb', 'cycle-a')
    `),
    env.DB.prepare(`
      INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('gog', '10', 'g00'), ('steam', '10', 'g01'), ('steam', '20', 'g02'),
        ('steam', '30', 'g32'), ('steam', '40', 'g33'), ('steam', '50', 'cycle-a'),
        ('igdb', '60', 'g00'), ('unknownstore', '70', 'g00')
    `),
  ]);

  expect(await collect()).toEqual([
    mapping("gog", "10", "g00"),
    mapping("steam", "10", "g00"),
    mapping("steam", "20", "g00"),
    mapping("steam", "30", "g00"),
  ]);
  const inputs = ["10", "20", "30", "40", "50"].map((external_id) => ({
    provider: "steam" as const,
    external_id,
  }));
  const batch = await getGamesByExternalIds(env.DB, inputs);
  for (const input of inputs) {
    const single = await getGame(env.DB, input);
    expect(batch.get(externalKey(input)) ?? null).toEqual(single);
    if (["40", "50"].includes(input.external_id)) {
      expect(single).toBeNull();
    } else {
      expect(single?.id).toBe("g00");
      expect(single?.mappings).toContainEqual(input);
    }
  }
});

it("paginates mapping keys across an unresolved row within the D1 read budget", async () => {
  const size = 2_005;
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into)
      VALUES ('game', 'game', 'Game', 'game', 'igdb', NULL),
        ('alias', 'alias', 'Alias', 'alias', 'steam', 'game'),
        ('older', 'older', 'Older', 'older', 'steam', 'alias'),
        ('cycle-a', 'cycle-a', 'Cycle A', 'cycle a', 'igdb', 'cycle-b'),
        ('cycle-b', 'cycle-b', 'Cycle B', 'cycle b', 'igdb', 'cycle-a')
    `),
    env.DB.prepare(`
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
      INSERT INTO game_external_ids (provider, external_id, game_id)
      SELECT 'steam', printf('%05d', n),
        CASE n WHEN 1000 THEN 'cycle-a' WHEN 1001 THEN 'older' WHEN 2000 THEN 'alias' ELSE 'game' END
      FROM seq
      UNION ALL SELECT 'igdb', printf('%05d', n), 'game' FROM seq
    `).bind(size),
  ]);

  const reads: { store: string; cursor: string; rows: number }[] = [];
  const db = {
    prepare(sql: string) {
      const statement = env.DB.prepare(sql);
      return {
        bind(store: string, cursor: string, limit: number) {
          return {
            async all() {
              const result = await statement.bind(store, cursor, limit).all();
              reads.push({ store, cursor, rows: result.meta.rows_read });
              return result;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  const rows = await collect(db);
  const steamReads = reads.filter(({ store }) => store === "steam");
  const rowsRead = reads.reduce((total, page) => total + page.rows, 0);
  console.info("Mapping export D1", { exported: rows.length, rowsRead, steamReads });

  expect(steamReads.map(({ cursor }) => cursor)).toEqual(["", "01000", "02000"]);
  // One mapping and one game read per input, plus the bounded alias walks and page seeks.
  expect(rowsRead).toBeLessThanOrEqual(2 * size + 50);
  const expected = Array.from({ length: size }, (_, i) => i + 1)
    .filter((id) => id !== 1_000)
    .map((id) => mapping("steam", String(id).padStart(5, "0"), "game"));
  expect(rows).toEqual(expected);
});

it("guards legacy mapping writes atomically without invalidating on metadata or retries", async () => {
  const db = env.DB;
  const start = db.prepare(
    "INSERT OR REPLACE INTO mapping_export_guard(singleton, token) VALUES (1, 'scan')",
  );
  const dirty = () => db.prepare("SELECT dirty FROM mapping_export_guard").first("dirty");
  const insert = db.prepare(
    "INSERT OR IGNORE INTO game_external_ids(provider, external_id, game_id) VALUES ('ea','x/0001','a')",
  );
  await db.batch([
    db.prepare(`INSERT INTO games(id, slug, display_name, search_name, display_source)
      VALUES ('a','a','A','a','igdb'), ('b','b','B','b','igdb')`),
    start,
  ]);
  try {
    await expect(
      db.batch([
        insert,
        db.prepare("INSERT INTO mapping_export_guard(singleton, token) VALUES (1, 'duplicate')"),
      ]),
    ).rejects.toThrow();
    expect(await dirty()).toBe(0);
    for (const change of [
      insert,
      db.prepare("UPDATE game_external_ids SET game_id = 'b'"),
      db.prepare("UPDATE game_external_ids SET external_id = 'x/1001'"),
      db.prepare("UPDATE game_external_ids SET provider = 'igdb'"),
      db.prepare("UPDATE game_external_ids SET provider = 'steam'"),
      db.prepare("DELETE FROM game_external_ids"),
    ]) {
      await change.run();
      expect.soft(await dirty()).toBe(1);
      await db.batch([
        start,
        change,
        db.prepare("UPDATE game_external_ids SET psn_derived = 1 - psn_derived"),
      ]);
      expect(await dirty()).toBe(0);
    }
  } finally {
    await db.prepare("DELETE FROM mapping_export_guard").run();
  }
});
