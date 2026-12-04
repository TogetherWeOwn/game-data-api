import type { WorkerEnv } from "../env";

export const ALERT_DRAIN = "price.alert.drain";
export const ALERT_DELIVER = "price.alert.deliver";
export const DAY_MS = 86_400_000;

/** Isolated test-site configs created before the dedicated queue use their own refresh queue. */
export function alertQueue(env: WorkerEnv): Queue {
  return env.PRICE_ALERT_QUEUE ?? env.REFRESH_QUEUE;
}

export function priceDropAt(db: D1Database, store: string, region: string, observedAt: number): D1PreparedStatement {
  return db.prepare("SELECT 1 FROM price_alert_drops WHERE store = ? AND region = ? AND observed_at = ? LIMIT 1")
    .bind(store, region, observedAt);
}

export async function notifyPriceDrop(env: WorkerEnv): Promise<void> {
  try {
    await alertQueue(env).send({ kind: ALERT_DRAIN });
  } catch {
    // The price already committed. The scheduler retries outbox entries if this wake fails.
    console.warn({ event: "price_alert_outbox_wake_failed" });
  }
}

export async function schedulePriceAlerts(env: WorkerEnv, now: number): Promise<void> {
  const [work] = await env.DB.batch([
    env.DB.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM price_alert_drops)
      OR EXISTS (SELECT 1 FROM price_alert_deliveries WHERE state = 'pending' AND dispatch_at <= ?)`).bind(now),
    env.DB.prepare(`DELETE FROM price_alert_deliveries WHERE sequence IN (
      SELECT sequence FROM price_alert_deliveries WHERE observed_at < ? ORDER BY observed_at LIMIT 1000
    )`).bind(now - 30 * DAY_MS),
    env.DB.prepare("DELETE FROM price_alert_usage WHERE day < ?").bind(Math.floor(now / DAY_MS) - 1),
  ]);
  if (work.results.length > 0) await alertQueue(env).send({ kind: ALERT_DRAIN });
}
