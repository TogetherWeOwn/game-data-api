// Build-cost replay for the Steam price export during a sale opening, on local D1 (Miniflare).
// `EXPORT_OPENING_REPLAY=on npx vitest run test/exports-sale-opening-replay.test.ts` builds the prices
// export over a fixture of tracked apps in six regions, 70% of them dropped at the opening, and prints
// the D1 rows one build reads. The refresh floors in src/exports/storage.ts come from these numbers.
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { priceRows } from "../src/exports/data";
import {
  SALE_OPENING_REFRESH_AGE, SALE_RAMP_END_MS, SALE_RAMP_REFRESH_AGE, SALE_START_REFRESH_AGE, SALE_START_WINDOW_MS,
} from "../src/exports/storage";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { OPENING_WINDOW_MS } from "../src/prices/opening";
import { migrate } from "./helpers";

beforeAll(migrate);

const OPENING = Date.parse("2026-12-17T18:00:00Z");
const BUILD_LEASE_MS = 16 * 60_000;

async function fixture(apps: number) {
  await env.DB.batch([
    ...["price_current", "game_price_snapshot", "game_external_ids", "games", "steam_export_regular_price_drops"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < ?1)
      INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata, merged_into)
      SELECT printf('g%08d', i), printf('g%08d', i), 'Game', 'game', 'igdb', '{}', NULL FROM n`).bind(apps - 1),
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < ?1)
      INSERT INTO game_external_ids (provider, external_id, game_id)
      SELECT 'steam', CAST(10000 + i * 7 AS TEXT), printf('g%08d', i) FROM n`).bind(apps - 1),
    // Full price before the opening, in every region.
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < ?1),
      r(region, currency) AS (VALUES ('us','USD'),('gb','GBP'),('de','EUR'),('jp','JPY'),('br','BRL'),('ca','CAD'))
      INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
        final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
      SELECT 'steam', CAST(10000 + i * 7 AS TEXT), region, ?2, 'priced', currency, 2000, 2000, 0, 'previous',
        'store_api', 'direct', 1, 'fixture' FROM n CROSS JOIN r`).bind(apps - 1, OPENING - 3 * DAY_MS),
    // 70% are on sale from the opening; the rest stay at full price.
    env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < ?1),
      r(region, currency) AS (VALUES ('us','USD'),('gb','GBP'),('de','EUR'),('jp','JPY'),('br','BRL'),('ca','CAD'))
      INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
        discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
      SELECT 'steam', CAST(10000 + i * 7 AS TEXT), region, 'priced', currency, 2000,
        CASE WHEN i % 10 < 7 THEN 1000 ELSE 2000 END, CASE WHEN i % 10 < 7 THEN 50 ELSE 0 END, 'state',
        CASE WHEN i % 10 < 7 THEN ?2 ELSE ?3 END, 'store_api', 'direct', 1, 'fixture', ?3
      FROM n CROSS JOIN r`).bind(apps - 1, OPENING + HOUR_MS, OPENING - 3 * DAY_MS),
  ]);
}

async function build(now: number) {
  const usage = { d1_rows_read: 0 };
  const started = performance.now();
  let rows = 0;
  for await (const row of priceRows(env.DB, now, usage)) rows += row ? 1 : 0;
  return { rows, d1_rows_read: usage.d1_rows_read, ms: Math.round(performance.now() - started) };
}

it.runIf(env.EXPORT_OPENING_REPLAY === "on")("prices export build cost at sale-opening scale", { timeout: 600_000 }, async () => {
  const report: Record<string, unknown> = {};
  for (const apps of [500, 2_000, 10_000]) {
    await fixture(apps);
    report[`${apps} apps x 6 regions`] = await build(OPENING + 2 * HOUR_MS);
  }
  // At most one build per floor in each window. Outside a sale the export built about once a day.
  const start = Math.ceil(SALE_START_WINDOW_MS / SALE_START_REFRESH_AGE);
  const opening = Math.ceil((OPENING_WINDOW_MS - SALE_START_WINDOW_MS) / SALE_OPENING_REFRESH_AGE);
  const ramp = Math.ceil((SALE_RAMP_END_MS - OPENING_WINDOW_MS) / SALE_RAMP_REFRESH_AGE);
  report.builds = { start, opening, ramp, total: start + opening + ramp };
  report.buildLeaseMs = BUILD_LEASE_MS;
  console.log(`EXPORT_OPENING_REPLAY ${JSON.stringify(report, null, 1)}`);
  const largest = report["10000 apps x 6 regions"] as { rows: number; d1_rows_read: number; ms: number };
  expect(largest.rows).toBe(42_000);
  expect(largest.d1_rows_read).toBeLessThan(400_000);
  expect(largest.ms).toBeLessThan(BUILD_LEASE_MS / 4);
});
