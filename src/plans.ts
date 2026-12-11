export type PlanId = "free" | "starter" | "pro" | "business" | "internal";
export type Entitlement =
  | "display"
  | "bulk_exports"
  | "historical_lows"
  | "regional_availability"
  | "product_relationships"
  | "system_requirements"
  | "global_trends"
  | "age_ratings"
  | "news_read";

export interface Plan {
  id: PlanId;
  name: string;
  requestsPerMinute: number;
  monthlyQuota: number;
  purchasable: boolean;
  priceHistoryDays: number | null;
  entitlements: readonly Entitlement[];
}

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: {
    id: "free",
    name: "Free",
    requestsPerMinute: 60,
    monthlyQuota: 10_000,
    purchasable: false,
    priceHistoryDays: 7,
    entitlements: [],
  },
  starter: {
    id: "starter",
    name: "Starter",
    requestsPerMinute: 300,
    monthlyQuota: 250_000,
    purchasable: true,
    priceHistoryDays: 90,
    entitlements: [
      "historical_lows",
      "regional_availability",
      "product_relationships",
      "system_requirements",
      "global_trends",
      "age_ratings",
      "news_read",
    ],
  },
  pro: {
    id: "pro",
    name: "Pro",
    requestsPerMinute: 1_200,
    monthlyQuota: 2_000_000,
    purchasable: true,
    priceHistoryDays: 365,
    entitlements: [
      "bulk_exports",
      "historical_lows",
      "regional_availability",
      "product_relationships",
      "system_requirements",
      "global_trends",
      "age_ratings",
      "news_read",
    ],
  },
  business: {
    id: "business",
    name: "Business",
    requestsPerMinute: 3_000,
    monthlyQuota: 10_000_000,
    purchasable: true,
    priceHistoryDays: null,
    entitlements: [
      "bulk_exports",
      "historical_lows",
      "regional_availability",
      "product_relationships",
      "system_requirements",
      "global_trends",
      "age_ratings",
      "news_read",
    ],
  },
  internal: {
    id: "internal",
    name: "Internal",
    requestsPerMinute: 3_000,
    monthlyQuota: 10_000_000,
    purchasable: false,
    priceHistoryDays: null,
    entitlements: [
      "display",
      "historical_lows",
      "regional_availability",
      "product_relationships",
      "global_trends",
      "age_ratings",
    ],
  },
};

export function publicPlans() {
  return Object.values(PLANS)
    .filter((plan) => plan.id !== "internal")
    .map((plan) => ({
      id: plan.id,
      name: plan.name,
      requestsPerMinute: plan.requestsPerMinute,
      monthlyQuota: plan.monthlyQuota,
      purchasable: plan.purchasable,
      bulkExports: plan.entitlements.includes("bulk_exports"),
      priceHistoryDays: plan.priceHistoryDays,
      historicalLows: plan.entitlements.includes("historical_lows"),
      regionalAvailability: plan.entitlements.includes("regional_availability"),
      systemRequirements: plan.entitlements.includes("system_requirements"),
      ageRatings: plan.entitlements.includes("age_ratings"),
    }));
}

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && Object.hasOwn(PLANS, value);
}

export interface Limits {
  requestsPerMinute: number;
  monthlyQuota: number;
}

export function limitsFor(plan: PlanId): Limits {
  const { requestsPerMinute, monthlyQuota } = PLANS[plan];
  return { requestsPerMinute, monthlyQuota };
}
