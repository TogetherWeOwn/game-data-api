/** Replaces one successfully fetched type. Value, rank and membership are the stored inputs. */
export function storePopularity(
  db: D1Database, type: number, now: number, entries: readonly { igdb_id: number; value: number }[],
): Promise<D1Result[]> {
  const rows = JSON.stringify(entries.map((entry, index) => ({ ...entry, rank: index + 1 })));
  // An older delivery cannot replace a newer snapshot, even after a successful empty fetch.
  const superseded = `EXISTS (
    SELECT 1 FROM global_igdb_popularity_freshness WHERE popularity_type = ?1 AND fetched_at >= ?2
  )`;
  return db.batch([
    db.prepare(`
      DELETE FROM global_igdb_popularity WHERE popularity_type = ?1 AND NOT ${superseded}
        AND igdb_id NOT IN (SELECT value->>'igdb_id' FROM json_each(?3))
    `).bind(type, now, rows),
    db.prepare(`
      INSERT INTO global_igdb_popularity (igdb_id, popularity_type, value, rank, updated_at)
      SELECT value->>'igdb_id', ?1, value->>'value', value->>'rank', ?2
      FROM json_each(?3) WHERE NOT ${superseded}
      ON CONFLICT (igdb_id, popularity_type) DO UPDATE SET value = excluded.value, rank = excluded.rank,
        updated_at = excluded.updated_at
      WHERE value <> excluded.value OR rank <> excluded.rank
    `).bind(type, now, rows),
    db.prepare(`
      INSERT INTO global_igdb_popularity_freshness (popularity_type, fetched_at) VALUES (?1, ?2)
      ON CONFLICT (popularity_type) DO UPDATE SET fetched_at = excluded.fetched_at
      WHERE fetched_at < excluded.fetched_at
    `).bind(type, now),
  ]);
}
