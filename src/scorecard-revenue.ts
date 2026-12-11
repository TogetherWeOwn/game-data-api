import { z } from "zod";
import { billingConfig, stripeHttp, stripeMode } from "./billing";
import type { WorkerEnv } from "./env";

export const PAID_PLANS = ["starter", "pro", "business"] as const;
type PaidPlan = (typeof PAID_PLANS)[number];

const priceId = /^price_[A-Za-z0-9_]{1,120}$/;
const MAX_PAGES_PER_PLAN = 15;
const PAGE_SIZE = 100;
const safeInteger = (min: number) => z.number().int().min(min).max(Number.MAX_SAFE_INTEGER);

const pageSchema = z.object({
  object: z.literal("list"),
  has_more: z.boolean(),
  data: z
    .array(
      z.object({
        id: z.string().regex(/^sub_[A-Za-z0-9_]{1,120}$/),
        livemode: z.boolean(),
        status: z.enum([
          "active",
          "past_due",
          "unpaid",
          "canceled",
          "trialing",
          "paused",
          "incomplete",
          "incomplete_expired",
        ]),
        currency: z.string(),
        pause_collection: z.object({}).nullish(),
        items: z.unknown(),
      }),
    )
    .max(PAGE_SIZE),
});

const itemsSchema = z.object({
  has_more: z.literal(false),
  data: z
    .array(
      z.object({
        quantity: z.unknown(),
        price: z.object({ id: z.string() }).passthrough(),
      }),
    )
    .min(1)
    .max(100),
});

const fixedPriceSchema = z.object({
  currency: z.literal("usd"),
  unit_amount: safeInteger(0),
  billing_scheme: z.literal("per_unit"),
  transform_quantity: z.null().optional(),
  recurring: z.object({
    interval: z.enum(["day", "week", "month", "year"]),
    interval_count: safeInteger(1),
    usage_type: z.literal("licensed"),
  }),
});

const periodsPerYear = { day: 365, week: 52, month: 12, year: 1 };
type Subscription = z.infer<typeof pageSchema>["data"][number];

function monthlyCents(sub: Subscription, id: string): number {
  if ((sub.status !== "active" && sub.status !== "past_due") || sub.pause_collection) return 0;
  if (sub.currency !== "usd") throw new Error("Unsupported subscription currency");
  const items = itemsSchema.parse(sub.items).data.filter((item) => item.price.id === id);
  if (!items.length) throw new Error("Subscription did not match its price filter");
  return items.reduce((sum, item) => {
    const price = fixedPriceSchema.parse(item.price);
    const quantity = safeInteger(1).parse(item.quantity);
    const { interval, interval_count: count } = price.recurring;
    return sum + (((price.unit_amount * quantity) / count) * periodsPerYear[interval]) / 12;
  }, 0);
}

async function scorecardPrices(db: D1Database, configured: Partial<Record<PaidPlan, string>>) {
  const { results: retired } = await db
    .prepare(
      "SELECT DISTINCT plan, price_id FROM checkout_sessions WHERE completed_at IS NOT NULL LIMIT ?",
    )
    .bind(PAID_PLANS.length * MAX_PAGES_PER_PLAN + 1)
    .all<{ plan: PaidPlan; price_id: string }>();
  const prices = new Map<string, PaidPlan>();
  for (const plan of PAID_PLANS) {
    const id = configured[plan];
    if (!id || !priceId.test(id) || prices.has(id))
      throw new Error("Invalid configured Stripe prices");
    prices.set(id, plan);
  }
  for (const { plan, price_id: id } of retired) {
    if (
      !PAID_PLANS.includes(plan) ||
      !priceId.test(id) ||
      (prices.has(id) && prices.get(id) !== plan)
    ) {
      throw new Error("Conflicting Stripe price history");
    }
    prices.set(id, plan);
  }
  return prices;
}

const unavailable = (reason: "configuration_missing" | "source_incomplete") => ({
  status: "unavailable" as const,
  reason,
  totalMrrUsdCents: null,
  byPlan: null,
});

export async function stripeRevenue(env: WorkerEnv) {
  const config = billingConfig(env);
  const mode = stripeMode(config);
  if (!mode || PAID_PLANS.some((plan) => !config.prices[plan]))
    return unavailable("configuration_missing");
  try {
    const prices = await scorecardPrices(env.DB, config.prices);
    const signal = AbortSignal.timeout(8_000);
    const headers = { Authorization: `Bearer ${config.secretKey}` };
    const byPlan = await Promise.all(
      PAID_PLANS.map(async (plan) => {
        let sum = 0;
        let pages = 0;
        for (const [price, owner] of prices) {
          if (owner !== plan) continue;
          const query = new URLSearchParams({ price, limit: String(PAGE_SIZE) });
          const seen = new Set<string>();
          for (;;) {
            if (++pages > MAX_PAGES_PER_PLAN) throw new Error("Subscription page budget exhausted");
            const response = await stripeHttp.fetch(
              `https://api.stripe.com/v1/subscriptions?${query}`,
              {
                headers,
                signal,
                redirect: "manual",
              },
            );
            if (!response.ok) {
              await response.body?.cancel();
              throw new Error("Stripe subscriptions unavailable");
            }
            const page = pageSchema.parse(await response.json());
            for (const sub of page.data) {
              if (sub.livemode !== (mode === "live") || seen.has(sub.id))
                throw new Error("Unexpected subscription");
              seen.add(sub.id);
              sum += monthlyCents(sub, price);
            }
            if (!page.has_more) break;
            const cursor = page.data.at(-1)?.id;
            if (!cursor) throw new Error("Missing subscription cursor");
            query.set("starting_after", cursor);
          }
        }
        return { plan, mrrUsdCents: Math.round(sum) };
      }),
    );
    const totalMrrUsdCents = byPlan.reduce((sum, plan) => sum + plan.mrrUsdCents, 0);
    if (!Number.isSafeInteger(totalMrrUsdCents)) throw new Error("Subscription total out of range");
    return {
      status: "available" as const,
      reason: null,
      basis: "gross_list" as const,
      totalMrrUsdCents,
      byPlan,
    };
  } catch {
    return unavailable("source_incomplete");
  }
}
