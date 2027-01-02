import {
  dispatchWithinCap,
  drainPendingPsnRefunds,
  hasPsnLedger,
  prunePsnReads,
  psnDetailDailyCap,
  recoverOutstandingPsnReads,
} from "../stores/psn/detail-budget";
import type { WorkerEnv } from "../env";
import { DAY_MS } from "./engine";
import { acquireLease } from "./lease";
import { getCanaryState } from "./listing";
import type { PlanEntry, PriceDetailMessage, PriceListingMessage, SweepKind } from "./types";

export const LISTING_DISPATCH = "price.psn_dispatch";

const PAGES_PER_BATCH = 24;
export const IMMEDIATE_FOLLOWUP_LIMIT = 10;
const DISPATCH_SECONDS = 60;
const LEASE = "psn-detail-drain";
const STAGED = "(name GLOB 'price-listing:*' OR name GLOB 'psn-detail:*')";
const FIRST_PENDING = `
  SELECT coalesce(
    (SELECT name FROM listing_dispatch WHERE name GLOB 'price-listing:*' AND sent_at IS NULL ORDER BY name LIMIT 1),
    (SELECT name FROM listing_dispatch WHERE name GLOB 'psn-detail:*' AND sent_at IS NULL ORDER BY name LIMIT 1)
  ) AS name
`;

export function queueListingDispatch(queue: Queue) {
  return queue.send({ kind: LISTING_DISPATCH }, { delaySeconds: DISPATCH_SECONDS });
}

export function stagePsnDetails(
  db: D1Database,
  listing: string,
  message: PriceListingMessage,
  at: number,
) {
  // Keep each batch at one priority, including when a cap splits it again.
  return db
    .prepare(`
    INSERT INTO listing_dispatch (name, payload, created_at)
    SELECT 'psn-detail:' || ?4 || ':' || name || ':' || group_concat(detail.value ->> '$.key' ORDER BY detail.key),
      json_object('region', ?2, 'sweepAt', ?4, 'details', json_group_array(json(detail.value) ORDER BY detail.key)), ?3
    FROM listing_dispatch, json_each(payload, '$.details') AS detail
    WHERE name = ?1 AND sent_at IS NULL
    GROUP BY CAST(detail.key / ?5 AS INTEGER), detail.value ->> '$.psnSale'
    ON CONFLICT(name) DO NOTHING
  `)
    .bind(listing, message.region, at, message.sweepAt, PAGES_PER_BATCH);
}

export function stageListingPages(
  db: D1Database,
  listing: string,
  message: PriceListingMessage,
  at: number,
) {
  return db
    .prepare(`
    INSERT INTO listing_dispatch (name, payload, created_at)
    SELECT 'price-listing:' || ?4 || ':' || name || ':' || group_concat(page.value ->> '$.key' ORDER BY page.key),
      json_object('region', ?2, 'sweepAt', ?4, 'store', ?6, 'sweep', ?7,
        'pages', json_group_array(json(page.value) ORDER BY page.key)), ?3
    FROM listing_dispatch, json_each(payload, '$.next') AS page
    WHERE name = ?1 AND sent_at IS NULL AND json_array_length(payload, '$.next') > ?8
    GROUP BY CAST(page.key / ?5 AS INTEGER)
    ON CONFLICT(name) DO NOTHING
  `)
    .bind(
      listing,
      message.region,
      at,
      message.sweepAt,
      PAGES_PER_BATCH,
      message.store,
      message.sweep,
      IMMEDIATE_FOLLOWUP_LIMIT,
    );
}

export async function wakeListingDispatch(env: WorkerEnv, now: number): Promise<void> {
  const recoveringMore = await recoverOutstandingPsnReads(env.DB, now);
  await env.DB.prepare(`DELETE FROM listing_dispatch WHERE ${STAGED} AND sent_at < ?1`)
    .bind(now - 2 * DAY_MS)
    .run();
  if (recoveringMore || (await env.DB.prepare(FIRST_PENDING).first<string>("name")) !== null) {
    await queueListingDispatch(env.REFRESH_QUEUE);
  }
  await prunePsnReads(env.DB, now);
}

