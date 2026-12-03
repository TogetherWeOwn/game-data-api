const LEASE_MS = 180_000;

export async function acquireCatalogLease(db: D1Database, now: number): Promise<string | null> {
  const owner = crypto.randomUUID();
  return db.prepare(`
    UPDATE catalog_refresh_lock SET owner = ?, expires_at = ?
    WHERE id = 1 AND expires_at <= ? RETURNING owner
  `).bind(owner, now + LEASE_MS, now).first<string>("owner");
}

export function guardCatalogLease(db: D1Database, owner: string): D1PreparedStatement {
  // An expired or replaced owner must roll back every statement in the batch.
  return db.prepare(`
    INSERT INTO catalog_refresh_lock (id) SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM catalog_refresh_lock WHERE id = 1 AND owner = ? AND expires_at > ?
    )
  `).bind(owner, Date.now());
}

export async function releaseCatalogLease(db: D1Database, owner: string): Promise<void> {
  await db.prepare("UPDATE catalog_refresh_lock SET owner = NULL, expires_at = 0 WHERE id = 1 AND owner = ?")
    .bind(owner).run();
}
