import { HttpError } from "../http";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import type { NewsKind } from "./content";
import { projectSteamNews, type NewsItem, type NewsRow } from "./projection";
import { STOREFRONT, validApp } from "./steam";
import { SLOT_MS } from "./storage";

export const NEWS_KINDS = ["patch", "hotfix", "event", "news"] as const satisfies readonly NewsKind[];
export const NEWS_DEFAULT_LIMIT = 20;
export const NEWS_MAX_LIMIT = 100;
export const NEWS_FRESH_MS = 3 * SLOT_MS;
export const NEWS_CURSOR_MAX = 160;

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
};

interface QueryRow {
  game_id: string;
  tracked: number;
  confirmed: number;
  oldest_success: number | null;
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
            typeof event === "string" && /^[1-9]\d{0,24}$/.test(event) && validApp(appid) &&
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

function coverage(row: QueryRow, now: number): Coverage {
  if (row.tracked === 0) return "untracked";
  if (row.last_success === null) return "pending";
  if (row.confirmed < row.tracked || row.oldest_success === null || row.oldest_success < now - NEWS_FRESH_MS) return "stale";
  return "fresh";
}

const publishedKind = "CASE WHEN item.rights = 'clear' THEN item.kind ELSE item.facts_kind END";
const currentItems = (filtered: boolean, paged: boolean) => `
  SELECT item.published_at AS page_at, item.appid, item.event_id, item.source_url,
         item.title, item.published_at, ${publishedKind} AS kind, item.version, item.build, item.rights,
         item.summary, item.changed_value
  FROM steam_news_items item
  JOIN apps ON apps.appid = item.appid
  WHERE item.source_url = ?7 || '/news/app/' || item.appid || '/view/' || item.event_id
    AND NOT EXISTS (SELECT 1 FROM steam_news_tombstones removed
      WHERE removed.appid = item.appid AND removed.event_id = item.event_id)
    ${filtered ? `AND ${publishedKind} = ?3` : ""}
    ${paged ? "AND (item.published_at, item.event_id, item.appid) < (?4, ?5, ?6)" : ""}
  ORDER BY item.published_at DESC, item.event_id DESC, item.appid DESC
  LIMIT ?2
`;

const removedItems = (paged: boolean) => `
  SELECT -1 AS page_at, removed.appid, removed.event_id, removed.source_url,
         NULL AS title, NULL AS published_at, NULL AS kind, NULL AS version, NULL AS build,
         NULL AS rights, NULL AS summary, NULL AS changed_value
  FROM apps JOIN steam_news_tombstones removed ON removed.appid = apps.appid
  WHERE removed.source_url = ?7 || '/news/app/' || removed.appid || '/view/' || removed.event_id
    ${paged ? "AND (-1, removed.event_id, removed.appid) < (?4, ?5, ?6)" : ""}
  ORDER BY removed.event_id DESC, removed.appid DESC
  LIMIT ?2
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
    ), health AS (
      SELECT count(*) AS tracked, count(s.last_success) AS confirmed,
             min(s.last_success) AS oldest_success, max(s.last_success) AS last_success
      FROM apps JOIN steam_news_cohort USING (appid)
      LEFT JOIN steam_news_sources s USING (appid)
    ), current_items AS (${currentItems(kind !== null, cursor !== null)})
    ${kind === null ? `, removed_items AS (${removedItems(cursor !== null)})` : ""}
    , page AS (
      SELECT * FROM current_items
      ${kind === null ? "UNION ALL SELECT * FROM removed_items" : ""}
      ORDER BY page_at DESC, event_id DESC, appid DESC LIMIT ?2
    )
    SELECT canonical.id AS game_id, health.*, page.*
    FROM canonical CROSS JOIN health LEFT JOIN page ON TRUE
    ORDER BY page_at DESC, event_id DESC, appid DESC
  `).bind(id, limit + 1, kind, stamp, event, appid, STOREFRONT).all<QueryRow & Partial<PageRow>>();
  const first = results[0];
  if (!first) return null;

  const data: NewsItem[] = [];
  const page = results.filter((row): row is QueryRow & PageRow => row.appid !== null);
  for (const row of page.slice(0, limit)) {
    const item = projectSteamNews(row.appid, row.event_id, row);
    if (item) data.push(item);
  }
  const last = page[limit - 1];
  return {
    game_id: first.game_id,
    coverage: { status: coverage(first, now), last_success_at: first.last_success },
    data,
    next: page.length > limit ? encode([id, kind, last.page_at, last.event_id, last.appid]) : null,
  };
}
