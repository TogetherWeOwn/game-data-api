import { HOUR_MS } from "./engine";
import { getStoreHealth, isBackingOff } from "./health";
import { acquireLease } from "./lease";
import type { PriceListingMessage, StoreAdapter } from "./types";

/** The copy queued for a page that arrived during a back-off. Any other delivery is ordinary work. */
export type HeldListingMessage = PriceListingMessage & { held: true };

export const isHeldPage = (message: { kind: string }): message is HeldListingMessage =>
  message.kind === "price.listing" && (message as Partial<HeldListingMessage>).held === true;

/** Scheduled gap between the first held page and the others: three request timeouts. Queues does not promise order. */
const PROBE_LEAD_MS = 60_000;
const REFUSED_MS = HOUR_MS;

const refusedLease = (store: string) => `held-page-refused:${store}`;

/**
 * How long to hold a listing page that arrived while its store backs off, or null to leave it to the next sweep.
 *
 * One held page is due when the back-off ends. The others are due the length of the back-off after their own arrival, so
 * a burst is not released at once. Queues can still deliver late, together or out of order. That can send the store more
 * than one held page during an outage, but it cannot change the store's back-off. No page is due after its own sweep's
 * slot ends.
 */
export async function heldPageDelay(
  db: D1Database,
  adapter: StoreAdapter,
  message: PriceListingMessage,
  now: number,
): Promise<number | null> {
  if (adapter.mode !== "listing") return null;
  const everyMs = message.sweep === "full" ? adapter.sweepEveryMs : adapter.hotSweepEveryMs;
  if (everyMs === undefined) return null;
  const health = await getStoreHealth(db, adapter.store);
  if (health?.blocked_until == null || !isBackingOff(health, now)) return 0;
  const release = now + (health.blocked_until - health.updated_at) + PROBE_LEAD_MS;
  if (release >= (Math.floor(message.sweepAt / everyMs) + 1) * everyMs) return null;

  const wait = health.blocked_until - now;
  const first = await acquireLease(db, `held-page:${adapter.store}`, now, wait);
  return Math.ceil((first ? wait : release - now) / 1000);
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
  await acquireLease(db, refusedLease(store), now, REFUSED_MS);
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
