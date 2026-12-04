import type { PlanId } from "../plans";

export const PRICE_ALERT_LIMITS = {
  free: { subscriptions: 0, deliveriesPerDay: 0 },
  starter: { subscriptions: 5, deliveriesPerDay: 100 },
  pro: { subscriptions: 25, deliveriesPerDay: 500 },
  business: { subscriptions: 100, deliveriesPerDay: 2_000 },
  internal: { subscriptions: 0, deliveriesPerDay: 0 },
} satisfies Record<PlanId, { subscriptions: number; deliveriesPerDay: number }>;

/** `accounts.plan` is constrained by D1. Read it in write statements rather than trusting cached auth. */
export function alertLimitSql(field: "subscriptions" | "deliveriesPerDay"): string {
  const clauses = Object.entries(PRICE_ALERT_LIMITS).map(([plan, limits]) => `WHEN '${plan}' THEN ${limits[field]}`);
  return `CASE a.plan ${clauses.join(" ")} ELSE 0 END`;
}

export function currentAlertKey(at: string): string {
  return `k.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > ${at}) AND a.status = 'active'`;
}
