import { alertQueue, DAY_MS } from "../alerts/outbox";
import { newsWebhooksEnabled, type WorkerEnv } from "../env";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import { eligibleNewsKey } from "./eligibility";

export const NEWS_DRAIN = "news.webhook.drain";
export const NEWS_DELIVER = "news.webhook.deliver";
const PAGE = 24;
const DISPATCH_LEASE = 15 * 60_000;

export interface DeliveryMessage {
  kind: typeof NEWS_DELIVER;
  id: string;
  dispatchAt: number;
}

export async function wakeNewsWebhooks(env: WorkerEnv): Promise<void> {
  if (!newsWebhooksEnabled(env)) return;
  try {
    await alertQueue(env).send({ kind: NEWS_DRAIN });
  } catch {
    console.warn({ event: "news_webhook_outbox_wake_failed" });
  }
}

export async function recoverNewsWebhooks(env: WorkerEnv, now: number): Promise<void> {
  if (!newsWebhooksEnabled(env)) return;
  const db = env.DB;
  const cutoff = now - DAY_MS;
  const [work] = await db.batch([
    db
      .prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM steam_news_publications
      WHERE webhook_cursor IS NOT NULL AND webhook_first_seen_at > ?1)
      OR EXISTS (SELECT 1 FROM news_webhook_deliveries WHERE state = 'pending' AND dispatch_at <= ?2)`)
      .bind(cutoff, now),
    db
      .prepare(`UPDATE steam_news_publications SET webhook_cursor = NULL WHERE (appid, event_id) IN (
      SELECT appid, event_id FROM steam_news_publications WHERE webhook_cursor IS NOT NULL AND webhook_first_seen_at <= ?
      ORDER BY webhook_first_seen_at, appid, event_id LIMIT 1000
    )`)
      .bind(cutoff),
    db
      .prepare(`DELETE FROM news_webhook_deliveries WHERE id IN (SELECT id FROM news_webhook_deliveries
      WHERE expires_at < ? ORDER BY expires_at LIMIT 1000)`)
      .bind(now - 29 * DAY_MS),
  ]);
  if (work.results.length) await wakeNewsWebhooks(env);
}

async function fanOut(db: D1Database, now: number): Promise<boolean> {
  const publication = await db
    .prepare(`SELECT p.appid, p.event_id, i.game_id, i.published_at, p.webhook_first_seen_at, p.webhook_cursor
    FROM steam_news_publications p JOIN steam_news_items i USING (appid, event_id)
    WHERE p.webhook_cursor IS NOT NULL AND p.webhook_first_seen_at > ?
    ORDER BY p.webhook_first_seen_at, p.appid, p.event_id LIMIT 1`)
    .bind(now - DAY_MS)
    .first<{
      appid: number;
      event_id: string;
      game_id: string;
      published_at: number;
      webhook_first_seen_at: number;
      webhook_cursor: string;
    }>();
  if (!publication) return false;
  const {
    appid,
    event_id: event,
    game_id: game,
    published_at: published,
    webhook_first_seen_at: seen,
    webhook_cursor: cursor,
  } = publication;
  const page = `WITH RECURSIVE chain(id, hops) AS (
      SELECT ?4, 0
      UNION ALL SELECT g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
        WHERE g.merged_into IS NOT NULL AND chain.hops < ${MAX_MERGE_HOPS}
    ), members(id, hops) AS (
      SELECT chain.id, 0 FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
      UNION ALL SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id
        WHERE members.hops < ${MAX_MERGE_HOPS}
    ), page(id) AS (
      SELECT sub.id FROM news_webhook_subscriptions sub JOIN api_keys k ON k.id = sub.key_id
      JOIN accounts a ON a.id = k.account_id
      WHERE sub.game_id IN (SELECT id FROM members) AND sub.id > ?3 AND sub.verified_at <= ?5
        AND ${eligibleNewsKey("?6")}
      ORDER BY sub.id LIMIT ${PAGE}
    )`;
  const bindings = [appid, event, cursor, game, published, new Date(now).toISOString()];
  await db.batch([
    db
      .prepare(`${page}
      INSERT INTO news_webhook_deliveries (id, appid, event_id, subscription_id, expires_at)
      SELECT 'evt_news_' || CAST(?1 AS INTEGER) || '_' || ?2 || '_' || page.id, ?1, ?2, page.id, ?7 FROM page
      WHERE EXISTS (SELECT 1 FROM steam_news_publications
        WHERE appid = ?1 AND event_id = ?2 AND webhook_cursor = ?3)
      ON CONFLICT DO NOTHING`)
      .bind(...bindings, seen + DAY_MS),
    db
      .prepare(`${page}
      UPDATE steam_news_publications SET webhook_cursor = (SELECT CASE WHEN count(*) = ${PAGE} THEN max(id) END FROM page)
      WHERE appid = ?1 AND event_id = ?2 AND webhook_cursor = ?3`)
      .bind(...bindings),
  ]);
  return true;
}

export async function drainNewsWebhooks(env: WorkerEnv, now: number): Promise<void> {
  const db = env.DB;
  const hasPublications = await fanOut(db, now);
  const dispatchAt = now + DISPATCH_LEASE;
  const { results } = await db
    .prepare(`UPDATE news_webhook_deliveries SET dispatch_at = ?1
    WHERE id IN (SELECT id FROM news_webhook_deliveries WHERE state = 'pending'
      AND dispatch_at <= ?2 AND lease_until <= ?2 ORDER BY dispatch_at, id LIMIT ?3)
    RETURNING id`)
    .bind(dispatchAt, now, PAGE)
    .all<{ id: string }>();
  const queue = alertQueue(env);
  if (results.length) {
    try {
      await queue.sendBatch(
        results.map(({ id }) => ({
          body: { kind: NEWS_DELIVER, id, dispatchAt } satisfies DeliveryMessage,
        })),
      );
    } catch (error) {
      await db
        .prepare(`UPDATE news_webhook_deliveries SET dispatch_at = 0 WHERE dispatch_at = ?1
        AND id IN (SELECT value FROM json_each(?2))`)
        .bind(dispatchAt, JSON.stringify(results.map((row) => row.id)))
        .run();
      throw error;
    }
  }
  if (hasPublications || results.length === PAGE) await queue.send({ kind: NEWS_DRAIN });
}
