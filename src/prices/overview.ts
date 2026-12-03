import type { WorkerEnv } from "../env";
import { ADAPTERS } from "./engine";
import type { CanaryState } from "./listing";

const iso = (epochMs: number | null | undefined): string | null =>
  epochMs === null || epochMs === undefined ? null : new Date(epochMs).toISOString();

interface CheckSummary {
  store: string;
  last_checked_at: number | null;
  last_success_at: number | null;
}

/**
 * GET /v1/health is public and uncached, and the price_check summary reads every refresh unit
 * (about 770 rows for Steam alone). Each isolate reuses one summary for this long, so polling
 * cannot multiply D1 reads.
 */
export const PRICE_HEALTH_TTL_MS = 60_000;
let cached: { at: number; value: Record<string, unknown> } | null = null;

/**
 * priceHealth reused by every request of this isolate for PRICE_HEALTH_TTL_MS. Only a resolved
 * summary is kept: a Worker must not await another request's I/O, so concurrent misses each read.
 */
export async function cachedPriceHealth(env: Pick<WorkerEnv, "DB">, now: number): Promise<Record<string, unknown>> {
  if (cached !== null && now >= cached.at && now - cached.at < PRICE_HEALTH_TTL_MS) {
    return cached.value;
  }
  const value = await priceHealth(env, now);
  cached = { at: now, value };
  return value;
}

interface HealthRow {
  store: string;
  state: "ok" | "blocked";
  blocked_until: number | null;
}

/**
 * Public price-route health for GET /v1/health, per store: when a refresh unit last succeeded,
 * the live canary and its ship gate (6 passing runs in a row), and block back-off. Times and states only, no prices
 * or failure text. Reads price_check (one row per store, region and refresh unit) and the
 * one-row-per-store canary and health tables; GET /v1/health goes through cachedPriceHealth.
 */
export async function priceHealth(env: Pick<WorkerEnv, "DB">, now: number) {
  const [checks, canaries, health] = await env.DB.batch([
    env.DB.prepare(
      "SELECT store, MAX(checked_at) AS last_checked_at, MAX(last_success_at) AS last_success_at FROM price_check GROUP BY store",
    ),
    env.DB.prepare("SELECT * FROM store_canary"),
    env.DB.prepare("SELECT store, state, blocked_until FROM store_health"),
  ]);
  const checkBy = new Map((checks.results as CheckSummary[]).map((row) => [row.store, row]));
  const canaryBy = new Map((canaries.results as CanaryState[]).map((row) => [row.store, row]));
  const healthBy = new Map((health.results as HealthRow[]).map((row) => [row.store, row]));

  return Object.fromEntries(
    Object.values(ADAPTERS).map((adapter) => {
      const check = checkBy.get(adapter.store);
      const canary = canaryBy.get(adapter.store);
      const block = healthBy.get(adapter.store);
      const blocked = block?.state === "blocked" && (block.blocked_until ?? 0) > now;
      return [
        adapter.store,
        {
          route: adapter.route,
          fetch_step: adapter.fetchStep,
          state: blocked ? "blocked" : "ok",
          ...(blocked ? { blocked_until: iso(block?.blocked_until) } : {}),
          last_checked_at: iso(check?.last_checked_at),
          last_success_at: iso(check?.last_success_at),
          canary:
            adapter.canary === undefined
              ? null
              : {
                  status: canary === undefined ? "pending" : canary.last_pass_at === canary.last_run_at ? "passing" : "failing",
                  last_run_at: iso(canary?.last_run_at),
                  last_pass_at: iso(canary?.last_pass_at),
                  streak_started_at: iso(canary?.streak_started_at),
                  streak_runs: canary?.streak_runs ?? 0,
                  gate_opened_at: iso(canary?.enabled_at),
                },
        },
      ];
    }),
  );
}
