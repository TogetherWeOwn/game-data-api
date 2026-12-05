import { HttpError } from "../http";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import type { NewsKind } from "./content";
import { projectPublisherNews, projectSteamNews, type NewsItem, type NewsRow } from "./projection";
import { PUBLISHER_RELEASE_WINDOW_MS, PUBLISHER_SOURCES, publisherPostUrl, publisherSourceIds, type PublisherSourceId } from "./publisher-sources";
import { STOREFRONT, validApp } from "./steam";
import { SLOT_MS } from "./storage";

export const NEWS_KINDS = ["patch", "hotfix", "event", "news"] as const satisfies readonly NewsKind[];
export const NEWS_DEFAULT_LIMIT = 20;
export const NEWS_MAX_LIMIT = 100;
export const NEWS_FRESH_MS = 3 * SLOT_MS;
export const PUBLISHER_NEWS_FRESH_MS = 3 * 60 * 60_000;
export const NEWS_CURSOR_MAX = 1_500;
const publisherPins = JSON.stringify(publisherSourceIds.map(source => ({ source, ...PUBLISHER_SOURCES[source].game })));

type Position = [publishedAt: number, event: string, appid: number];
type Coverage = "untracked" | "pending" | "stale" | "fresh";

interface PageContext {
  id: string;
  kind: NewsKind | null;
  limit: number;
  cursor: string | null;
}

type PageRow = (NewsRow | { source_url: string; title: null }) & {
  page_at: number;
  appid: number;
  event_id: string;
  publisher: PublisherSourceId | null;
};

interface QueryRow {
  game_id: string;
  tracked: number;
  confirmed: number;
  stale_sources: number;
  last_success: number | null;
  appid: number | null;
}

const encode = (value: [string, NewsKind | null, ...Position]): string =>
  btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function decode(cursor: string, id: string, kind: NewsKind | null): Position {
  if (cursor.length <= NEWS_CURSOR_MAX && /^[A-Za-z0-9_-]+$/.test(cursor)) {
    try {
      const value: unknown = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
      if (Array.isArray(value) && value.length === 5) {
        const [game, filter, publishedAt, event, appid] = value as unknown[];
        if (game === id && filter === kind && typeof publishedAt === "number" &&
            Number.isSafeInteger(publishedAt) && publishedAt >= -1 &&
            typeof event === "string" && typeof appid === "number" && (
              validApp(appid) && /^[1-9]\d{0,24}$/.test(event) ||
              appid === 0 && publisherSourceIds.some(source => publisherPostUrl(source, event) === event)
            ) &&
            encode([id, kind, publishedAt, event, appid]) === cursor) {
          return [publishedAt, event, appid];
        }
      }
    } catch {
      // Invalid base64 or JSON is handled like any other invalid cursor.
    }
  }
  throw new HttpError(400, "invalid_news_cursor", "cursor must be a next cursor for this game and kind");
}

function coverage(row: QueryRow): Coverage {
  if (row.tracked === 0) return "untracked";
  if (row.last_success === null) return "pending";
  if (row.confirmed < row.tracked || row.stale_sources > 0) return "stale";
  return "fresh";
}

const publishedKind = "CASE WHEN item.rights = 'clear' THEN item.kind ELSE item.facts_kind END";
// A catalog merge can bring releases together after either one was removed.
// Check fingerprints in the current family even when no alias was recorded.
const currentItems = (filtered: boolean, paged: boolean) => `
  SELECT item.published_at AS page_at, item.appid, item.event_id, NULL AS publisher, item.source_url,
         item.title, item.published_at, ${publishedKind} AS kind, item.version, item.build, item.rights,
         item.summary, item.changed_value
  FROM steam_news_items item
  JOIN apps ON apps.appid = item.appid
  WHERE item.source_url = ?7 || '/news/app/' || item.appid || '/view/' || item.event_id
    AND NOT EXISTS (SELECT 1 FROM steam_news_tombstones removed
      WHERE removed.appid = item.appid AND removed.event_id = item.event_id)
    AND NOT EXISTS (SELECT 1 FROM members JOIN publisher_news_tombstones removed ON removed.game_id = members.id
      WHERE removed.published_at = item.published_at AND removed.title_hash = item.title_hash AND removed.title_hash IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM publisher_news_steam_matches match
          WHERE match.source = removed.source AND match.source_url = removed.source_url AND match.appid IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM members JOIN steam_news_items peer ON peer.game_id = members.id
          WHERE peer.published_at = item.published_at AND peer.title_key = item.title_key
            AND (peer.appid, peer.event_id) <> (item.appid, item.event_id)
            AND peer.source_url = ?7 || '/news/app/' || peer.appid || '/view/' || peer.event_id)
        AND NOT EXISTS (SELECT 1 FROM members JOIN steam_news_tombstones peer ON peer.game_id = members.id
          WHERE peer.published_at = item.published_at AND peer.title_hash = item.title_hash AND peer.title_hash IS NOT NULL))
    ${filtered ? `AND ${publishedKind} = ?3` : ""}
    ${paged ? "AND (item.published_at, item.event_id, item.appid) < (?4, ?5, ?6)" : ""}
  ORDER BY item.published_at DESC, item.event_id DESC, item.appid DESC
  LIMIT ?2
`;

