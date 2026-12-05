import type { Content, NewsKind } from "./content";
import { permalink, SOURCE_NAME, type Rights } from "./steam";

interface NewsFacts {
  source: typeof SOURCE_NAME;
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

function projectNews(row: NewsRow, source_url: string): NewsContent {
  const summary = row.rights === "clear" && row.summary && Array.from(row.summary).length <= 300 ? row.summary : undefined;
  const change = row.rights === "clear" && row.changed_value !== null ? projectChange(row.changed_value) : undefined;
  return {
    source: SOURCE_NAME,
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

export const STEAM_NEWS_FIELDS = `source_url, title, published_at,
  CASE WHEN rights = 'clear' THEN kind ELSE facts_kind END AS kind, version, build, rights, summary, changed_value`;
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
    SELECT ${STEAM_NEWS_FIELDS} FROM steam_news_items JOIN steam_news_publications USING (appid, event_id)
    WHERE appid = ?1 AND event_id = ?2 AND NOT EXISTS (${removed})
  `).bind(appid, event).first<NewsRow>();
  const link = row && permalink(row.source_url, appid);
  return row && link?.id === event ? projectNews(row, link.url) : null;
}
