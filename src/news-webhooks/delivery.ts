import { postWebhook } from "../alerts/endpoint";
import { newsWebhooksEnabled, type WorkerEnv } from "../env";
import { HttpError, json } from "../http";
import {
  projectSteamNews,
  STEAM_NEWS_FIELDS,
  steamRemovedByPublisher,
  type NewsRow,
} from "../news/projection";
import type { Route } from "../routes";
import { eligibleNewsKey } from "./eligibility";
import {
  drainNewsWebhooks,
  NEWS_DELIVER,
  NEWS_DRAIN,
  type DeliveryMessage,
  wakeNewsWebhooks,
} from "./outbox";

const ATTEMPT_LEASE = 30_000;
const MAX_ATTEMPTS = 4;
const EVENT_ID =
  /^evt_news_[1-9]\d{0,9}_[1-9]\d{0,24}_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SUBSCRIBER = `FROM news_webhook_deliveries d JOIN news_webhook_subscriptions sub ON sub.id = d.subscription_id
  JOIN api_keys k ON k.id = sub.key_id JOIN accounts a ON a.id = k.account_id`;
const OWNED_ATTEMPT = `d.id = ?1 AND d.lease_until = ?2 AND d.state = 'pending'
  AND d.expires_at > ?3 AND sub.verified_at IS NOT NULL AND ${eligibleNewsKey("?4")}`;

type ClaimOutcome =
  | { kind: "claimed"; attempts: number; lease: number }
  | { kind: "held"; leaseUntil: number }
  | { kind: "done" };

type DeliverOutcome =
  | { kind: "ack" }
  | { kind: "wait_lease"; delaySeconds: number }
  | { kind: "failed" };

async function deadLetter(
  db: D1Database,
  message: DeliveryMessage,
  leaseDeadline: number,
): Promise<void> {
  await db
    .prepare(`UPDATE news_webhook_deliveries SET state = 'dead_letter', lease_until = 0
    WHERE id = ?1 AND dispatch_at = ?2 AND lease_until <= ?3 AND state = 'pending' AND attempts >= ?4`)
    .bind(message.id, message.dispatchAt, leaseDeadline, MAX_ATTEMPTS)
    .run();
}

async function claimDelivery(
  db: D1Database,
  message: DeliveryMessage,
  at: number,
): Promise<ClaimOutcome> {
  const lease = at + ATTEMPT_LEASE;
  const [claimed, held] = await db.batch([
    db
      .prepare(`UPDATE news_webhook_deliveries SET lease_until = ?1,
        attempts = min(attempts + 1, ?2 + 1)
      WHERE id = ?3 AND dispatch_at = ?4 AND state = 'pending' AND lease_until <= ?5
      RETURNING attempts`)
      .bind(lease, MAX_ATTEMPTS, message.id, message.dispatchAt, at),
    db
      .prepare(`SELECT lease_until FROM news_webhook_deliveries
      WHERE id = ?1 AND dispatch_at = ?2 AND state = 'pending' AND lease_until > ?3`)
      .bind(message.id, message.dispatchAt, at),
  ]);
  const delivery = (claimed.results as { attempts: number }[])[0];
  if (delivery) return { kind: "claimed", attempts: delivery.attempts, lease };
  const active = (held.results as { lease_until: number }[])[0];
  if (active) return { kind: "held", leaseUntil: active.lease_until };
  return { kind: "done" };
}

