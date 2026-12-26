import type { WorkerEnv } from "../env";
import { adapterFor } from "../prices/engine";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import { postWebhook } from "./endpoint";
import { alertLimitSql, currentAlertKey } from "./limits";
import { ALERT_DELIVER, ALERT_DRAIN, alertQueue, DAY_MS } from "./outbox";

const BATCH_SIZE = 32;
const MAX_ATTEMPTS = 4;
const DELIVERY_WINDOW_MS = DAY_MS;
const DISPATCH_LEASE_MS = 15 * 60_000;
const ATTEMPT_LEASE_MS = 30_000;
const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

interface Drop {
  id: string;
  store: string;
  product_id: string;
  region: string;
  currency: string;
  game_id: string;
  product_slug: string | null;
  previous_minor: number;
  final_minor: number;
  observed_at: number;
  cursor: string;
}

async function fanOut(db: D1Database, now: number): Promise<boolean> {
  const drop = await db
    .prepare("SELECT * FROM price_alert_drops ORDER BY observed_at, id LIMIT 1")
    .first<Drop>();
  if (!drop) return false;
  const adapter = adapterFor(drop.store);
  if (!adapter?.apiSellable || drop.observed_at < now - DELIVERY_WINDOW_MS) {
    await db.prepare("DELETE FROM price_alert_drops WHERE id = ?").bind(drop.id).run();
    return true;
  }

  const at = new Date(now).toISOString();
  const { results: alerts } = await db
    .prepare(`WITH RECURSIVE members(id, hops) AS (
      SELECT ?5, 0 WHERE ?5 <> ''
      UNION ALL
      SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id
      WHERE members.hops < ${MAX_MERGE_HOPS}
    ) SELECT alert.id
    FROM price_alerts alert
    JOIN api_keys k ON k.id = alert.key_id JOIN accounts a ON a.id = k.account_id
    WHERE alert.verified_at IS NOT NULL AND alert.verified_at <= ?1
      AND alert.region = ?2 AND alert.currency = ?3 AND alert.store IN ('', ?4)
      AND alert.game_id IN (SELECT '' UNION ALL SELECT id FROM members)
      AND ${currentAlertKey("?6")} AND (${alertLimitSql("deliveriesPerDay")}) > 0
      AND alert.id > ?7
      AND ((alert.drop_percent IS NOT NULL AND ?8 * 100 <= ?9 * (100 - alert.drop_percent))
        OR (alert.target_minor IS NOT NULL AND ?9 > alert.target_minor AND ?8 <= alert.target_minor))
    ORDER BY alert.id LIMIT ?10`)
    .bind(
      drop.observed_at,
      drop.region,
      drop.currency,
      drop.store,
      drop.game_id,
      at,
      drop.cursor,
      drop.final_minor,
      drop.previous_minor,
      BATCH_SIZE,
    )
    .all<{ id: string }>();

  const day = Math.floor(now / DAY_MS);
  const limit = alertLimitSql("deliveriesPerDay");
  const insert =
    db.prepare(`INSERT INTO price_alert_deliveries (id, alert_id, key_id, payload, observed_at, day)
    SELECT ?1, alert.id, k.id, ?2, candidate.observed_at, ?3
    FROM price_alert_drops candidate JOIN price_alerts alert ON alert.id = ?4
    JOIN api_keys k ON k.id = alert.key_id JOIN accounts a ON a.id = k.account_id
    WHERE candidate.id = ?5 AND candidate.cursor = ?6 AND ${currentAlertKey("?7")}
      AND COALESCE((SELECT count FROM price_alert_usage WHERE key_id = k.id AND day = ?3), 0) < (${limit})
    ON CONFLICT (id) DO NOTHING`);
  const storeUrl = adapter.productUrl(drop.product_id, drop.region, drop.product_slug);
  const statements = alerts.map(({ id: alertId }) => {
    const id = `evt_${drop.id}_${alertId}`;
    const payload = JSON.stringify({
      id,
      type: "price.drop",
      alertId,
      observedAt: new Date(drop.observed_at).toISOString(),
      gameId: drop.game_id || null,
      store: drop.store,
      productId: drop.product_id,
      storeUrl,
      region: drop.region,
      currency: drop.currency,
      previousMinor: drop.previous_minor,
      finalMinor: drop.final_minor,
    });
    return insert.bind(id, payload, day, alertId, drop.id, drop.cursor, at);
  });
  statements.push(
    alerts.length === BATCH_SIZE
      ? db
          .prepare("UPDATE price_alert_drops SET cursor = ? WHERE id = ? AND cursor = ?")
          .bind(alerts[BATCH_SIZE - 1].id, drop.id, drop.cursor)
      : db
          .prepare("DELETE FROM price_alert_drops WHERE id = ? AND cursor = ?")
          .bind(drop.id, drop.cursor),
  );
  await db.batch(statements);
  return true;
}

