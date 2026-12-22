import assert from "node:assert/strict";
import {
  blend,
  hourOf,
  igdbBlendInputsStatement,
  igdbInputs,
  snapshotBlend,
  snapshotWrites,
  type IgdbInput,
} from "../../src/global/blend";
import { storePopularity } from "../../src/global/popularity";
import { igdbPopularity } from "../../src/global/read";
import { DAY_MS, HOUR_MS } from "../../src/prices/engine";

type Entries = Parameters<typeof storePopularity>[3];

function storeLegacy(db: D1Database, type: number, now: number, entries: Entries) {
  const rows = JSON.stringify(entries.map((entry, index) => ({ ...entry, rank: index + 1 })));
  return db.batch([
    db
      .prepare(`
      DELETE FROM global_igdb_popularity WHERE popularity_type = ?1
        AND igdb_id NOT IN (SELECT value->>'igdb_id' FROM json_each(?2))
    `)
      .bind(type, rows),
    db
      .prepare(`
      INSERT INTO global_igdb_popularity (igdb_id, popularity_type, value, rank, updated_at)
      SELECT value->>'igdb_id', ?1, value->>'value', value->>'rank', ?2 FROM json_each(?3) WHERE true
      ON CONFLICT (igdb_id, popularity_type) DO UPDATE SET value = excluded.value, rank = excluded.rank,
        updated_at = excluded.updated_at
    `)
      .bind(type, now, rows),
  ]);
}

function cost(results: D1Result[]) {
  return {
    read: results.reduce((sum, { meta }) => sum + meta.rows_read, 0),
    written: results.reduce((sum, { meta }) => sum + meta.rows_written, 0),
  };
}

const start = Date.parse("2026-12-01T10:00:00Z");
const unchangedAt = start + DAY_MS;
const changedAt = unchangedAt + DAY_MS;
const cutoff = unchangedAt + 3 * DAY_MS;
const types = [1, 2, 3, 4];
const entries = Array.from({ length: 500 }, (_, i) => ({
  igdb_id: i + 1,
  value: i < 2 ? 500 : 500 - i,
}));
const otherInput = [{ appid: 42, rank: 1, game_id: "one" }];

async function seed(db: D1Database) {
  await db.batch([
    db.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES ('one', 'one', 'One', 'one', 'steam'), ('two', 'two', 'Two', 'two', 'igdb')`),
    db.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id) VALUES
      ('steam', '42', 'one'), ('igdb', '1', 'one'), ('igdb', '2', 'two'),
      ('igdb', '500', 'two'), ('igdb', '501', 'one')`),
    db
      .prepare("INSERT INTO global_app (appid, peak_24h, sampled_at) VALUES (42, 100, ?)")
      .bind(start),
  ]);
  for (const type of types) await storeLegacy(db, type, start, entries);
  await db
    .prepare(
      "UPDATE global_igdb_popularity SET updated_at = ? WHERE popularity_type = 4 AND igdb_id = 1",
    )
    .bind(start - 3 * DAY_MS - 1)
    .run();
}

