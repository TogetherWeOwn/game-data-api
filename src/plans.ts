/**
 * Plan catalog. Limits live in code so every Worker and the limiter agree without a
 * database read. Prices live in Stripe and are set by Finance; this file
 * never holds an amount.
 */

export type PlanId = "free" | "starter" | "pro" | "business" | "internal";
export type Entitlement = "display" | "bulk_exports" | "historical_lows" | "regional_availability" | "product_relationships" | "system_requirements" | "global_trends" | "news_read";

export interface Plan {
  id: PlanId;
  name: string;
  /** Requests per key per minute (fixed one-minute window). */
  requestsPerMinute: number;
  /** Requests per account per calendar month (UTC). */
  monthlyQuota: number;
  /** Self-serve through Stripe Checkout. */
  purchasable: boolean;
  /** Days of recorded price changes visible in REST and MCP. Null means all stored history. */
  priceHistoryDays: number | null;
  entitlements: readonly Entitlement[];
}

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: { id: "free", name: "Free", requestsPerMinute: 60, monthlyQuota: 10_000, purchasable: false, priceHistoryDays: 7, entitlements: [] },
  starter: { id: "starter", name: "Starter", requestsPerMinute: 300, monthlyQuota: 250_000, purchasable: true, priceHistoryDays: 90, entitlements: ["historical_lows", "regional_availability", "product_relationships", "system_requirements", "global_trends", "news_read"] },
  pro: { id: "pro", name: "Pro", requestsPerMinute: 1_200, monthlyQuota: 2_000_000, purchasable: true, priceHistoryDays: 365, entitlements: ["bulk_exports", "historical_lows", "regional_availability", "product_relationships", "system_requirements", "global_trends", "news_read"] },
  business: { id: "business", name: "Business", requestsPerMinute: 3_000, monthlyQuota: 10_000_000, purchasable: true, priceHistoryDays: null, entitlements: ["bulk_exports", "historical_lows", "regional_availability", "product_relationships", "system_requirements", "global_trends", "news_read"] },
  // TWO web's own account. Metered like any client.
  internal: { id: "internal", name: "Internal", requestsPerMinute: 3_000, monthlyQuota: 10_000_000, purchasable: false, priceHistoryDays: null, entitlements: ["display", "historical_lows", "regional_availability", "product_relationships", "global_trends"] },
};

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && Object.hasOwn(PLANS, value);
}

/** The limits the limiter enforces. Tests can pass custom limits through the same shape. */
export interface Limits {
  requestsPerMinute: number;
  monthlyQuota: number;
}

export function limitsFor(plan: PlanId): Limits {
  const { requestsPerMinute, monthlyQuota } = PLANS[plan];
  return { requestsPerMinute, monthlyQuota };
}
