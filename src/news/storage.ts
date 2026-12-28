import { releaseTitleHash, titleKey } from "./content";
import type { Content } from "./content";
import { invalidateNews } from "./invalidation";
import type { FeedItem, Rights } from "./steam";

export type Host = "rss" | "api";

export const SLOT_MS = 5 * 60_000;
export const DAY_MS = 86_400_000;
const RELEASE_HASH_BATCH = 500;

export async function backfillSteamReleaseHashes(db: D1Database): Promise<boolean> {
  const primary = db.withSession("first-primary");
  const { results } = await primary
    .prepare(`SELECT appid, event_id, title_key FROM steam_news_items
    WHERE title_hash IS NULL ORDER BY appid, event_id LIMIT ?`)
    .bind(RELEASE_HASH_BATCH)
    .all<{ appid: number; event_id: string; title_key: string }>();
  if (!results.length) return true;

  const hashes = await Promise.all(
    results.map(async (row) => ({ ...row, hash: await releaseTitleHash(row.title_key) })),
  );
  await primary
    .prepare(`UPDATE steam_news_items AS item SET title_hash = digest.value ->> '$.hash'
    FROM json_each(?) AS digest
    WHERE (item.appid, item.event_id, item.title_key) =
      (digest.value ->> '$.appid', digest.value ->> '$.event_id', digest.value ->> '$.title_key')
      AND item.title_hash IS NULL`)
    .bind(JSON.stringify(hashes))
    .run();

  return (
    (await primary
      .prepare("SELECT 1 FROM steam_news_items WHERE title_hash IS NULL LIMIT 1")
      .first()) === null
  );
}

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

export interface Alias {
  gid: string;
  event: string;
}

/** A feed's own reservation waits here until its post is stored. */
export const reservationKey = (app: number, host: Host, id: string) =>
  `reserved:${app}:${host}:${id}`;

export async function claim(
  db: D1Database,
  app: number,
  slot: number,
  now: number,
): Promise<Source | null> {
  return db
    .prepare(`
    INSERT INTO steam_news_sources (appid, slot, lease, lease_until) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT(appid) DO UPDATE SET slot = excluded.slot, lease = excluded.lease, lease_until = excluded.lease_until
    WHERE steam_news_sources.next_at <= ?5 AND steam_news_sources.lease_until <= ?5
      AND (excluded.slot > steam_news_sources.slot OR
           (excluded.slot = steam_news_sources.slot AND steam_news_sources.lease IS NOT NULL))
    RETURNING *
  `)
    .bind(app, slot, crypto.randomUUID(), now + 2 * 60_000, now)
    .first<Source>();
}

export async function readMatches(
  db: D1Database,
  app: number,
  rss: readonly FeedItem[],
  api: readonly FeedItem[],
  canonicalApi: readonly { id: string }[],
): Promise<{
  items: StoredItem[];
  aliases: Alias[];
  removed: string[];
  held: ReadonlySet<string>;
}> {
  if (!rss.length && !api.length) return { items: [], aliases: [], removed: [], held: new Set() };
  const dates = JSON.stringify([...new Set([...rss, ...api].map((item) => item.publishedAt))]);
  const events = JSON.stringify([...rss, ...canonicalApi].map((item) => item.id));
  const gids = JSON.stringify(api.map((item) => item.id));
  const holds = JSON.stringify([
    ...rss.map((item) => reservationKey(app, "rss", item.id)),
    ...api.map((item) => reservationKey(app, "api", item.id)),
  ]);
  const [stored, aliases, removed, held] = await db.batch<
    StoredItem | Alias | { event_id: string } | { key: string }
  >([
    db
      .prepare(`SELECT event_id, title_key, published_at, rights, api_patch, body_hash, model_kind FROM steam_news_items
      WHERE appid = ?1 AND (published_at IN (SELECT value FROM json_each(?2))
        OR event_id IN (SELECT value FROM json_each(?3)))`)
      .bind(app, dates, events),
    db
      .prepare(`SELECT api_gid AS gid, event_id AS event FROM steam_news_aliases
      WHERE appid = ?1 AND api_gid IN (SELECT value FROM json_each(?2))
      UNION ALL SELECT api_gid, event_id FROM steam_news_tombstone_aliases
      WHERE appid = ?1 AND api_gid IN (SELECT value FROM json_each(?2))`)
      .bind(app, gids),
    db
      .prepare(`SELECT event_id FROM steam_news_tombstones
      WHERE appid = ?1 AND event_id IN (SELECT value FROM json_each(?2))
      UNION SELECT event_id FROM steam_news_tombstone_aliases
      WHERE appid = ?1 AND api_gid IN (SELECT value FROM json_each(?3))`)
      .bind(app, events, gids),
    db
      .prepare("SELECT key FROM steam_news_controls WHERE key IN (SELECT value FROM json_each(?1))")
      .bind(holds),
  ]);
  return {
    items: stored.results as StoredItem[],
    aliases: aliases.results as Alias[],
    removed: (removed.results as { event_id: string }[]).map((row) => row.event_id),
    held: new Set((held.results as { key: string }[]).map((row) => row.key)),
  };
}

