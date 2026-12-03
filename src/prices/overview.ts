import type { WorkerEnv } from "../env";
import { ADAPTERS } from "./engine";
import type { CanaryState } from "./listing";

const iso = (epochMs: number | null | undefined): string | null =>
  epochMs === null || epochMs === undefined ? null : new Date(epochMs).toISOString();

interface CheckSummary {
  store: string;
  last_checked_at: number | null;
  last_success_at: number | null;
  units: number;
}

interface HealthRow {
  store: string;
  state: "ok" | "blocked";
  blocked_until: number | null;
}

/**
 * Public price-route health for GET /v1/health, per store: when a refresh unit last succeeded,
 * the live canary and its 24 h ship gate, and block back-off. Times and states only, no prices
 * or failure text. Reads price_check (one row per store, region and refresh unit) and the
 * one-row-per-store canary and health tables.
 */
export async function priceHealth(env: Pick<WorkerEnv, "DB">, now: number) {
  const [checks, canaries, health] = await env.DB.batch([
    env.DB.prepare(
      `SELECT store, MAX(checked_at) AS last_checked_at, MAX(last_success_at) AS last_success_at, COUNT(*) AS units
         FROM price_check GROUP BY store`,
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
          refresh_units: check?.units ?? 0,
          canary:
            adapter.canary === undefined
              ? null
              : {
                  status: canary === undefined ? "pending" : canary.last_pass_at === canary.last_run_at ? "passing" : "failing",
                  last_run_at: iso(canary?.last_run_at),
                  last_pass_at: iso(canary?.last_pass_at),
                  streak_started_at: iso(canary?.streak_started_at),
                  gate_opened_at: iso(canary?.enabled_at),
                },
        },
      ];
    }),
  );
}