const removedItems = (paged: boolean) => `
  SELECT -1 AS page_at, removed.appid, removed.event_id, NULL AS publisher, removed.source_url,
         NULL AS title, NULL AS published_at, NULL AS kind, NULL AS version, NULL AS build,
         NULL AS rights, NULL AS summary, NULL AS changed_value
  FROM apps JOIN steam_news_tombstones removed ON removed.appid = apps.appid
  WHERE removed.source_url = ?7 || '/news/app/' || removed.appid || '/view/' || removed.event_id
    ${paged ? "AND (-1, removed.event_id, removed.appid) < (?4, ?5, ?6)" : ""}
  ORDER BY removed.event_id DESC, removed.appid DESC
  LIMIT ?2
`;

const publisherItems = (filtered: boolean, paged: boolean) => `
  SELECT item.published_at AS page_at, 0 AS appid, item.source_url AS event_id, item.source AS publisher, item.source_url,
         item.title, item.published_at, ${publishedKind} AS kind, item.version, item.build, item.rights, item.summary, item.changed_value
  FROM publisher_news_items item JOIN publishers ON publishers.source = item.source
  WHERE item.game_id IN (SELECT id FROM members)
    AND NOT EXISTS (SELECT 1 FROM publisher_news_tombstones removed WHERE removed.source = item.source AND removed.source_url = item.source_url)
    AND NOT EXISTS (SELECT 1 FROM publisher_news_steam_matches match
      WHERE match.source = item.source AND match.source_url = item.source_url)
    AND NOT EXISTS (SELECT 1 FROM steam_news_items steam JOIN apps ON apps.appid = steam.appid
      WHERE steam.game_id IN (SELECT id FROM members)
        AND steam.published_at BETWEEN item.published_at - ${PUBLISHER_RELEASE_WINDOW_MS} AND item.published_at + ${PUBLISHER_RELEASE_WINDOW_MS}
        AND (steam.title_key = item.title_key OR steam.version = item.version)
        AND steam.source_url = ?7 || '/news/app/' || steam.appid || '/view/' || steam.event_id)
    AND NOT EXISTS (SELECT 1 FROM members JOIN steam_news_tombstones steam ON steam.game_id = members.id
      WHERE steam.published_at BETWEEN item.published_at - ${PUBLISHER_RELEASE_WINDOW_MS} AND item.published_at + ${PUBLISHER_RELEASE_WINDOW_MS}
        AND (steam.title_hash IS NOT NULL OR steam.version IS NOT NULL)
        AND (steam.title_hash = item.title_hash OR steam.version = item.version))
    ${filtered ? `AND ${publishedKind} = ?3` : ""}
    ${paged ? "AND (item.published_at, item.source_url, 0) < (?4, ?5, ?6)" : ""}
  ORDER BY item.published_at DESC, item.source_url DESC LIMIT ?2
`;

const removedPublishers = (paged: boolean) => `
  SELECT -1 AS page_at, 0 AS appid, removed.source_url AS event_id, removed.source AS publisher, removed.source_url,
         NULL AS title, NULL AS published_at, NULL AS kind, NULL AS version, NULL AS build,
         NULL AS rights, NULL AS summary, NULL AS changed_value
  FROM publisher_news_tombstones removed JOIN publishers ON publishers.source = removed.source
  WHERE removed.visible = 1
    ${paged ? "AND (-1, removed.source_url, 0) < (?4, ?5, ?6)" : ""}
  ORDER BY removed.source_url DESC LIMIT ?2
`;

