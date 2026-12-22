export function storePopularity(
  db: D1Database,
  type: number,
  now: number,
  entries: readonly { igdb_id: number; value: number }[],
): Promise<D1Result[]> {
  const ids = JSON.stringify(entries.map(({ igdb_id }) => igdb_id));
  const rows = JSON.stringify(entries.map(({ igdb_id, value }) => [igdb_id, value]));
  const superseded = `EXISTS (
    SELECT 1 FROM global_igdb_popularity_freshness WHERE popularity_type = ?1 AND fetched_at >= ?2
  )`;
  return db.batch([
    db
      .prepare(`
      DELETE FROM global_igdb_popularity WHERE popularity_type = ?1 AND NOT ${superseded}
        AND igdb_id NOT IN (SELECT value FROM json_each(?3))
    `)
      .bind(type, now, ids),
    db
      .prepare(`
      INSERT INTO global_igdb_popularity (igdb_id, popularity_type, value, rank, updated_at)
      SELECT value->>0, ?1, value->>1, key + 1, ?2
      FROM json_each(?3) WHERE NOT ${superseded}
      ON CONFLICT (igdb_id, popularity_type) DO UPDATE SET value = excluded.value, rank = excluded.rank,
        updated_at = excluded.updated_at
      WHERE value <> excluded.value OR rank <> excluded.rank
    `)
      .bind(type, now, rows),
    db
      .prepare(`
      INSERT INTO global_igdb_popularity_freshness (popularity_type, fetched_at) VALUES (?1, ?2)
      ON CONFLICT (popularity_type) DO UPDATE SET fetched_at = excluded.fetched_at
      WHERE fetched_at < excluded.fetched_at
    `)
      .bind(type, now),
  ]);
}
