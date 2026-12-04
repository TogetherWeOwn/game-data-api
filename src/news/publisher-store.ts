import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import { releaseTitleHash, titleKey } from "./content";
import { clearDerivedNews } from "./invalidation";
import { readPublisherFeed, type PublisherItem } from "./publisher-feed";
import { qualifyPublisherPublication, resolvePublisherGame, type PublisherPublication, type ReleaseIdentity } from "./publisher-publication";
import { PUBLISHER_RELEASE_WINDOW_MS, PUBLISHER_SOURCES, type PublisherSourceId } from "./publisher-sources";
import { combineRights, STOREFRONT, type Fetch, type Rights } from "./steam";
import type { Validators } from "./fetch";

const DAY = 86_400_000;
const MINUTE = 60_000;
const INTERVAL = 60 * MINUTE;

interface PollState extends Validators {
  rights: Rights;
  failures: number;
}

interface Scope {
  steam: (ReleaseIdentity & { appid: number })[];
  removed: Set<string>;
  aliased: Set<string>;
  held: Set<string>;
}

async function lookup(db: D1Database, source: PublisherSourceId, gameId: string, posts: readonly PublisherItem[]): Promise<Scope> {
  const dates = posts.map(post => post.publishedAt);
  const urls = JSON.stringify(posts.map(post => post.url));
  const [steam, removed, aliased, held] = await db.batch<(ReleaseIdentity & { appid: number }) | { source_url: string }>([
    db.prepare(`WITH RECURSIVE members(id, hops) AS (
        SELECT ?1, 0 UNION ALL SELECT g.id, m.hops + 1 FROM members m JOIN games g ON g.merged_into = m.id
        WHERE m.hops < ${MAX_MERGE_HOPS}
      ) SELECT s.appid, s.event_id AS eventId, ?1 AS gameId, s.title_key AS titleKey, s.published_at AS publishedAt, s.version
      FROM steam_news_items s JOIN members m ON m.id = s.game_id
      WHERE s.published_at BETWEEN ?2 AND ?3 AND s.source_url = ?4 || '/news/app/' || s.appid || '/view/' || s.event_id`)
      .bind(gameId, Math.min(...dates) - PUBLISHER_RELEASE_WINDOW_MS, Math.max(...dates) + PUBLISHER_RELEASE_WINDOW_MS, STOREFRONT),
    db.prepare("SELECT source_url FROM publisher_news_tombstones WHERE source = ? AND source_url IN (SELECT value FROM json_each(?))").bind(source, urls),
    db.prepare("SELECT source_url FROM publisher_news_steam_aliases WHERE source = ? AND source_url IN (SELECT value FROM json_each(?))").bind(source, urls),
    db.prepare("SELECT source_url FROM publisher_news_steam_holds WHERE source = ? AND source_url IN (SELECT value FROM json_each(?))").bind(source, urls),
  ]);
  return {
    steam: steam.results as Scope["steam"],
    removed: new Set((removed.results as { source_url: string }[]).map(row => row.source_url)),
    aliased: new Set((aliased.results as { source_url: string }[]).map(row => row.source_url)),
    held: new Set((held.results as { source_url: string }[]).map(row => row.source_url)),
  };
}