interface DeliveryMessage {
  kind: typeof ALERT_DELIVER;
  id: string;
  dispatchAt: number;
}

async function drain(env: WorkerEnv, now: number): Promise<void> {
  const moreDrops = await fanOut(env.DB, now);
  const next = now + DISPATCH_LEASE_MS;
  const { results } = await env.DB.prepare(`UPDATE price_alert_deliveries SET dispatch_at = ?1
    WHERE sequence IN (SELECT sequence FROM price_alert_deliveries
      WHERE state = 'pending' AND dispatch_at <= ?2 ORDER BY dispatch_at, sequence LIMIT ?3)
    RETURNING id`)
    .bind(next, now, BATCH_SIZE)
    .all<{ id: string }>();
  const queue = alertQueue(env);
  if (results.length) {
    try {
      await queue.sendBatch(
        results.map(({ id }) => ({
          body: { kind: ALERT_DELIVER, id, dispatchAt: next } satisfies DeliveryMessage,
        })),
      );
    } catch (error) {
      await env.DB.prepare(`UPDATE price_alert_deliveries SET dispatch_at = 0
        WHERE id IN (SELECT value FROM json_each(?)) AND dispatch_at = ?`)
        .bind(JSON.stringify(results.map(({ id }) => id)), next)
        .run();
      throw error;
    }
  }
  if (moreDrops || results.length === BATCH_SIZE) await queue.send({ kind: ALERT_DRAIN });
}

interface ClaimedDelivery {
  key_id: string;
  alert_id: string;
  payload: string;
  observed_at: number;
  attempts: number;
}

type ClaimOutcome =
  | { kind: "claimed"; delivery: ClaimedDelivery; lease: number }
  | { kind: "held"; leaseUntil: number }
  | { kind: "done" };

type DeliverOutcome =
  | { kind: "ack" }
  | { kind: "wait_lease"; delaySeconds: number }
  | { kind: "failed" };

async function deadLetter(
  db: D1Database,
  message: DeliveryMessage,
  now: number,
  leaseDeadline = now,
): Promise<void> {
  await db
    .prepare(`UPDATE price_alert_deliveries SET state = 'dead_letter', finished_at = ?1, lease_until = 0,
    last_error = COALESCE(last_error, 'queue_retries_exhausted')
    WHERE id = ?2 AND dispatch_at = ?3 AND state = 'pending' AND lease_until <= ?4 AND attempts >= ?5`)
    .bind(now, message.id, message.dispatchAt, leaseDeadline, MAX_ATTEMPTS)
    .run();
}

async function claimDelivery(
  db: D1Database,
  message: DeliveryMessage,
  now: number,
): Promise<ClaimOutcome> {
  const lease = now + ATTEMPT_LEASE_MS;
  const [claimed, held] = await db.batch([
    db
      .prepare(`UPDATE price_alert_deliveries SET lease_until = ?1
      WHERE id = ?2 AND dispatch_at = ?3 AND state = 'pending' AND lease_until <= ?4
      RETURNING key_id, alert_id, payload, observed_at, attempts`)
      .bind(lease, message.id, message.dispatchAt, now),
    db
      .prepare(`SELECT lease_until FROM price_alert_deliveries
      WHERE id = ?1 AND dispatch_at = ?2 AND state = 'pending' AND lease_until > ?3`)
      .bind(message.id, message.dispatchAt, now),
  ]);
  const delivery = (claimed.results as ClaimedDelivery[])[0];
  if (delivery) return { kind: "claimed", delivery, lease };
  const active = (held.results as { lease_until: number }[])[0];
  if (active) return { kind: "held", leaseUntil: active.lease_until };
  return { kind: "done" };
}

