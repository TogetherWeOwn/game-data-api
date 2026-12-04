import { HOUR_MS } from "./engine";

/** Back-off after consecutive blocked reads: 15 min, then 1 h, then 6 h (pipeline §4). */
export const BLOCK_BACKOFF_MS = [15 * 60_000, HOUR_MS, 6 * HOUR_MS] as const;

export interface StoreHealth {
  store: string;
  state: "ok" | "blocked";
  consecutive_blocks: number;
  blocked_until: number | null;
  last_signal: string | null;
  updated_at: number;
}

export function storeHealthQuery(db: D1Database, store: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM store_health WHERE store = ?").bind(store);
}

export function getStoreHealth(db: D1Database, store: string): Promise<StoreHealth | null> {
  return storeHealthQuery(db, store).first<StoreHealth>();
}

export function isBackingOff(health: StoreHealth | null, now: number): boolean {
  return health?.state === "blocked" && health.blocked_until !== null && health.blocked_until > now;
}

export async function recordBlock(db: D1Database, store: string, signal: string, now: number, step = "direct"): Promise<void> {
  // One statement, so concurrent blocked reads each escalate the ladder instead of racing; an
  // observation older than the stored state (a delayed failure after a recovery) changes nothing.
  const [first, second, third] = BLOCK_BACKOFF_MS;
  const row = await db
    .prepare(
      `INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, last_signal, updated_at)
       VALUES (?1, 'blocked', 1, ?2 + ?4, ?3, ?2)
       ON CONFLICT (store) DO UPDATE SET
         consecutive_blocks = CASE WHEN store_health.state = 'blocked' THEN store_health.consecutive_blocks + 1 ELSE 1 END,
         blocked_until = ?2 + CASE
           WHEN store_health.state != 'blocked' THEN ?4
           WHEN store_health.consecutive_blocks = 1 THEN ?5
           ELSE ?6 END,
         state = 'blocked', last_signal = ?3, updated_at = ?2
       WHERE store_health.updated_at <= ?2
       RETURNING consecutive_blocks, blocked_until`,
    )
    .bind(store, now, signal, first, second, third)
    .first<{ consecutive_blocks: number; blocked_until: number }>();
  if (row === null) {
    return;
  }
  console.warn({
    event: "store_blocked",
    store,
    step,
    signal,
    at: new Date(now).toISOString(),
    consecutive: row.consecutive_blocks,
    backoffMs: row.blocked_until - now,
  });
}

/** A clean read ends a block. Written only on that transition, never on routine success. */
export async function recordRecovery(db: D1Database, health: StoreHealth | null, now: number): Promise<void> {
  if (health?.state !== "blocked") {
    return;
  }
  const result = await db
    .prepare(
      // Only the block this probe saw: a newer block recorded by another consumer stays.
      `UPDATE store_health SET state = 'ok', consecutive_blocks = 0, blocked_until = NULL, updated_at = ?2
       WHERE store = ?1 AND state = 'blocked' AND updated_at = ?3`,
    )
    .bind(health.store, now, health.updated_at)
    .run();
  if (result.meta.changes > 0) {
    console.log({ event: "store_recovered", store: health.store });
  }
}