async function writePost(db: D1Database, lease: string, post: PublisherPublication, now: number): Promise<D1PreparedStatement> {
  const { source, sourceUrl, gameId, title, publishedAt, content } = post;
  const { provider, externalId } = PUBLISHER_SOURCES[source].game;
  const key = titleKey(title);
  return db.prepare(`WITH RECURSIVE chain(id, hops) AS (
      SELECT game_id, 0 FROM game_external_ids WHERE provider = ?17 AND external_id = ?18
      UNION ALL SELECT g.merged_into, c.hops + 1 FROM chain c JOIN games g ON g.id = c.id
      WHERE c.hops < ${MAX_MERGE_HOPS} AND g.merged_into IS NOT NULL
    ) INSERT INTO publisher_news_items (source, source_url, game_id, title, title_key, published_at,
      first_seen_at, kind, facts_kind, version, build, changed_value, summary, body_hash, rights, title_hash)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?19
    WHERE EXISTS (SELECT 1 FROM publisher_news_sources WHERE source = ?1 AND lease = ?16)
      AND EXISTS (SELECT 1 FROM chain JOIN games g ON g.id = chain.id WHERE chain.id = ?3 AND g.merged_into IS NULL)
      AND NOT EXISTS (SELECT 1 FROM publisher_news_tombstones WHERE source = ?1 AND source_url = ?2)
      AND NOT EXISTS (SELECT 1 FROM publisher_news_steam_aliases WHERE source = ?1 AND source_url = ?2)
      AND NOT EXISTS (SELECT 1 FROM publisher_news_steam_holds WHERE source = ?1 AND source_url = ?2)
    ON CONFLICT(source, source_url) DO UPDATE SET
      game_id = excluded.game_id, title = excluded.title, title_key = excluded.title_key, title_hash = excluded.title_hash,
      kind = excluded.kind, facts_kind = excluded.facts_kind, version = excluded.version, build = excluded.build,
      changed_value = excluded.changed_value, summary = excluded.summary, body_hash = excluded.body_hash, rights = excluded.rights
    WHERE (publisher_news_items.rights <> 'reserved' OR excluded.rights = 'reserved')
      AND (publisher_news_items.game_id IS NOT excluded.game_id OR publisher_news_items.title IS NOT excluded.title
        OR publisher_news_items.kind IS NOT excluded.kind OR publisher_news_items.rights IS NOT excluded.rights
        OR publisher_news_items.body_hash IS NOT excluded.body_hash OR publisher_news_items.summary IS NOT excluded.summary)`)
    .bind(source, sourceUrl, gameId, title, key, publishedAt, now, content.kind, content.factsKind, content.version,
      content.build, content.change && JSON.stringify(content.change), content.summary, content.bodyHash, content.rights,
      lease, provider, externalId, await releaseTitleHash(key));
}

