import type { WorkerEnv } from "../env";
import { DAY_MS } from "./engine";
import { acquireLease } from "./lease";
import type { PlanEntry, PriceDetailMessage, PriceListingMessage } from "./types";

export const PSN_DETAIL_DISPATCH = "price.psn_dispatch";

// Production acknowledged about 36 messages a minute in the first full detail intervals
// of the December 5 burst. Leave capacity for listings, canaries and other stores.
const DETAILS_PER_BATCH = 24;
const DISPATCH_SECONDS = 60;
const LEASE = "psn-detail-drain";
const PENDING = "name GLOB 'psn-detail:*' AND sent_at IS NULL";

export function queuePsnDetailDispatch(queue: Queue) {
  return queue.send({ kind: PSN_DETAIL_DISPATCH }, { delaySeconds: DISPATCH_SECONDS });
}

export function stagePsnDetails(db: D1Database, listing: string, message: PriceListingMessage, at: number) {
  // Stage before claiming the source row in the same transaction. Each small batch has
  // a stable key so retrying the same listing need not recreate batches already sent.
  return db.prepare(`
    INSERT INTO listing_dispatch (name, payload, created_at)
    SELECT 'psn-detail:' || ?4 || ':' || name || ':' || group_concat(detail.value ->> '$.key' ORDER BY detail.key),
      json_object('region', ?2, 'sweepAt', ?4, 'details', json_group_array(json(detail.value) ORDER BY detail.key)), ?3
    FROM listing_dispatch, json_each(payload, '$.details') AS detail
    WHERE name = ?1 AND sent_at IS NULL
    GROUP BY CAST(detail.key / ?5 AS INTEGER)
    ON CONFLICT(name) DO NOTHING
  `).bind(listing, message.region, at, message.sweepAt, DETAILS_PER_BATCH);
}

export async function wakePsnDetails(env: WorkerEnv, now: number): Promise<void> {
  await env.DB.prepare("DELETE FROM listing_dispatch WHERE name GLOB 'psn-detail:*' AND sent_at < ?1")
    .bind(now - 2 * DAY_MS).run();
  if (await env.DB.prepare(`SELECT 1 FROM listing_dispatch WHERE ${PENDING} LIMIT 1`).first()) {
    await queuePsnDetailDispatch(env.REFRESH_QUEUE);
  }
}

interface DetailBatch {
  name: string;
  payload: string;
  created_at: number;
}

export async function dispatchPsnDetails(env: WorkerEnv, now: number): Promise<{ sent: number; waitedMs?: number }> {
  if (!await acquireLease(env.DB, LEASE, now, DISPATCH_SECONDS * 1000)) return { sent: 0 };
  const first = await env.DB.prepare(
    `SELECT name, payload, created_at FROM listing_dispatch WHERE ${PENDING} ORDER BY name LIMIT 1`,
  ).first<DetailBatch>();
  if (first === null) return { sent: 0 };
  const { region, sweepAt, details } = JSON.parse(first.payload) as {
    region: string;
    sweepAt: number;
    details: PlanEntry[];
  };
  const messages = details.map((entry): MessageSendRequest<PriceDetailMessage> => ({
    body: { kind: "price.detail", store: "psn", region, sweepAt, entry },
    contentType: "json",
  }));
  await env.REFRESH_QUEUE.sendBatch(messages);
  // Keep the row for listing redeliveries. Failed sends leave it pending for retry.
  await env.DB.prepare("UPDATE listing_dispatch SET sent_at = ?2 WHERE name = ?1")
    .bind(first.name, now).run();
  await queuePsnDetailDispatch(env.REFRESH_QUEUE);
  return { sent: messages.length, waitedMs: Math.max(0, now - first.created_at) };
}
