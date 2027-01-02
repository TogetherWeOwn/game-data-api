import type { WorkerEnv } from "../env";
import { HOUR_MS } from "./engine";
import { getStoreHealth, isBackingOff } from "./health";
import { acquireLease } from "./lease";
import type { PriceListingMessage, StoreAdapter } from "./types";

/** The copy queued for a page that arrived during a back-off. Any other delivery is ordinary work. */
type HeldListingMessage = PriceListingMessage & { held: true };

export const isHeldPage = (message: { kind: string }): message is HeldListingMessage =>
  message.kind === "price.listing" && (message as Partial<HeldListingMessage>).held === true;

const MAX_QUEUE_DELAY_SECONDS = 12 * 60 * 60;
/** Scheduled gap between the first held page and the others: three request timeouts. Queues does not promise order. */
const PROBE_LEAD_MS = 60_000;
const REFUSED_MS = HOUR_MS;

const refusedLease = (store: string) => `held-page-refused:${store}`;

/**
 * Queue a marked copy before the original is acked. Return its delay in seconds, or null to leave it to the next sweep.
 * Only one copy is due at back-off expiry. The others keep their arrival spacing.
 */
export async function holdPage(
  env: WorkerEnv,
  adapter: StoreAdapter,
  message: PriceListingMessage,
  now: number | (() => number),
): Promise<number | null> {
  const readNow = typeof now === "function" ? now : () => now;
  if (adapter.mode !== "listing") return null;
  const everyMs = message.sweep === "full" ? adapter.sweepEveryMs : adapter.hotSweepEveryMs;
  if (everyMs === undefined) return null;
  const slotEndsAt = (Math.floor(message.sweepAt / everyMs) + 1) * everyMs;
  if (readNow() >= slotEndsAt) return null;

  const send = async (dueAt: number) => {
    const at = readNow();
    const delaySeconds = Math.min(
      MAX_QUEUE_DELAY_SECONDS,
      Math.max(0, Math.ceil((dueAt - at) / 1000)),
    );
    if (at + delaySeconds * 1000 >= slotEndsAt) return null;
    const copy: HeldListingMessage = { ...message, held: true };
    await env.REFRESH_QUEUE.send(copy, { contentType: "json", delaySeconds });
    return delaySeconds;
  };
  const health = await getStoreHealth(env.DB, adapter.store);
  const afterHealth = readNow();
  if (afterHealth >= slotEndsAt) return null;
  if (health?.blocked_until == null || !isBackingOff(health, afterHealth)) return send(afterHealth);
  const release = afterHealth + (health.blocked_until - health.updated_at) + PROBE_LEAD_MS;
  if (release >= slotEndsAt) return null;

  const wait = health.blocked_until - afterHealth;
  const lease = `held-page:${adapter.store}`;
  if (!(await acquireLease(env.DB, lease, afterHealth, wait))) return send(release);
  try {
    return await send(health.blocked_until);
  } catch (error) {
    // A slow failure must not release a later back-off's reservation.
    await env.DB.prepare("DELETE FROM job_lease WHERE name = ?1 AND leased_until = ?2")
      .bind(lease, health.blocked_until)
      .run();
    throw error;
  }
}

/**
 * Stops the store's other held pages for an hour. The store's back-off is left alone: a held page is an extra request,
 * and any pause or step it added could skip a canary or a sweep that would otherwise have run.
 */
export async function recordHeldRefusal(
  db: D1Database,
  store: string,
  signal: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)
       ON CONFLICT (name) DO UPDATE SET leased_until = ?2 WHERE job_lease.leased_until < ?2`,
    )
    .bind(refusedLease(store), now + REFUSED_MS)
    .run();
  console.warn({ event: "held_page_refused", store, signal, at: new Date(now).toISOString() });
}

export async function heldPagesRefused(
  db: D1Database,
  store: string,
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS refused FROM job_lease WHERE name = ?1 AND leased_until > ?2")
    .bind(refusedLease(store), now)
    .first();
  return row !== null;
}
