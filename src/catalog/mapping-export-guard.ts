/** Add immediately after a mapping write in the same D1 batch. */
export function invalidateMappingExport(db: D1Database): D1PreparedStatement {
  return db.prepare(`UPDATE mapping_export_guard SET dirty = 1
    WHERE changes() > 0 AND singleton = 1 AND dirty = 0`);
}