/** Poll each shared feed once per due claim. Article rights are unresolved until independently verified. */
export async function pollPublisherNews(db: D1Database, source: PublisherSourceId, deps: { fetch: Fetch; now: () => number }) {
  const started = deps.now();
  const gameId = await resolvePublisherGame(db, source);
  if (!gameId) {
    await db.prepare(`INSERT INTO publisher_news_sources (source, last_checked_at, status) VALUES (?1, ?2, NULL)
      ON CONFLICT(source) DO UPDATE SET last_checked_at = excluded.last_checked_at, status = NULL
      WHERE publisher_news_sources.lease_until <= ?2`).bind(source, started).run();
    return "unmapped";
  }
  const lease = crypto.randomUUID();
  const previous = await db.prepare(`INSERT INTO publisher_news_sources (source, lease, lease_until) VALUES (?1, ?2, ?3)
    ON CONFLICT(source) DO UPDATE SET lease = excluded.lease, lease_until = excluded.lease_until
    WHERE publisher_news_sources.lease_until <= ?4 AND publisher_news_sources.next_at <= ?4
    RETURNING rights, failures, etag, last_modified`)
    .bind(source, lease, started + 2 * MINUTE, started).first<PollState>();
  if (!previous) return "skipped";
  const result = await readPublisherFeed(deps.fetch, PUBLISHER_SOURCES[source].feed, started, previous);
  if (!result) throw new Error("publisher_feed_pin");
  const success = result.feed !== null || result.unchanged;
  const sourceRights = combineRights(result.rights, previous.rights === "reserved" || !result.feed ? previous.rights : "clear");
  const states: D1PreparedStatement[] = [];
  const accepted: string[] = [];
  let rejected = result.feed?.rejected ?? 0;
  if (sourceRights !== "clear") {
    states.push(db.prepare(`UPDATE publisher_news_items SET rights = ?3, ${clearDerivedNews}
      WHERE source = ?1 AND EXISTS (SELECT 1 FROM publisher_news_sources WHERE source = ?1 AND lease = ?2)
        AND (rights = 'clear' OR rights = 'unresolved' AND ?3 = 'reserved')`).bind(source, lease, sourceRights));
  }
  const posts = result.feed?.items ?? [];
  const reservedUrls = new Set(posts.filter(post => post.rights === "reserved").map(post => post.url));
  if (posts.length) {
    const scope = await lookup(db, source, gameId, posts);
    for (const post of posts) {
      if (scope.held.has(post.url)) continue;
      const outcome = await qualifyPublisherPublication(post, {
        gameId, tombstoned: scope.removed.has(post.url), steamReleases: scope.steam,
        feedRights: sourceRights, articleRights: "unresolved",
      });
      if (outcome.status === "duplicate" && outcome.rights === "reserved" ||
          outcome.status === "accepted" && outcome.publication.content.rights === "reserved") reservedUrls.add(post.url);
      if (scope.aliased.has(post.url)) continue;
      if (outcome.status === "duplicate") {
        const match = scope.steam.find(row => row.eventId === outcome.eventId && row.publishedAt === post.publishedAt &&
          row.titleKey === titleKey(post.title));
        if (!match) continue;
        states.push(db.prepare(`INSERT INTO publisher_news_steam_aliases (source, source_url, appid, event_id)
          SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM publisher_news_sources WHERE source = ?1 AND lease = ?5)
          ON CONFLICT(source, source_url) DO NOTHING`).bind(source, post.url, match.appid, match.eventId, lease));
      } else if (outcome.status === "held") {
        states.push(db.prepare(`INSERT INTO publisher_news_steam_holds (source, source_url)
          SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM publisher_news_sources WHERE source = ?1 AND lease = ?3)
          ON CONFLICT(source, source_url) DO NOTHING`).bind(source, post.url, lease));
      } else if (outcome.status === "accepted") {
        accepted.push(post.url);
        states.push(await writePost(db, lease, outcome.publication, started));
      } else {
        rejected++;
        if (outcome.status === "reprint") states.push(db.prepare(`DELETE FROM publisher_news_items
          WHERE source = ?1 AND source_url = ?2
            AND EXISTS (SELECT 1 FROM publisher_news_sources WHERE source = ?1 AND lease = ?3)`).bind(source, post.url, lease));
      }
    }
  }
  if (sourceRights === "reserved" || reservedUrls.size) {
    states.push(db.prepare(`UPDATE steam_news_items AS item SET rights = 'reserved', ${clearDerivedNews}
      WHERE rights <> 'reserved' AND EXISTS (SELECT 1 FROM publisher_news_sources WHERE source = ?1 AND lease = ?2)
        AND EXISTS (SELECT 1 FROM publisher_news_steam_aliases alias
          WHERE alias.source = ?1 AND alias.appid = item.appid AND alias.event_id = item.event_id
            AND (?3 OR alias.source_url IN (SELECT value FROM json_each(?4))))`)
      .bind(source, lease, +(sourceRights === "reserved"), JSON.stringify([...reservedUrls])));
  }
  const finished = deps.now();
  const due = success ? Math.floor(started / INTERVAL) * INTERVAL + INTERVAL
    : finished + Math.min(DAY, MINUTE * 5 * 2 ** Math.min(previous.failures, 8));
  const retry = Math.max(Math.min(result.retryAfter, finished + DAY), due);
  states.push(db.prepare(`UPDATE publisher_news_sources SET lease = NULL, lease_until = 0, last_checked_at = ?3,
      last_success = CASE WHEN ?4 THEN ?3 ELSE last_success END, next_at = ?5, status = ?6,
      failures = CASE WHEN ?4 THEN 0 ELSE failures + 1 END,
      accepted = CASE WHEN ?7 THEN (SELECT count(*) FROM publisher_news_items
        WHERE source = ?1 AND source_url IN (SELECT value FROM json_each(?8))) ELSE accepted END,
      rejected = CASE WHEN ?7 THEN ?9 ELSE rejected END,
      duplicates = CASE WHEN ?7 THEN (SELECT count(*) FROM json_each(?10) AS post
        WHERE EXISTS (SELECT 1 FROM publisher_news_steam_aliases WHERE source = ?1 AND source_url = post.value)
           OR EXISTS (SELECT 1 FROM publisher_news_steam_holds WHERE source = ?1 AND source_url = post.value)) ELSE duplicates END,
      etag = CASE WHEN ?7 THEN ?11 ELSE etag END, last_modified = CASE WHEN ?7 THEN ?12 ELSE last_modified END,
      rights = ?13 WHERE source = ?1 AND lease = ?2`)
    .bind(source, lease, finished, +success, retry, result.status, +(result.feed !== null), JSON.stringify(accepted), rejected,
      JSON.stringify(posts.map(post => post.url)),
      result.etag, result.last_modified, sourceRights));
  await db.batch(states);
  return success ? "ok" : "upstream";
}
