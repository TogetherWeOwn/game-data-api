import type { WorkerEnv } from "../env";
import { ADAPTERS, utcDay } from "./engine";
import { homeLineReadsToday } from "./home-line-usage";
import { priceHealth } from "./overview";

export async function operatorStoreStatus(env: Pick<WorkerEnv, "DB" | "DATA" | "GOG_US_HOT_PILOT_DAY">, now: number) {
  const day = utcDay(now);
  const [health, reads, daily] = await Promise.all([
    priceHealth(env, now),
    homeLineReadsToday(env.DATA, day),
    env.DB.prepare(
      `SELECT store, SUM(bookkeeping_batches) AS attempts, SUM(failures) AS failures
       FROM price_refresh_day WHERE day = ?1 AND region != 'seed' GROUP BY store`,
    ).bind(day).all<{ store: string; attempts: number; failures: number }>(),
  ]);
  const byStore = new Map(daily.results.map((row) => [row.store, row]));
  return {
    day,
    stores: Object.entries(health).map(([store, row]) => {
      const step = ADAPTERS[store].priceFetchStep ?? row.fetch_step;
      const attempts = byStore.get(store)?.attempts ?? 0;
      const failures = byStore.get(store)?.failures ?? 0;
      return {
        store,
        ...row,
        current_route: step === "direct" ? "direct" : "home_line",
        last_canary_pass_at: row.canary?.last_pass_at ?? null,
        home_line_reads_today: reads.get(store) ?? 0,
        refresh_attempts_today: attempts,
        refresh_success_rate_today: attempts === 0 ? null : (attempts - failures) / attempts,
      };
    }),
  };
}
