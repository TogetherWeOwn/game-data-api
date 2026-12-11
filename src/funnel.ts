import type { Principal } from "./auth";
import { json } from "./http";
import type { BaseContext, Route } from "./routes";
import {
  OPENING_END,
  OPENING_START,
  WINTER_SALE_OPENING,
  WINTER_SALE_SIGNUP_SOURCE,
} from "./signup-source";

const DATA_ROUTE = /^\/v1\/(prices|games|deals|ranks|charts)(\/|$)/;
const MAX_CACHED_ACCOUNTS = 10_000;
const activations = new WeakMap<D1Database, Map<string, true>>();

export function trackFirstCall(
  c: BaseContext,
  principal: Principal,
  path: string,
  response: Response,
): void {
  if (!principal.activationPending || !response.ok || !DATA_ROUTE.test(path)) return;
  const { DB } = c.env;
  let accounts = activations.get(DB);
  if (!accounts) activations.set(DB, (accounts = new Map()));
  const { accountId } = principal;
  if (accounts.has(accountId)) return;
  if (accounts.size >= MAX_CACHED_ACCOUNTS) accounts.delete(accounts.keys().next().value!);
  accounts.set(accountId, true);
  const cache = accounts;
  c.ctx.waitUntil(
    DB.prepare(
      "UPDATE accounts SET funnel_activated = 1 WHERE id = ? AND funnel_day IS NOT NULL AND funnel_activated = 0",
    )
      .bind(accountId)
      .run()
      .catch(() => {
        cache.delete(accountId);
        console.error({ code: "funnel_activation_failed" });
      }),
  );
}

interface Cohort {
  day: string;
  signupAttempts: number;
  keysIssued: number;
  firstCalls: number;
  paidPlans: number;
  activatedAndPaid: number;
}

const OPENING_SETTLED = OPENING_END + 60_000;

async function openingSignups(db: D1Database, now: number) {
  const row = await db
    .prepare(
      "SELECT tracking_started_at, attempts FROM sale_opening_signups WHERE starts_at = ? AND ends_at = ?",
    )
    .bind(OPENING_START, OPENING_END)
    .first<{ tracking_started_at: number | null; attempts: number }>();
  if (!row || row.tracking_started_at === null || row.tracking_started_at > OPENING_START) {
    return { ...WINTER_SALE_OPENING, status: "unavailable", signupAttempts: null } as const;
  }
  if (now < OPENING_SETTLED)
    return { ...WINTER_SALE_OPENING, status: "pending", signupAttempts: null } as const;
  return { ...WINTER_SALE_OPENING, status: "reported", signupAttempts: row.attempts } as const;
}

export async function signupFunnel(db: D1Database, now = Date.now()) {
  const { results } = await db
    .prepare(
      `SELECT d.day, d.signup_attempts AS signupAttempts, count(a.funnel_day) AS keysIssued,
         coalesce(sum(a.funnel_activated), 0) AS firstCalls, coalesce(sum(a.funnel_paid), 0) AS paidPlans,
         coalesce(sum(a.funnel_activated * a.funnel_paid), 0) AS activatedAndPaid,
         CAST(julianday(date('now')) - julianday(d.day) AS INTEGER) AS ageDays,
         d.winter_sale_attempts AS saleAttempts,
         count(*) FILTER (WHERE a.funnel_source = ?1) AS saleKeys,
         count(*) FILTER (WHERE a.funnel_source = ?1 AND EXISTS (
           SELECT 1 FROM checkout_sessions s WHERE s.account_id = a.id
         )) AS saleCheckoutReached,
         coalesce(sum(a.funnel_activated) FILTER (WHERE a.funnel_source = ?1), 0) AS saleCalls,
         coalesce(sum(a.funnel_paid) FILTER (WHERE a.funnel_source = ?1), 0) AS salePaid,
         coalesce(sum(a.funnel_activated * a.funnel_paid) FILTER (WHERE a.funnel_source = ?1), 0) AS saleActivatedAndPaid
       FROM signup_funnel_days d LEFT JOIN accounts a ON a.funnel_day = d.day
       WHERE d.day >= date('now', '-89 days') GROUP BY d.day ORDER BY d.day DESC`,
    )
    .bind(WINTER_SALE_SIGNUP_SOURCE)
    .all<
      Cohort & {
        ageDays: number;
        saleAttempts: number;
        saleKeys: number;
        saleCheckoutReached: number;
        saleCalls: number;
        salePaid: number;
        saleActivatedAndPaid: number;
      }
    >();
  const upgrades = await db
    .prepare(
      `SELECT period, plan, threshold, count(*) AS nudgesShown, count(checkout_ref) AS checkoutStarted, sum(paid) AS paid
       FROM quota_upgrade_funnel WHERE period >= strftime('%Y-%m', 'now', '-89 days')
       GROUP BY period, plan, threshold ORDER BY period DESC, plan, threshold`,
    )
    .all<{
      period: string;
      plan: string;
      threshold: number;
      nudgesShown: number;
      checkoutStarted: number;
      paid: number;
    }>();
  const listings = await db
    .prepare(
      `SELECT d.source, d.signupAttempts, count(a.id) AS keysIssued,
         coalesce(sum(a.funnel_activated), 0) AS firstCalls,
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM checkout_sessions s WHERE s.account_id = a.id)) AS checkoutReached,
         coalesce(sum(a.funnel_paid), 0) AS paidPlans
       FROM (SELECT source, sum(attempts) AS signupAttempts FROM signup_listing_days
             WHERE day >= date('now', '-89 days') GROUP BY source) d
       LEFT JOIN accounts a ON a.listing_source = d.source AND a.funnel_day >= date('now', '-89 days')
       GROUP BY d.source ORDER BY d.source`,
    )
    .all<{
      source: string;
      signupAttempts: number;
      keysIssued: number;
      firstCalls: number;
      checkoutReached: number;
      paidPlans: number;
    }>();
  const data: Cohort[] = [];
  const saleDays = [];
  for (const {
    ageDays,
    saleAttempts,
    saleKeys,
    saleCheckoutReached,
    saleCalls,
    salePaid,
    saleActivatedAndPaid,
    ...day
  } of results) {
    data.push(day);
    if (saleAttempts === 0) continue;
    saleDays.push({
      day: day.day,
      ageDays,
      signupAttempts: saleAttempts,
      keysIssued: saleKeys,
      checkoutReached: saleCheckoutReached,
      firstCalls: saleCalls,
      paidPlans: salePaid,
      activatedAndPaid: saleActivatedAndPaid,
      keyIssuanceRate: saleKeys / saleAttempts,
      ...(saleKeys > 0
        ? { activationRate: saleCalls / saleKeys, paidConversionRate: salePaid / saleKeys }
        : {}),
    });
  }
  return {
    windowDays: 90,
    cohort: "signup link creation day (UTC)",
    data,
    saleSignupCohort: {
      source: WINTER_SALE_SIGNUP_SOURCE,
      data: saleDays,
      openingHours: await openingSignups(db, now),
    },
    listingSignups: listings.results,
    quotaUpgrades: upgrades.results,
  };
}

export const funnelRoute: Route = {
  method: "GET",
  pattern: "/v1/admin/funnel",
  auth: "admin",
  handler: async (c) => json(await signupFunnel(c.env.DB)),
};
