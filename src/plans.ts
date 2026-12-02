/**
 * Plan catalog. Limits live in code so every Worker and the limiter agree without a
 * database read. Prices live in Stripe (test mode only) and are set by Finance; this file
 * never holds an amount.
 */

export type PlanId = "free" | "starter" | "pro" | "business" | "internal";
export type Entitlement = "display";

export interface Plan {
  id: PlanId;
  name: string;
  /** Requests per key per minute (fixed one-minute window). */
  requestsPerMinute: number;
  /** Requests per account per calendar month (UTC). */
  monthlyQuota: number;
  /** Self-serve through Stripe Checkout. */
  purchasable: boolean;
  entitlements: readonly Entitlement[];
}

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: { id: "free", name: "Free", requestsPerMinute: 60, monthlyQuota: 10_000, purchasable: false, entitlements: [] },
  starter: { id: "starter", name: "Starter", requestsPerMinute: 300, monthlyQuota: 250_000, purchasable: true, entitlements: [] },
  pro: { id: "pro", name: "Pro", requestsPerMinute: 1_200, monthlyQuota: 2_000_000, purchasable: true, entitlements: [] },
  business: { id: "business", name: "Business", requestsPerMinute: 3_000, monthlyQuota: 10_000_000, purchasable: true, entitlements: [] },
  // TWO web's own account. Metered like any client; display rights for IGDB-derived fields.
  internal: { id: "internal", name: "Internal", requestsPerMinute: 3_000, monthlyQuota: 10_000_000, purchasable: false, entitlements: ["display"] },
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
