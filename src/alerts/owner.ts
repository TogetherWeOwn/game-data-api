/** A rotated key in its grace period manages the rules of the key `k` that replaced it. */
export const RULE_OWNER = "COALESCE(k.rotated_to, k.id)";

export function ruleOwnerOf(keyId: string): string {
  return `(SELECT ${RULE_OWNER} FROM api_keys k WHERE k.id = ${keyId})`;
}

/** Runs in the batch that inserts the replacement key, and does nothing if that insert did not happen. */
export function moveRules(db: D1Database, from: string, to: string): D1PreparedStatement[] {
  return [
    "price_alerts",
    "price_alert_deliveries",
    "price_alert_usage",
    "news_webhook_subscriptions",
  ].map((table) =>
    db
      .prepare(
        `UPDATE ${table} SET key_id = ?2
         WHERE key_id = ?1 AND EXISTS (SELECT 1 FROM api_keys WHERE id = ?2)`,
      )
      .bind(from, to),
  );
}
