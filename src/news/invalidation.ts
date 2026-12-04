import { STOREFRONT, type Rights } from "./steam";

export const clearDerivedNews = "summary = NULL, body_hash = NULL, changed_value = NULL, model_kind = NULL, kind = facts_kind";

type Invalidation =
  | { caseId: string }
  | { appid: number; lease: string; rights: Rights; items: readonly { event: string; rights: Rights }[] };

// The D1 content row is the publication boundary. A publisher removal deletes
// it, including its outbox entry. A rights change removes its derived content
// in place so every subsequent read or delivery retry sees the reduced row.
export function invalidateNews(db: D1Database, action: Invalidation): D1PreparedStatement[] {
  if ("caseId" in action) {
    return [db.prepare(`
      INSERT INTO steam_news_tombstones (appid, event_id, source_url)
      SELECT appid, event_id, ?2 || '/news/app/' || appid || '/view/' || event_id
      FROM steam_news_takedowns WHERE id = ?1 AND completed_at IS NOT NULL
      ON CONFLICT(appid, event_id) DO NOTHING
    `).bind(action.caseId, STOREFRONT)];
  }

  const { appid, lease, rights, items } = action;
  const active = `EXISTS (SELECT 1 FROM steam_news_sources WHERE appid = ?1 AND lease = ?2)`;
  const statements: D1PreparedStatement[] = [];
  if (rights !== "clear") {
    statements.push(db.prepare(`UPDATE steam_news_items SET rights = ?3, ${clearDerivedNews}
      WHERE appid = ?1 AND ${active} AND (rights = 'clear' OR rights = 'unresolved' AND ?3 = 'reserved')`)
      .bind(appid, lease, rights));
  }
  if (items.length) {
    statements.push(db.prepare(`UPDATE steam_news_items AS item
      SET rights = json_extract(r.value, '$.rights'), ${clearDerivedNews}
      FROM json_each(?3) AS r
      WHERE appid = ?1 AND ${active} AND event_id = json_extract(r.value, '$.event')
        AND (rights = 'clear' OR rights = 'unresolved' AND json_extract(r.value, '$.rights') = 'reserved')`)
      .bind(appid, lease, JSON.stringify(items)));
  }
  return statements;
}