export async function replayPopularity(
  before: D1Database,
  after: D1Database,
  migrate: () => Promise<void>,
) {
  await Promise.all([seed(before), seed(after)]);
  await migrate();
  const writes: Record<
    string,
    { before: ReturnType<typeof cost>; after: ReturnType<typeof cost> }
  > = {};
  const reads: typeof writes = {};

  async function save(label: string, type: number, now: number, sample: Entries) {
    const [old, next] = await Promise.all([
      storeLegacy(before, type, now, sample),
      storePopularity(after, type, now, sample),
    ]);
    writes[label] = { before: cost(old), after: cost(next) };
    return writes[label];
  }

  async function compare(label: string, now: number, snapshot = true) {
    const [old, next] = await Promise.all([
      before
        .prepare(`
        SELECT p.popularity_type, p.rank, ids.game_id FROM global_igdb_popularity AS p
        CROSS JOIN game_external_ids AS ids ON ids.provider = 'igdb' AND ids.external_id = CAST(p.igdb_id AS TEXT)
        WHERE p.updated_at >= ?1 AND p.rank <= ?2
      `)
        .bind(now - 3 * DAY_MS, 500)
        .all<IgdbInput>(),
      igdbBlendInputsStatement(after, now).all(),
    ]);
    reads[label] = { before: cost([old]), after: cost([next]) };
    const inputs = igdbInputs(next);
    assert.deepEqual(inputs, old.results, label);
    for (const ids of [[1], [1, 501], [2, 500]]) {
      assert.deepEqual(await igdbPopularity(after, ids), await igdbPopularity(before, ids), label);
    }
    if (snapshot) {
      const at = hourOf(now);
      for (const db of [before, after]) {
        await db.prepare("UPDATE global_app SET sampled_at = ? WHERE appid = 42").bind(now).run();
      }
      await before.batch(await snapshotWrites(before, at, blend(otherInput, old.results)));
      await snapshotBlend(after, () => now, at, {});
      for (const table of ["global_blend", "global_blend_meta"]) {
        const sql = `SELECT * FROM ${table} WHERE at = ? ORDER BY 1, 2`;
        assert.deepEqual(
          await after
            .prepare(sql)
            .bind(at)
            .all()
            .then(({ results }) => results),
          await before
            .prepare(sql)
            .bind(at)
            .all()
            .then(({ results }) => results),
          label,
        );
      }
    }
    return inputs;
  }

  await compare("legacy cutover", start);
  for (const type of types) {
    const result = await save(`unchanged type ${type}`, type, unchangedAt, entries);
    assert.equal(result.before.written, 500);
    assert.equal(result.after.written, 1);
  }
  await compare("unchanged", unchangedAt);

  const changed = [entries[1], entries[0], { ...entries[2], value: 498.5 }, ...entries.slice(3)];
  assert.equal((await save("rank and value changes", 1, changedAt, changed)).after.written, 4);
  assert.equal(
    (
      await save("missing and new entry", 2, changedAt, [
        ...entries.slice(0, -1),
        { igdb_id: 501, value: 1 },
      ])
    ).after.written,
    3,
  );
  assert.equal((await save("empty", 3, changedAt, [])).after.written, 501);
  await compare("changed, missing, empty and failed", changedAt);
  assert.equal(
    await after
      .prepare("SELECT fetched_at FROM global_igdb_popularity_freshness WHERE popularity_type = 4")
      .first("fetched_at"),
    unchangedAt,
  );

  await assert.rejects(() =>
    storePopularity(after, 2, changedAt + 1, [{ igdb_id: NaN, value: 1 }]),
  );
  assert.equal(
    await after
      .prepare("SELECT fetched_at FROM global_igdb_popularity_freshness WHERE popularity_type = 2")
      .first("fetched_at"),
    changedAt,
  );
  for (const staleAt of [unchangedAt, changedAt]) {
    assert.equal(cost(await storePopularity(after, 3, staleAt, entries)).written, 0);
  }
  assert(
    (await compare("inclusive cutoff", cutoff)).some(
      ({ popularity_type }) => popularity_type === 4,
    ),
  );
  assert(
    !(await compare("one millisecond past cutoff", cutoff + 1, false)).some(
      ({ popularity_type }) => popularity_type === 4,
    ),
  );
  await compare("expired source", cutoff + HOUR_MS);

  await after
    .prepare(`
    UPDATE global_igdb_popularity AS p SET updated_at = f.fetched_at
    FROM global_igdb_popularity_freshness AS f
    WHERE f.popularity_type = p.popularity_type AND f.fetched_at > p.updated_at
  `)
    .run();
  const rows = (db: D1Database) =>
    db
      .prepare("SELECT * FROM global_igdb_popularity ORDER BY igdb_id, popularity_type")
      .all()
      .then(({ results }) => results);
  assert.deepEqual(await rows(after), await rows(before), "rollback restores legacy inputs");

  return { writes, reads };
}
