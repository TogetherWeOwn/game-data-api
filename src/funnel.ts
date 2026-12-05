import type { Principal } from "./auth";
import { json } from "./http";
import type { BaseContext, Route } from "./routes";

const DATA_ROUTE = /^\/v1\/(prices|games|deals|ranks|charts)(\/|$)/;
const MAX_CACHED_ACCOUNTS = 10_000;
const activations = new WeakMap<D1Database, Map<string, true>>();

/** Deduplicate within an isolate and conditionally write once across isolates and keys. */
export function trackFirstCall(c: BaseContext, principal: Principal, path: string, response: Response): void {
  if (!principal.activationPending || !response.ok || !DATA_ROUTE.test(path)) return;
  const { DB } = c.env;
  let accounts = activations.get(DB);
  if (!accounts) activations.set(DB, accounts = new Map());
  const { accountId } = principal;
  if (accounts.has(accountId)) return;
  if (accounts.size >= MAX_CACHED_ACCOUNTS) accounts.delete(accounts.keys().next().value!);
  accounts.set(accountId, true);
  const cache = accounts;
  c.ctx.waitUntil(DB.prepare(
    "UPDATE accounts SET funnel_activated = 1 WHERE id = ? AND funnel_day IS NOT NULL AND funnel_activated = 0",
  ).bind(accountId).run().catch(() => {
    cache.delete(accountId);
    console.error({ code: "funnel_activation_failed" });
  }));
}

interface Cohort {
  day: string;
  signupAttempts: number;
  keysIssued: number;
  firstCalls: number;
  paidPlans: number;
  activatedAndPaid: number;
}

export async function signupFunnel(db: D1Database) {
  const { results } = await db.prepare(
    `SELECT d.day, d.signup_attempts AS signupAttempts, count(a.funnel_day) AS keysIssued,
         coalesce(sum(a.funnel_activated), 0) AS firstCalls, coalesce(sum(a.funnel_paid), 0) AS paidPlans,
         coalesce(sum(a.funnel_activated * a.funnel_paid), 0) AS activatedAndPaid
       FROM signup_funnel_days d LEFT JOIN accounts a ON a.funnel_day = d.day
       WHERE d.day >= date('now', '-89 days') GROUP BY d.day ORDER BY d.day DESC`,
  ).all<Cohort>();
  const upgrades = await db.prepare(
    `SELECT period, plan, threshold, count(*) AS nudgesShown, count(checkout_ref) AS checkoutStarted, sum(paid) AS paid
       FROM quota_upgrade_funnel WHERE period >= strftime('%Y-%m', 'now', '-89 days')
       GROUP BY period, plan, threshold ORDER BY period DESC, plan, threshold`,
  ).all<{ period: string; plan: string; threshold: number; nudgesShown: number; checkoutStarted: number; paid: number }>();
  return { windowDays: 90, cohort: "signup link creation day (UTC)", data: results, quotaUpgrades: upgrades.results };
}

export const funnelRoute: Route = {
  method: "GET",
  pattern: "/v1/admin/funnel",
  auth: "admin",
  handler: async (c) => json(await signupFunnel(c.env.DB)),
};
