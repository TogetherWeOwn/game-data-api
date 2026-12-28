import { HOUR_MS } from "./engine";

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

/**
 * `seen` is the health row this read checked before it called the store. If another read has recorded a block since,
 * both met the same outage, so this one leaves the back-off as it is. Without `seen`, every block raises it.
 */
export async function recordBlock(
  db: D1Database,
  store: string,
  signal: string,
  now: number,
  step = "direct",
  seen?: StoreHealth | null,
): Promise<void> {
  const [first, second, third] = BLOCK_BACKOFF_MS;
  const seenBlock = seen?.state === "blocked" ? seen.updated_at : null;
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
         AND (?8 = 0 OR store_health.state != 'blocked' OR store_health.updated_at = ?7)
       RETURNING consecutive_blocks, blocked_until`,
    )
    .bind(store, now, signal, first, second, third, seenBlock, seen === undefined ? 0 : 1)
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

export async function recordRecovery(
  db: D1Database,
  health: StoreHealth | null,
  now: number,
): Promise<void> {
  if (health?.state !== "blocked") {
    return;
  }
  const result = await db
    .prepare(
      `UPDATE store_health SET state = 'ok', consecutive_blocks = 0, blocked_until = NULL, updated_at = ?2
       WHERE store = ?1 AND state = 'blocked' AND updated_at = ?3`,
    )
    .bind(health.store, now, health.updated_at)
    .run();
  if (result.meta.changes > 0) {
    console.log({ event: "store_recovered", store: health.store });
  }
}