export interface ItemWrite {
  item: FeedItem;
  content: Content;
  apiPatch: boolean;
}
export interface Restriction {
  event: string;
  rights: Rights;
}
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
  held: string[];
}

const LIVE_LEASE = `EXISTS (SELECT 1 FROM steam_news_sources WHERE appid = ?1 AND lease = ?2)`;

export async function save(db: D1Database, poll: Poll): Promise<number> {
  const p = poll;
  const { appid, lease, slot } = p.source;
  const statements = invalidateNews(db, { appid, lease, rights: p.rights, items: p.restrictions });
  const aliases = JSON.stringify(p.aliases);

  let writesIndex = -1;
  if (p.items.length) {
    writesIndex = statements.length;
    const rows = await Promise.all(
      p.items.map(async ({ item, content, apiPatch }) => {
        const key = titleKey(item.title);
        return {
          id: item.id,
          title: item.title,
          key,
          titleHash: await releaseTitleHash(key),
          url: item.url,
          date: item.publishedAt,
          natural:
            p.source.first_success !== null &&
            item.publishedAt > p.source.first_success &&
            item.publishedAt <= p.now
              ? 1
              : 0,
          kind: content.kind,
          apiPatch: +apiPatch,
          factsKind: content.factsKind,
          modelKind: content.modelKind,
          version: content.version,
          build: content.build,
          change: content.change ? JSON.stringify(content.change) : null,
          summary: content.summary,
          digest: content.bodyHash,
          rights: content.rights,
        };
      }),
    );
    statements.push(
      db
        .prepare(`
      INSERT INTO steam_news_items (appid, event_id, game_id, published_at, first_seen_at, natural, title, title_key,
        source_url, kind, facts_kind, model_kind, api_patch, version, build, changed_value, summary, body_hash, rights, title_hash)
      SELECT ?1, candidate.value ->> '$.id', ?3, candidate.value ->> '$.date', ?4, candidate.value ->> '$.natural',
        candidate.value ->> '$.title', candidate.value ->> '$.key', candidate.value ->> '$.url', candidate.value ->> '$.kind',
        candidate.value ->> '$.factsKind', candidate.value ->> '$.modelKind', candidate.value ->> '$.apiPatch',
        candidate.value ->> '$.version', candidate.value ->> '$.build', candidate.value ->> '$.change', candidate.value ->> '$.summary',
        candidate.value ->> '$.digest', candidate.value ->> '$.rights', candidate.value ->> '$.titleHash'
      FROM json_each(?5) AS candidate
      WHERE ${LIVE_LEASE} AND EXISTS (
        SELECT 1 FROM game_external_ids e JOIN games g ON g.id = e.game_id
        WHERE e.provider = 'steam' AND e.external_id = CAST(CAST(?1 AS INTEGER) AS TEXT) AND coalesce(g.merged_into, g.id) = ?3
      ) AND NOT EXISTS (
        SELECT 1 FROM json_each(?6) AS a JOIN steam_news_tombstone_aliases t ON t.appid = ?1 AND t.api_gid = a.value ->> '$.gid'
        WHERE a.value ->> '$.event' = candidate.value ->> '$.id'
      )
      ON CONFLICT(appid, event_id) DO UPDATE SET game_id = excluded.game_id,
        title = excluded.title, title_key = excluded.title_key, kind = excluded.kind, facts_kind = excluded.facts_kind, model_kind = excluded.model_kind, api_patch = excluded.api_patch,
        version = excluded.version, build = excluded.build, changed_value = excluded.changed_value,
        summary = excluded.summary, body_hash = excluded.body_hash, rights = excluded.rights, title_hash = excluded.title_hash
      WHERE (steam_news_items.rights <> 'reserved' OR excluded.rights = 'reserved')
        AND (steam_news_items.rights IS NOT excluded.rights OR steam_news_items.game_id IS NOT excluded.game_id OR steam_news_items.title IS NOT excluded.title
          OR steam_news_items.kind IS NOT excluded.kind OR steam_news_items.facts_kind IS NOT excluded.facts_kind
          OR steam_news_items.model_kind IS NOT excluded.model_kind
          OR steam_news_items.changed_value IS NOT excluded.changed_value OR steam_news_items.api_patch IS NOT excluded.api_patch
          OR steam_news_items.body_hash IS NOT excluded.body_hash OR steam_news_items.summary IS NOT excluded.summary
          OR steam_news_items.title_hash IS NOT excluded.title_hash)
    `)
        .bind(appid, lease, p.gameId, p.now, JSON.stringify(rows), aliases),
    );
  }
  statements.push(
    db
      .prepare(`INSERT INTO steam_news_polls (slot, appid, started_at, status, rss_status, api_status, rejected, unconfirmed, rights, accepted, item_writes)
      SELECT ?3, ?1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ${writesIndex < 0 ? "0" : "changes()"} WHERE ${LIVE_LEASE}
      ON CONFLICT(slot, appid) DO NOTHING`)
      .bind(
        appid,
        lease,
        slot,
        p.startedAt,
        p.status,
        p.rssStatus,
        p.apiStatus,
        p.rejected,
        p.unconfirmed,
        p.rights,
        p.items.length,
      ),
  );
  if (p.held.length) {
    statements.push(
      db
        .prepare(`
      INSERT INTO steam_news_controls (key, value)
      SELECT value, ?4 FROM json_each(?3) WHERE ${LIVE_LEASE}
      ON CONFLICT(key) DO NOTHING
    `)
        .bind(appid, lease, JSON.stringify(p.held), p.now),
    );
  }
  if (p.aliases.length) {
    statements.push(
      db
        .prepare(`
      INSERT INTO steam_news_tombstone_aliases (appid, api_gid, event_id)
      SELECT ?1, value ->> '$.gid', value ->> '$.event' FROM json_each(?3)
      WHERE ${LIVE_LEASE} AND EXISTS (
        SELECT 1 FROM steam_news_tombstones WHERE appid = ?1 AND event_id = value ->> '$.event'
      ) AND NOT EXISTS (
        SELECT 1 FROM steam_news_aliases WHERE appid = ?1 AND api_gid = value ->> '$.gid'
      )
      ON CONFLICT(appid, api_gid) DO NOTHING
    `)
        .bind(appid, lease, aliases),
    );
    statements.push(
      db
        .prepare(`
      INSERT INTO steam_news_aliases (appid, api_gid, event_id)
      SELECT ?1, value ->> '$.gid', value ->> '$.event' FROM json_each(?3)
      WHERE ${LIVE_LEASE} AND EXISTS (
        SELECT 1 FROM steam_news_items WHERE appid = ?1 AND event_id = value ->> '$.event'
      )
      ON CONFLICT(appid, api_gid) DO NOTHING
    `)
        .bind(appid, lease, aliases),
    );
  }
  statements.push(
    db
      .prepare(`UPDATE steam_news_sources SET lease = NULL, lease_until = 0, next_at = ?3, api_due_at = ?4,
        failures = CASE WHEN ?5 THEN 0 ELSE failures + 1 END,
        first_success = CASE WHEN ?5 THEN coalesce(first_success, ?6) ELSE first_success END,
        last_success = CASE WHEN ?5 THEN ?6 ELSE last_success END,
        etag = CASE WHEN ?7 THEN ?8 ELSE etag END, last_modified = CASE WHEN ?7 THEN ?9 ELSE last_modified END,
        full_at = CASE WHEN ?11 THEN 0 WHEN ?7 THEN ?6 ELSE full_at END, rights = ?10
      WHERE appid = ?1 AND lease = ?2`)
      .bind(
        appid,
        lease,
        p.retryAt,
        p.apiDueAt,
        +p.successful,
        p.now,
        +p.full,
        p.etag,
        p.modified,
        p.rights,
        +p.verifyAgain,
      ),
  );
  const results = await db.batch(statements);
  return writesIndex === -1 ? 0 : (results[writesIndex].meta.changes ?? 0);
}
