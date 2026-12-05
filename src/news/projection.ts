import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import type { Content, NewsKind } from "./content";
import { PUBLISHER_SOURCES, publisherPostUrl, type PublisherSourceId } from "./publisher-sources";
import { permalink, SOURCE_NAME, STOREFRONT, type Rights } from "./steam";

interface NewsFacts {
  source: string;
  source_url: string;
  title: string;
  published_at: number;
  kind: NewsKind;
  version: string | null;
  build: string | null;
}

interface NewsContent extends NewsFacts {
  summary?: string;
  changed_value?: NonNullable<Content["change"]>;
}

export type NewsRow = Omit<NewsFacts, "source"> & {
  rights: Rights;
  summary: string | null;
  changed_value: string | null;
};

export type NewsItem = NewsContent | { source_url: string };

function projectChange(value: string): NewsContent["changed_value"] {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object") return undefined;
  const { metric, before, after } = parsed as Record<string, unknown>;
  const number = /^\d{1,6}(?:\.\d{1,3})?$/;
  if ((metric !== "damage" && metric !== "cooldown" && metric !== "health") ||
      typeof before !== "string" || !number.test(before) || typeof after !== "string" || !number.test(after)) return undefined;
  return { metric, before, after };
}

function projectNews(row: NewsRow, source_url: string, source = SOURCE_NAME): NewsContent {
  const summary = row.rights === "clear" && row.summary && Array.from(row.summary).length <= 300 ? row.summary : undefined;
  const change = row.rights === "clear" && row.changed_value !== null ? projectChange(row.changed_value) : undefined;
  return {
    source,
    source_url,
    title: row.title,
    published_at: row.published_at,
    kind: row.kind,
    version: row.version,
    build: row.build,
    ...(summary ? { summary } : {}),
    ...(change ? { changed_value: change } : {}),
  };
}

export function projectSteamNews(appid: number, event: string, row: NewsRow | { source_url: string; title: null }): NewsItem | null {
  const link = permalink(row.source_url, appid);
  if (!link || link.id !== event) return null;
  return row.title === null ? { source_url: link.url } : projectNews(row, link.url);
}

export function projectPublisherNews(source: PublisherSourceId, row: NewsRow | { source_url: string; title: null }): NewsItem | null {
  const url = publisherPostUrl(source, row.source_url);
  if (!url || url !== row.source_url) return null;
  return row.title === null ? { source_url: url } : projectNews(row, url, PUBLISHER_SOURCES[source].name);
}

const fields = "source_url, title, published_at, kind, version, build, rights, summary, changed_value";

export const STEAM_NEWS_FIELDS = `source_url, title, published_at,
  CASE WHEN rights = 'clear' THEN kind ELSE facts_kind END AS kind, version, build, rights, summary, changed_value`;
export const newsFamilyCtes = (gameId: "?1" | "item.game_id") => `
  chain(id, hops) AS (
    SELECT id, 0 FROM games WHERE id = ${gameId}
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
  )
`;

// Catalog merges can reveal a copy of a removed publisher post after the takedown.
// Apply the same unambiguous-match rule to paid reads and webhook sends.
export const PUBLISHER_REMOVED_STEAM = `
  SELECT 1 FROM members JOIN publisher_news_tombstones removed ON removed.game_id = members.id
  WHERE removed.published_at = item.published_at AND removed.title_hash = item.title_hash AND removed.title_hash IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM publisher_news_steam_matches match
      WHERE match.source = removed.source AND match.source_url = removed.source_url AND match.appid IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM members JOIN steam_news_items peer ON peer.game_id = members.id
      WHERE peer.published_at = item.published_at AND peer.title_key = item.title_key
        AND (peer.appid, peer.event_id) <> (item.appid, item.event_id)
        AND peer.source_url = '${STOREFRONT}/news/app/' || peer.appid || '/view/' || peer.event_id)
    AND NOT EXISTS (SELECT 1 FROM members JOIN steam_news_tombstones peer ON peer.game_id = members.id
      WHERE peer.published_at = item.published_at AND peer.title_hash = item.title_hash AND peer.title_hash IS NOT NULL)
`;

export const steamRemovedByPublisher = `EXISTS (
  WITH RECURSIVE ${newsFamilyCtes("item.game_id")}
  ${PUBLISHER_REMOVED_STEAM}
)`;

const removed = "SELECT 1 FROM steam_news_tombstones WHERE appid = ?1 AND event_id = ?2";

/** Reusable response data stays on D1. Any future read route must serve it with no-store. */
export async function readSteamNewsItem(db: D1Database, appid: number, event: string): Promise<NewsItem | null> {
  const row = await db.withSession("first-primary").prepare(`
    SELECT ${STEAM_NEWS_FIELDS} FROM steam_news_items
      WHERE appid = ?1 AND event_id = ?2 AND NOT EXISTS (${removed})
    UNION ALL SELECT source_url, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM steam_news_tombstones WHERE appid = ?1 AND event_id = ?2
  `).bind(appid, event).first<NewsRow | { source_url: string; title: null }>();
  return row === null ? null : projectSteamNews(appid, event, row);
}

/** Resolve a queued publication immediately before sending, including every retry. */
export async function readSteamNewsDelivery(db: D1Database, appid: number, event: string): Promise<NewsContent | null> {
  const row = await db.withSession("first-primary").prepare(`
    SELECT ${STEAM_NEWS_FIELDS} FROM steam_news_items item JOIN steam_news_publications USING (appid, event_id)
    WHERE appid = ?1 AND event_id = ?2 AND NOT EXISTS (${removed}) AND NOT ${steamRemovedByPublisher}
  `).bind(appid, event).first<NewsRow>();
  const link = row && permalink(row.source_url, appid);
  return row && link?.id === event ? projectNews(row, link.url) : null;
}

export async function readPublisherNewsItem(db: D1Database, source: PublisherSourceId, url: string): Promise<NewsItem | null> {
  const row = await db.withSession("first-primary").prepare(`
    SELECT ${fields} FROM publisher_news_items WHERE source = ?1 AND source_url = ?2
    UNION ALL SELECT source_url, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM publisher_news_tombstones WHERE source = ?1 AND source_url = ?2
  `).bind(source, url).first<NewsRow | { source_url: string; title: null }>();
  return row === null ? null : projectPublisherNews(source, row);
}
