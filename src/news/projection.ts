import type { NewsKind } from "./content";
import { PUBLISHER_SOURCES, type PublisherSourceId } from "./publisher-sources";
import { SOURCE_NAME } from "./steam";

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
  changed_value?: { metric: string; before: string; after: string };
}

type NewsRow = Omit<NewsFacts, "source"> & {
  rights: "clear" | "reserved" | "unresolved";
  summary: string | null;
  changed_value: string | null;
};

export function projectNews(row: NewsRow, source = SOURCE_NAME): NewsContent {
  return {
    source,
    source_url: row.source_url,
    title: row.title,
    published_at: row.published_at,
    kind: row.kind,
    version: row.version,
    build: row.build,
    ...(row.rights === "clear" && row.summary !== null ? { summary: row.summary } : {}),
    ...(row.rights === "clear" && row.changed_value !== null ? { changed_value: JSON.parse(row.changed_value) as NewsContent["changed_value"] } : {}),
  };
}

const fields = "source_url, title, published_at, kind, version, build, rights, summary, changed_value";
const removed = "SELECT 1 FROM steam_news_tombstones WHERE appid = ?1 AND event_id = ?2";

/** Reusable response data stays on D1. Any future read route must serve it with no-store. */
export async function readSteamNewsItem(db: D1Database, appid: number, event: string): Promise<NewsContent | { source_url: string } | null> {
  const row = await db.withSession("first-primary").prepare(`
    SELECT ${fields} FROM steam_news_items
      WHERE appid = ?1 AND event_id = ?2 AND NOT EXISTS (${removed})
    UNION ALL SELECT source_url, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM steam_news_tombstones WHERE appid = ?1 AND event_id = ?2
  `).bind(appid, event).first<NewsRow | { source_url: string; title: null }>();
  return row === null ? null : row.title === null ? { source_url: row.source_url } : projectNews(row);
}

/** Resolve a queued publication immediately before sending, including every retry. */
export async function readSteamNewsDelivery(db: D1Database, appid: number, event: string): Promise<NewsContent | null> {
  const row = await db.withSession("first-primary").prepare(`
    SELECT ${fields} FROM steam_news_items JOIN steam_news_publications USING (appid, event_id)
    WHERE appid = ?1 AND event_id = ?2 AND NOT EXISTS (${removed})
  `).bind(appid, event).first<NewsRow>();
  return row === null ? null : projectNews(row);
}

export async function readPublisherNewsItem(db: D1Database, source: PublisherSourceId, url: string) {
  const row = await db.withSession("first-primary").prepare(`
    SELECT ${fields} FROM publisher_news_items WHERE source = ?1 AND source_url = ?2
    UNION ALL SELECT source_url, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM publisher_news_tombstones WHERE source = ?1 AND source_url = ?2
  `).bind(source, url).first<NewsRow | { source_url: string; title: null }>();
  return row === null ? null : row.title === null ? { source_url: row.source_url } : projectNews(row, PUBLISHER_SOURCES[source].name);
}