export async function readGameNews(db: D1Database, { id, kind, limit, cursor }: PageContext, now: number) {
  // Use the requested ID to scope the cursor so an alias can continue after a catalog merge.
  const [stamp, event, appid] = cursor === null ? [null, null, null] : decode(cursor, id, kind);
  // The current Steam app mapping owns the history even when an older post kept its original game ID.
  // One primary statement gives history, removal state and coverage the same database snapshot.
  const { results } = await db.withSession("first-primary").prepare(`
    WITH RECURSIVE chain(id, hops) AS (
      SELECT id, 0 FROM games WHERE id = ?1
      UNION ALL
      SELECT g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
      WHERE g.merged_into IS NOT NULL AND chain.hops < ${MAX_MERGE_HOPS}
    ), canonical(id) AS MATERIALIZED (
      SELECT chain.id FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
    ), members(id, hops) AS MATERIALIZED (
      SELECT id, 0 FROM canonical
      UNION ALL
      SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id
      WHERE members.hops < ${MAX_MERGE_HOPS}
    ), apps(appid) AS MATERIALIZED (
      SELECT CAST(ids.external_id AS INTEGER)
      FROM members JOIN game_external_ids ids ON ids.game_id = members.id
      WHERE ids.provider = 'steam' AND ids.external_id = CAST(CAST(ids.external_id AS INTEGER) AS TEXT)
    ), publishers(source) AS MATERIALIZED (
      SELECT DISTINCT pin.value ->> '$.source' FROM json_each(?8) pin
      JOIN game_external_ids e ON e.provider = pin.value ->> '$.provider' AND e.external_id = pin.value ->> '$.externalId'
      JOIN members ON members.id = e.game_id
    ), source_health(last_success, stale) AS (
      SELECT s.last_success, s.last_success < ?9 - ${NEWS_FRESH_MS}
      FROM apps JOIN steam_news_cohort USING (appid)
      LEFT JOIN steam_news_sources s USING (appid)
      UNION ALL
      SELECT s.last_success, s.last_success < ?9 - ${PUBLISHER_NEWS_FRESH_MS}
      FROM publishers JOIN publisher_news_sources s USING (source)
    ), health AS (
      SELECT count(*) AS tracked, count(last_success) AS confirmed, count(*) FILTER (WHERE stale) AS stale_sources,
        max(last_success) AS last_success FROM source_health
    ), current_items AS (${currentItems(kind !== null, cursor !== null)}),
       publisher_items AS (${publisherItems(kind !== null, cursor !== null)})
    ${kind === null ? `, removed_items AS (${removedItems(cursor !== null)}),
      removed_publishers AS (${removedPublishers(cursor !== null)})` : ""}
    , page AS (
      SELECT * FROM current_items
      UNION ALL SELECT * FROM publisher_items
      ${kind === null ? "UNION ALL SELECT * FROM removed_items UNION ALL SELECT * FROM removed_publishers" : ""}
      ORDER BY page_at DESC, event_id DESC, appid DESC LIMIT ?2
    )
    SELECT canonical.id AS game_id, health.*, page.*
    FROM canonical CROSS JOIN health LEFT JOIN page ON TRUE
    ORDER BY page_at DESC, event_id DESC, appid DESC
  `).bind(id, limit + 1, kind, stamp, event, appid, STOREFRONT, publisherPins, now).all<QueryRow & Partial<PageRow>>();
  const first = results[0];
  if (!first) return null;

  const data: NewsItem[] = [];
  const page = results.filter((row): row is QueryRow & PageRow => row.appid !== null);
  for (const row of page.slice(0, limit)) {
    const item = row.publisher === null ? projectSteamNews(row.appid, row.event_id, row) : projectPublisherNews(row.publisher, row);
    if (item) data.push(item);
  }
  const last = page[limit - 1];
  return {
    game_id: first.game_id,
    coverage: { status: coverage(first), last_success_at: first.last_success },
    data,
    next: page.length > limit ? encode([id, kind, last.page_at, last.event_id, last.appid]) : null,
  };
}