interface StagedBatch {
  name: string;
  payload: string;
  created_at: number;
}

export async function dispatchListings(
  env: WorkerEnv,
  now: number,
): Promise<{ sent: number; waitedMs?: number }> {
  if (!(await acquireLease(env.DB, LEASE, now, DISPATCH_SECONDS * 1000))) return { sent: 0 };
  const recoveringMore = await recoverOutstandingPsnReads(env.DB, now);
  const first = await env.DB.prepare(
    `SELECT name, payload, created_at FROM listing_dispatch WHERE name = (${FIRST_PENDING})`,
  ).first<StagedBatch>();
  if (first === null) {
    if (recoveringMore) await queueListingDispatch(env.REFRESH_QUEUE);
    return { sent: 0 };
  }
  if (first.name.startsWith("psn-detail:")) {
    await drainPendingPsnRefunds(env.DB, now);
    if ((await getCanaryState(env.DB, "psn"))?.enabled_at == null) {
      if (recoveringMore) await queueListingDispatch(env.REFRESH_QUEUE);
      return { sent: 0 };
    }
    const cap = psnDetailDailyCap(env);
    if (cap !== null || (await hasPsnLedger(env.DB))) {
      const { more, ...outcome } = await dispatchWithinCap(env.DB, now, cap, async (messages) => {
        // Keep a byte-limited tail pending in the same transaction as the cap overflow.
        const [batch] = queueBatches(messages);
        await sendListingMessages(env.REFRESH_QUEUE, batch);
        return batch.length;
      });
      if (more || recoveringMore) await queueListingDispatch(env.REFRESH_QUEUE);
      return outcome;
    }
  }
  const payload = JSON.parse(first.payload) as { region: string; sweepAt: number } & (
    | { pages: PlanEntry[]; store: string; sweep: SweepKind }
    | { details: PlanEntry[] }
  );
  const { region, sweepAt } = payload;
  const messages =
    "pages" in payload
      ? payload.pages.map((entry): PriceListingMessage => ({
          kind: "price.listing",
          store: payload.store,
          region,
          sweep: payload.sweep,
          sweepAt,
          entry,
          first: false,
        }))
      : payload.details.map((entry): PriceDetailMessage => ({
          kind: "price.detail",
          store: "psn",
          region,
          sweepAt,
          entry,
        }));
  await sendListingMessages(env.REFRESH_QUEUE, messages, async (count) => {
    if (count === messages.length) return;
    const remaining =
      "pages" in payload
        ? { ...payload, pages: payload.pages.slice(count) }
        : { ...payload, details: payload.details.slice(count) };
    await env.DB.prepare(
      "UPDATE listing_dispatch SET payload = ?2 WHERE name = ?1 AND sent_at IS NULL",
    )
      .bind(first.name, JSON.stringify(remaining))
      .run();
  });
  await env.DB.prepare("UPDATE listing_dispatch SET sent_at = ?2 WHERE name = ?1")
    .bind(first.name, now)
    .run();
  await queueListingDispatch(env.REFRESH_QUEUE);
  return { sent: messages.length, waitedMs: Math.max(0, now - first.created_at) };
}

/** Cloudflare Queues takes at most 100 messages and 256 KB per sendBatch. */
const QUEUE_SEND_BATCH = 100;
const QUEUE_SEND_BYTES = 200_000;

export function queueBatches<T extends object>(bodies: readonly T[]): T[][] {
  const encoder = new TextEncoder();
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const body of bodies) {
    const size = encoder.encode(JSON.stringify(body)).byteLength;
    if (batch.length > 0 && (batch.length >= QUEUE_SEND_BATCH || bytes + size > QUEUE_SEND_BYTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(body);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export async function sendListingMessages(
  queue: Queue,
  bodies: readonly (PriceListingMessage | PriceDetailMessage)[],
  checkpoint?: (count: number) => Promise<void>,
): Promise<void> {
  let sent = 0;
  for (const batch of queueBatches(bodies)) {
    await queue.sendBatch(
      batch.map((body) => ({
        body,
        contentType: "json",
      })),
    );
    sent += batch.length;
    await checkpoint?.(sent);
  }
}
