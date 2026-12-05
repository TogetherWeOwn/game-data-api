import { titleKey } from "./content";
import type { Content } from "./content";
import type { FeedItem, Rights } from "./steam";

export const SLOT_MS = 5 * 60_000;
export const DAY_MS = 86_400_000;

export interface Source {
  appid: number;
  slot: number;
  lease: string;
  next_at: number;
  api_due_at: number;
  failures: number;
  first_success: number | null;
  etag: string | null;
  last_modified: string | null;
  full_at: number;
  rights: Rights;
}

interface StoredItem {
  event_id: string;
  title_key: string;
  published_at: number;
  rights: Rights;
  api_patch: number;
  body_hash: string | null;
  model_kind: Content["modelKind"];
}

export interface Alias { gid: string; event: string }

export async function claim(db: D1Database, app: number, slot: number, now: number): Promise<Source | null> {
  return db.prepare(`
    INSERT INTO steam_news_sources (appid, slot, lease, lease_until) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT(appid) DO UPDATE SET slot = excluded.slot, lease = excluded.lease, lease_until = excluded.lease_until
    WHERE steam_news_sources.next_at <= ?5 AND steam_news_sources.lease_until <= ?5
      AND (excluded.slot > steam_news_sources.slot OR
           (excluded.slot = steam_news_sources.slot AND steam_news_sources.lease IS NOT NULL))
    RETURNING *
  `).bind(app, slot, crypto.randomUUID(), now + 2 * 60_000, now).first<Source>();
}

export async function readMatches(
  db: D1Database, app: number, rss: readonly FeedItem[], api: readonly FeedItem[], canonicalApi: readonly FeedItem[],
): Promise<{ items: StoredItem[]; aliases: Alias[] }> {
  if (!rss.length && !api.length) return { items: [], aliases: [] };
  const dates = JSON.stringify([...new Set([...rss, ...api].map(item => item.publishedAt))]);
  const [stored, aliases] = await db.batch<StoredItem | Alias>([
    db.prepare(`SELECT event_id, title_key, published_at, rights, api_patch, body_hash, model_kind FROM steam_news_items
      WHERE appid = ?1 AND (published_at IN (SELECT value FROM json_each(?2))
        OR event_id IN (SELECT value FROM json_each(?3)))`)
      .bind(app, dates, JSON.stringify([...rss, ...canonicalApi].map(item => item.id))),
    db.prepare(`SELECT api_gid AS gid, event_id AS event FROM steam_news_aliases
      WHERE appid = ?1 AND api_gid IN (SELECT value FROM json_each(?2))`)
      .bind(app, JSON.stringify(api.map(item => item.id))),
  ]);
  return { items: stored.results as StoredItem[], aliases: aliases.results as Alias[] };
}

export interface ItemWrite { item: FeedItem; content: Content; apiPatch: boolean; backfill?: boolean }
export interface Restriction { event: string; rights: Rights }
export interface Poll {
  source: Source;
  gameId: string;
  startedAt: number;
  now: number;
  successful: boolean;
  status: string;
  rssStatus: number | null;
  apiStatus: number | null;
  rejected: number;
  unconfirmed: number;
  retryAt: number;
  apiDueAt: number;
  full: boolean;
  verifyAgain: boolean;
  etag: string | null;
  modified: string | null;
  rights: Rights;
  items: ItemWrite[];
  aliases: Alias[];
  restrictions: Restriction[];
}

const LIVE_LEASE = `EXISTS (SELECT 1 FROM steam_news_sources WHERE appid = ?1 AND lease = ?2)`;