async function deliver(
  db: D1Database,
  message: DeliveryMessage,
  now: number,
  fetcher: typeof fetch,
): Promise<DeliverOutcome> {
  const claim = await claimDelivery(db, message, now);
  switch (claim.kind) {
    case "done":
      return { kind: "ack" };
    case "held":
      return {
        kind: "wait_lease",
        delaySeconds: Math.max(1, Math.ceil((claim.leaseUntil - now) / 1_000)),
      };
    case "claimed":
      break;
  }
  const { delivery, lease } = claim;
  if (delivery.attempts >= MAX_ATTEMPTS) {
    await deadLetter(db, message, now, lease);
    return { kind: "ack" };
  }
  const receiver = await db
    .prepare(`SELECT alert.endpoint, alert.signing_secret FROM price_alerts alert
    JOIN api_keys k ON k.id = alert.key_id JOIN accounts a ON a.id = k.account_id
    WHERE alert.id = ?1 AND k.id = ?2 AND alert.verified_at IS NOT NULL
      AND ${currentAlertKey("?3")} AND (${alertLimitSql("deliveriesPerDay")}) > 0`)
    .bind(delivery.alert_id, delivery.key_id, new Date(now).toISOString())
    .first<{ endpoint: string; signing_secret: string }>();
  const stopped = !receiver || delivery.observed_at < now - DELIVERY_WINDOW_MS;
  if (stopped) {
    await db
      .prepare(`UPDATE price_alert_deliveries SET state = 'cancelled', finished_at = ?1, lease_until = 0,
      last_error = ?2 WHERE id = ?3 AND lease_until = ?4`)
      .bind(now, receiver ? "delivery_expired" : "subscription_inactive", message.id, lease)
      .run();
    return { kind: "ack" };
  }

  const attempts = delivery.attempts + 1;
  await db
    .prepare(`UPDATE price_alert_deliveries SET attempts = ?1, last_attempt_at = ?2
    WHERE id = ?3 AND lease_until = ?4`)
    .bind(attempts, now, message.id, lease)
    .run();
  const outcome = await postWebhook(
    receiver.endpoint,
    receiver.signing_secret,
    message.id,
    delivery.payload,
    () => now,
    fetcher,
  );
  const state =
    outcome.error === null ? "delivered" : attempts === MAX_ATTEMPTS ? "dead_letter" : "pending";
  await db
    .prepare(`UPDATE price_alert_deliveries SET state = ?1, last_http_status = ?2, last_error = ?3,
    lease_until = 0, finished_at = ?4 WHERE id = ?5 AND lease_until = ?6`)
    .bind(
      state,
      outcome.status,
      outcome.error,
      state === "pending" ? null : Date.now(),
      message.id,
      lease,
    )
    .run();
  return outcome.error === null ? { kind: "ack" } : { kind: "failed" };
}

export async function handleAlertMessage(
  env: WorkerEnv,
  queue: string,
  message: Message<unknown>,
  now: number,
  fetcher: typeof fetch = defaultFetch,
): Promise<boolean> {
  const body = message.body as Partial<DeliveryMessage> | { kind: typeof ALERT_DRAIN } | null;
  if (body?.kind !== ALERT_DRAIN && body?.kind !== ALERT_DELIVER) return false;
  try {
    if (body.kind === ALERT_DRAIN) {
      if (!queue.endsWith("-altdlq")) await drain(env, now);
      message.ack();
      return true;
    }
    if (typeof body.id !== "string" || typeof body.dispatchAt !== "number") {
      message.ack();
      return true;
    }
    const delivery = { kind: ALERT_DELIVER, id: body.id, dispatchAt: body.dispatchAt } as const;
    if (queue.endsWith("-altdlq")) {
      await deadLetter(env.DB, delivery, now);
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
          event: "price_alert_queue_retry",
          kind: body.kind,
          attempt: message.attempts,
        });
        message.retry({ delaySeconds: 30 * message.attempts });
        return true;
    }
  } catch {
    console.warn({ event: "price_alert_queue_retry", kind: body.kind, attempt: message.attempts });
    message.retry({ delaySeconds: 30 * message.attempts });
    return true;
  }
}