async function deliver(
  db: D1Database,
  message: DeliveryMessage,
  now: () => number,
  fetcher: typeof fetch,
): Promise<DeliverOutcome> {
  const at = now();
  const claim = await claimDelivery(db, message, at);
  switch (claim.kind) {
    case "done":
      return { kind: "ack" };
    case "held":
      return {
        kind: "wait_lease",
        delaySeconds: Math.max(1, Math.ceil((claim.leaseUntil - at) / 1_000)),
      };
    case "claimed":
      break;
  }
  const { attempts, lease } = claim;
  if (attempts > MAX_ATTEMPTS) {
    await deadLetter(db, message, lease);
    return { kind: "ack" };
  }

  const receiver = await db
    .withSession("first-primary")
    .prepare(`SELECT sub.endpoint, sub.signing_secret ${SUBSCRIBER} WHERE ${OWNED_ATTEMPT}`)
    .bind(message.id, lease, at, new Date(at).toISOString())
    .first<{ endpoint: string; signing_secret: string }>();
  const outcome =
    receiver &&
    (await postWebhook(
      receiver.endpoint,
      receiver.signing_secret,
      message.id,
      async () => {
        const checkedAt = now();
        const row = await db
          .withSession("first-primary")
          .prepare(`
      SELECT item.appid, item.event_id, item.game_id, sub.id AS subscriptionId, ${STEAM_NEWS_FIELDS}
      ${SUBSCRIBER} JOIN steam_news_publications p ON p.appid = d.appid AND p.event_id = d.event_id
      JOIN steam_news_items item ON item.appid = p.appid AND item.event_id = p.event_id
      WHERE ${OWNED_ATTEMPT} AND sub.endpoint = ?5 AND ?3 < ?2
        AND NOT EXISTS (SELECT 1 FROM steam_news_tombstones t WHERE t.appid = item.appid AND t.event_id = item.event_id)
        AND NOT ${steamRemovedByPublisher}
    `)
          .bind(message.id, lease, checkedAt, new Date(checkedAt).toISOString(), receiver.endpoint)
          .first<
            NewsRow & { appid: number; event_id: string; game_id: string; subscriptionId: string }
          >();
        const item = row && projectSteamNews(row.appid, row.event_id, row);
        return row && item && "title" in item
          ? JSON.stringify({
              id: message.id,
              type: "game.news.published",
              subscriptionId: row.subscriptionId,
              gameId: row.game_id,
              item,
            })
          : null;
      },
      now,
      fetcher,
    ));

  const state =
    outcome === null
      ? "cancelled"
      : outcome.error === null
        ? "delivered"
        : attempts === MAX_ATTEMPTS
          ? "dead_letter"
          : "pending";
  await db
    .prepare(`UPDATE news_webhook_deliveries SET state = ?1, last_http_status = ?2, lease_until = 0
    WHERE id = ?3 AND lease_until = ?4 AND dispatch_at = ?5`)
    .bind(state, outcome?.status ?? null, message.id, lease, message.dispatchAt)
    .run();
  return outcome?.error ? { kind: "failed" } : { kind: "ack" };
}

export async function handleNewsWebhookMessage(
  env: WorkerEnv,
  queue: string,
  message: Message<unknown>,
  now: () => number,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<boolean> {
  const body = message.body as Partial<DeliveryMessage> | { kind: typeof NEWS_DRAIN } | null;
  if (body?.kind !== NEWS_DRAIN && body?.kind !== NEWS_DELIVER) return false;
  if (!newsWebhooksEnabled(env)) {
    message.ack();
    return true;
  }
  const dlq = queue.endsWith("-altdlq");
  try {
    if (body.kind === NEWS_DRAIN) {
      if (!dlq) await drainNewsWebhooks(env, now());
      message.ack();
      return true;
    }
    if (
      typeof body.id !== "string" ||
      !EVENT_ID.test(body.id) ||
      typeof body.dispatchAt !== "number" ||
      !Number.isSafeInteger(body.dispatchAt)
    ) {
      message.ack();
      return true;
    }
    const delivery = { kind: NEWS_DELIVER, id: body.id, dispatchAt: body.dispatchAt } as const;
    if (dlq) {
      await deadLetter(env.DB, delivery, now());
      message.ack();
      return true;
    }
    const outcome = await deliver(env.DB, delivery, now, fetcher);
    switch (outcome.kind) {
      case "ack":
        message.ack();
        return true;
      case "wait_lease":
        message.retry({ delaySeconds: outcome.delaySeconds });
        return true;
      case "failed":
        console.warn({
          event: "news_webhook_queue_retry",
          kind: body.kind,
          attempts: message.attempts,
        });
        message.retry({ delaySeconds: 30 * message.attempts });
        return true;
    }
  } catch {
    console.warn({
      event: "news_webhook_queue_retry",
      kind: body.kind,
      attempts: message.attempts,
    });
    message.retry({ delaySeconds: 30 * message.attempts });
    return true;
  }
}

export const redriveNewsWebhookRoute: Route = {
  method: "POST",
  pattern: "/v1/admin/news-webhooks/deliveries/:id/retry",
  auth: "admin",
  async handler({ env, params }) {
    if (!newsWebhooksEnabled(env) || !EVENT_ID.test(params.id)) {
      throw new HttpError(404, "not_found", "News webhook delivery not found");
    }
    const result = await env.DB.prepare(`UPDATE news_webhook_deliveries
      SET state = 'pending', attempts = 0, dispatch_at = 0, lease_until = 0, redriven = 1
      WHERE id = ?1 AND state = 'dead_letter' AND expires_at > ?2 AND redriven = 0`)
      .bind(params.id, Date.now())
      .run();
    if (!result.meta.changes)
      throw new HttpError(409, "news_webhook_retry_unavailable", "This delivery cannot be retried");
    await wakeNewsWebhooks(env);
    return json({ id: params.id, state: "pending" }, 202);
  },
};