export async function save(db: D1Database, poll: Poll): Promise<number> {
  const p = poll;
  const { appid, lease, slot } = p.source;
  const statements: D1PreparedStatement[] = [];
  if (p.rights !== "clear") {
    statements.push(db.prepare(`UPDATE steam_news_items
      SET rights = CASE WHEN rights = 'reserved' THEN rights ELSE ?3 END,
          summary = NULL, body_hash = NULL, changed_value = NULL, model_kind = NULL, kind = facts_kind
      WHERE appid = ?1 AND ${LIVE_LEASE}
        AND (rights = 'clear' OR rights = 'unresolved' AND ?3 = 'reserved')`).bind(appid, lease, p.rights));
  }
  if (p.restrictions.length) {
    statements.push(db.prepare(`UPDATE steam_news_items AS item
      SET rights = CASE WHEN item.rights = 'reserved' THEN item.rights ELSE json_extract(r.value, '$.rights') END,
          summary = NULL, body_hash = NULL, changed_value = NULL, model_kind = NULL, kind = facts_kind
      FROM json_each(?3) AS r
      WHERE appid = ?1 AND ${LIVE_LEASE} AND event_id = json_extract(r.value, '$.event')
        AND (rights = 'clear' OR rights = 'unresolved' AND json_extract(r.value, '$.rights') = 'reserved')`)
      .bind(appid, lease, JSON.stringify(p.restrictions)));
  }

  let writesIndex = -1;
  if (p.items.length) {
    writesIndex = statements.length;
    const rows = p.items.map(({ item, content, apiPatch, backfill }) => ({
      id: item.id, title: item.title, key: titleKey(item.title), url: item.url, date: item.publishedAt,
      natural: !backfill && p.source.first_success !== null && item.publishedAt > p.source.first_success && item.publishedAt <= p.now ? 1 : 0,
      kind: content.kind, apiPatch: +apiPatch, factsKind: content.factsKind, modelKind: content.modelKind, version: content.version, build: content.build,
      change: content.change ? JSON.stringify(content.change) : null,
      summary: content.summary, digest: content.bodyHash, rights: content.rights,
    }));
    statements.push(db.prepare(`
      INSERT INTO steam_news_items (appid, event_id, game_id, published_at, first_seen_at, natural, title, title_key,
        source_url, kind, facts_kind, model_kind, api_patch, version, build, changed_value, summary, body_hash, rights)
      SELECT ?1, value ->> '$.id', ?3, value ->> '$.date', ?4, value ->> '$.natural', value ->> '$.title',
        value ->> '$.key', value ->> '$.url', value ->> '$.kind', value ->> '$.factsKind', value ->> '$.modelKind', value ->> '$.apiPatch',
        value ->> '$.version', value ->> '$.build', value ->> '$.change', value ->> '$.summary',
        value ->> '$.digest', value ->> '$.rights'
      FROM json_each(?5)
      WHERE ${LIVE_LEASE} AND EXISTS (
        SELECT 1 FROM game_external_ids e JOIN games g ON g.id = e.game_id
        WHERE e.provider = 'steam' AND e.external_id = CAST(CAST(?1 AS INTEGER) AS TEXT) AND coalesce(g.merged_into, g.id) = ?3
      )
      ON CONFLICT(appid, event_id) DO UPDATE SET game_id = excluded.game_id,
        title = excluded.title, title_key = excluded.title_key, kind = excluded.kind, facts_kind = excluded.facts_kind, model_kind = excluded.model_kind, api_patch = excluded.api_patch,
        version = excluded.version, build = excluded.build, changed_value = excluded.changed_value,
        summary = excluded.summary, body_hash = excluded.body_hash, rights = excluded.rights
      WHERE (steam_news_items.rights <> 'reserved' OR excluded.rights = 'reserved')
        AND (steam_news_items.rights IS NOT excluded.rights OR steam_news_items.game_id IS NOT excluded.game_id OR steam_news_items.title IS NOT excluded.title
          OR steam_news_items.kind IS NOT excluded.kind OR steam_news_items.facts_kind IS NOT excluded.facts_kind
          OR steam_news_items.model_kind IS NOT excluded.model_kind
          OR steam_news_items.changed_value IS NOT excluded.changed_value OR steam_news_items.api_patch IS NOT excluded.api_patch
          OR steam_news_items.body_hash IS NOT excluded.body_hash OR steam_news_items.summary IS NOT excluded.summary)
    `).bind(appid, lease, p.gameId, p.now, JSON.stringify(rows)));
  }
  statements.push(
    db.prepare(`INSERT INTO steam_news_polls (slot, appid, started_at, status, rss_status, api_status, rejected, unconfirmed, rights, accepted, item_writes)
      SELECT ?3, ?1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ${writesIndex < 0 ? "0" : "changes()"} WHERE ${LIVE_LEASE}
      ON CONFLICT(slot, appid) DO NOTHING`)
      .bind(appid, lease, slot, p.startedAt, p.status, p.rssStatus, p.apiStatus, p.rejected, p.unconfirmed, p.rights, p.items.length),
  );
  if (p.aliases.length) {
    statements.push(db.prepare(`
      INSERT INTO steam_news_aliases (appid, api_gid, event_id)
      SELECT ?1, value ->> '$.gid', value ->> '$.event' FROM json_each(?3)
      WHERE ${LIVE_LEASE} AND EXISTS (
        SELECT 1 FROM steam_news_items WHERE appid = ?1 AND event_id = value ->> '$.event'
      )
      ON CONFLICT(appid, api_gid) DO NOTHING
    `).bind(appid, lease, JSON.stringify(p.aliases)));
  }
  statements.push(
    db.prepare(`UPDATE steam_news_sources SET lease = NULL, lease_until = 0, next_at = ?3, api_due_at = ?4,
        failures = CASE WHEN ?5 THEN 0 ELSE failures + 1 END,
        first_success = CASE WHEN ?5 THEN coalesce(first_success, ?6) ELSE first_success END,
        last_success = CASE WHEN ?5 THEN ?6 ELSE last_success END,
        etag = CASE WHEN ?7 THEN ?8 ELSE etag END, last_modified = CASE WHEN ?7 THEN ?9 ELSE last_modified END,
        full_at = CASE WHEN ?11 THEN 0 WHEN ?7 THEN ?6 ELSE full_at END, rights = ?10
      WHERE appid = ?1 AND lease = ?2`)
      .bind(appid, lease, p.retryAt, p.apiDueAt, +p.successful, p.now, +p.full, p.etag, p.modified, p.rights, +p.verifyAgain),
  );
  const results = await db.batch(statements);
  return writesIndex === -1 ? 0 : results[writesIndex].meta.changes ?? 0;
}
