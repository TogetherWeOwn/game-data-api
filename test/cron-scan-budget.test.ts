import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { snapshotMappingStatus } from "../src/catalog/mapstatus";
import { countD1Usage } from "../src/d1-usage";
import { runScheduled, type WorkerEnv } from "../src/index";
import { snapshotPriceFreshness } from "../src/prices/overview";
import { observeSaleWindows } from "../src/prices/observed-sale";
import { ADAPTERS, manifestKey, type ProductManifest } from "../src/prices/engine";
import { migrate } from "./helpers";

/**
 * Guards the hourly cron against a new full-table scan. Each tick runs against a catalog of N and of 4N
 * products per store, and a job whose D1 rows read grow more than 1.5x for 4x the data (or 200 rows,
 * whichever is larger) fails here, before it reaches production. A job that has to read in proportion to
 * the catalog is named in SCALING_JOBS with an absolute ceiling and the reason it scales.
 *
 * Limits: the queue consumers (price refresh, seed, archive, mapping decisions) run in their own
 * invocations and are not covered. `endpoint_status` returns before reading D1 without Cloudflare
 * credentials, `signup_opening_tracking` reads the real clock, and the delivery, usage and subscription
 * tables stay empty, so a new scan of those is not caught. Paths behind a gate (hour, flag, canary, credentials) only count if
 * the fixture opens the gate; the fixture below opens the ones the hourly jobs have.
 */

/** Priced products per store in the first scale; the second scale holds four times as many of everything. */
const APPS = 500;
const SCALES = [{ label: "N", apps: APPS }, { label: "4N", apps: 4 * APPS }] as const;
const STORES = ["steam", "gog", "xbox"] as const;

const TICKS = [
  { label: "midday", at: Date.parse("2026-12-04T12:07:00Z"), pilotDay: "2026-12-04" },
  { label: "sale opening", at: Date.parse("2026-12-17T18:07:00Z"), pilotDay: "2026-12-17" },
] as const;

/** Every job `runScheduled` reports, so a job added without a measurement fails instead of going unguarded. */
const JOBS = [
  "sale_windows", "prices", "price_freshness", "price_alerts", "news_takedowns", "catalog", "subscriptions",
  "global", "igdb_dump", "signup_prune", "signup_opening_tracking", "map_decisions", "mapping_status", "endpoint_status",
] as const;

/** A scan that is not bounded by an index and grows with the catalog, with the most rows it may read at 4N. */
const SCALING_JOBS: Record<string, { ceiling: number; reason: string }> = {
  sale_windows: { ceiling: 9_000, reason: "reads every store's current prices once to sample the discounted share" },
  prices: { ceiling: 120_000, reason: "scans the dispatch ledger and each store's check pages and heat set to find due work" },
  price_freshness: { ceiling: 2_000, reason: "reads every price check once for the freshness snapshot" },
  mapping_status: { ceiling: 21_000, reason: "pages through every game and mapping to count coverage; it waits out D1's load window" },
};

interface JobUsage {
  name: string;
  outcome: string;
  d1_rows_read: number;
  d1_rows_written: number;
}

const region = (store: string) => ADAPTERS[store].regions[0].code;
const productId = (i: number) => String(100_000 + i);

type Row = Record<string, unknown>;
const baseline = new Map<string, Row[]>();
let tables: string[] = [];

/** Every table's rows right after migration, so a scale can start again from exactly that state. */
async function captureBaseline(): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
    AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`).all<{ name: string }>();
  tables = results.map(({ name }) => name);
  for (const table of tables) {
    const { results: rows } = await env.DB.prepare(`SELECT * FROM "${table}"`).all<Row>();
    if (rows.length > 0) baseline.set(table, rows);
  }
}

/** Empties every table, restores the migration rows and clears R2, so each tick starts from the same job state. */
async function reset(): Promise<void> {
  const statements = [env.DB.prepare("PRAGMA defer_foreign_keys = true"), ...tables.map((table) => env.DB.prepare(`DELETE FROM "${table}"`))];
  for (const [table, rows] of baseline) {
    for (const row of rows) {
      const columns = Object.keys(row);
      statements.push(env.DB.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")})
        VALUES (${columns.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...Object.values(row)));
    }
  }
  await env.DB.batch(statements);
  let cursor: string | undefined;
  do {
    const page = await env.DATA.list({ cursor });
    if (page.objects.length > 0) await env.DATA.delete(page.objects.map(({ key }) => key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/** The state the hourly jobs find at `at`: catalog, prices and the tables the jobs read, `apps` products per store. */
async function seed(apps: number, at: number): Promise<void> {
  const seededAt = at - 6 * 3_600_000;
  const statements: D1PreparedStatement[] = [];
  const add = (sql: string, ...values: unknown[]) => { statements.push(env.DB.prepare(sql).bind(...values)); };
  for (let i = 0; i < apps; i++) {
    add(`INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?2, ?3, ?3, 'steam')`, `g${i}`, `game-${i}`, `Game ${i}`);
    add(`INSERT INTO global_app (appid, tier, players, sampled_at, due_at, peak_24h) VALUES (?1, 1, 100, ?2, ?2, ?3)`, 100_000 + i, seededAt, 1_000 + i);
    for (const store of STORES) {
      const discounted = i % 10 === 0;
      const values = [store, productId(i), region(store), discounted ? 500 : 1000, discounted ? 50 : 0] as const;
      add(`INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)`, store, productId(i), `g${i}`);
      add(`INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
        discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
        VALUES (?1, ?2, ?3, 'priced', 'USD', 1000, ?4, ?5, 'k', ?6, 'store_api', 'direct', 1, 'r', ?6)`, ...values, seededAt);
      add(`INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
        final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
        VALUES (?1, ?2, ?3, ?6, 'priced', 'USD', 1000, ?4, ?5, 'k', 'store_api', 'direct', 1, 'r')`, ...values, seededAt);
    }
    add(`INSERT INTO catalog_map_review (provider, external_id, title, candidates, observed_at, decision, decided_at)
      VALUES ('steam', ?1, 'Decided', '[]', ?2, 'applied', ?2)`, `d${i}`, seededAt);
    add(`INSERT INTO listing_dispatch (name, payload, created_at, sent_at) VALUES (?1, '{}', ?2, ?2)`, `price-listing:${i}`, seededAt);
    // Tables the alert and takedown jobs read: a scan of one of them in those jobs grows with these rows.
    add(`INSERT INTO price_alert_drops (id, store, product_id, region, currency, game_id, previous_minor, final_minor, observed_at)
      VALUES (?1, 'steam', ?2, 'US', 'USD', ?3, 1000, 500, ?4)`, `drop${i}`, productId(i), `g${i}`, seededAt);
    add(`INSERT INTO steam_news_takedowns (id, appid, requested_url, event_id, assigned_to, received_at, recorded_at,
      escalate_at, deadline_at, escalated_at) VALUES (?1, ?2, 'https://store.steampowered.com/news/app/1', 'e', 'ops', ?3, ?3, ?4, ?5, ?4)`,
      `t${i}`, 100_000 + i, seededAt - 3_600_000, seededAt, seededAt + 3_600_000);
    add(`INSERT INTO publisher_news_takedowns (id, source, source_url, assigned_to, received_at, recorded_at,
      escalate_at, deadline_at, escalated_at) VALUES (?1, 'pub', 'https://example.test/news', 'ops', ?2, ?2, ?3, ?4, ?3)`,
      `p${i}`, seededAt - 3_600_000, seededAt, seededAt + 3_600_000);
    add(`INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)`, `ingest-${i}`, seededAt);
    add(`INSERT INTO signup_tokens (token_hash, email, delivery, created_at, expires_at, browser_hash)
      VALUES (?1, 'a@example.test', 'email', ?2, ?3, ?4)`, String(i).padStart(64, "0"), at - 60_000, at + 600_000, "b".repeat(64));
  }
  // Price checks are one per listing page: they grow with the catalog, with a handful of confirmed products each.
  for (const store of STORES) {
    for (let page = 0; page < apps / 5; page++) {
      const confirmed = Object.fromEntries(Array.from({ length: 5 }, (_, k) => [productId(page * 5 + k), at - 3_600_000]));
      add(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
        VALUES (?1, ?2, ?3, ?4, ?4, ?5, 5)`, store, region(store), `page:${page}`, at - 3_600_000, JSON.stringify(confirmed));
    }
  }
  // One review row nobody has decided, so the map-decision job has work to queue.
  add(`INSERT INTO catalog_map_review (provider, external_id, title, candidates, observed_at) VALUES ('steam', 'pending', 'Undecided', '[]', ?1)`, seededAt);
  for (const store of Object.keys(ADAPTERS)) {
    add(`INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES (?1, ?2, ?2, 6, 6, ?2)`, store, at - 3_600_000);
  }
  for (let i = 0; i < statements.length; i += 100) await env.DB.batch(statements.slice(i, i + 100));
  const manifest: ProductManifest = {
    store: "steam", generatedAt: at - 3_600_000, firstGeneratedAt: at - 86_400_000,
    productIds: Array.from({ length: apps }, (_, i) => productId(i)), sources: [],
  };
  for (const store of ["steam", "xbox"]) await env.DATA.put(manifestKey(store), JSON.stringify({ ...manifest, store }));
}

const noopQueue = { send: async () => undefined, sendBatch: async () => undefined } as unknown as Queue;

/** Runs one hourly tick and returns the per-job usage its `cron_summary` reported. */
async function tick(at: number, pilotDay: string): Promise<JobUsage[]> {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const target = {
      ...env, REFRESH_QUEUE: noopQueue, PRICE_ALERT_QUEUE: noopQueue, STEAM_NEWS_QUEUE: noopQueue, AI: {},
      IGDB_CLIENT_ID: "id", IGDB_CLIENT_SECRET: "secret", GOG_US_HOT_PILOT_DAY: pilotDay,
    } as unknown as WorkerEnv;
    let settled = false;
    const run = runScheduled(target, at).finally(() => { settled = true; });
    // The mapping job waits out D1's load window and pauses between pages; that wait is not what this measures.
    while (!settled) await vi.advanceTimersByTimeAsync(1_000);
    await run;
    const summary = log.mock.calls.map(([line]) => line as { event?: string; jobs?: JobUsage[] }).find((line) => line?.event === "cron_summary");
    return summary!.jobs!;
  } finally {
    log.mockRestore();
    error.mockRestore();
    vi.useRealTimers();
  }
}

/** Per tick, the rows each job read at N and at 4N. */
const measured = new Map<string, Map<string, { n: number; n4: number }>>();

beforeAll(async () => {
  await migrate();
  await captureBaseline();
  for (const { label: tickLabel, at, pilotDay } of TICKS) {
    const jobs = new Map<string, { n: number; n4: number }>();
    for (const { label, apps } of SCALES) {
      await reset();
      await seed(apps, at);
      for (const { name, outcome, d1_rows_read, d1_rows_written } of await tick(at, pilotDay)) {
        expect([name, outcome, typeof d1_rows_read, typeof d1_rows_written]).toEqual([name, "fulfilled", "number", "number"]);
        const rows = jobs.get(name) ?? { n: 0, n4: 0 };
        rows[label === "N" ? "n" : "n4"] = d1_rows_read;
        jobs.set(name, rows);
      }
    }
    measured.set(tickLabel, jobs);
  }
}, 600_000);

describe("hourly cron D1 scan budget", () => {
  it("reports rows for every job", () => {
    for (const jobs of measured.values()) expect([...jobs.keys()].sort()).toEqual([...JOBS].sort());
  });

  it.each(JOBS)("%s reads rows in proportion to its work, or stays under its named ceiling", (name) => {
    const scaling = SCALING_JOBS[name];
    for (const [tickLabel, jobs] of measured) {
      const { n, n4 } = jobs.get(name)!;
      const bounded = n4 <= Math.max(1.5 * n, 200);
      if (scaling) {
        expect(n4, `${name} at ${tickLabel} reads ${n4} rows at 4N, over its ${scaling.ceiling} ceiling`).toBeLessThanOrEqual(scaling.ceiling);
      } else {
        expect(bounded, `${name} at ${tickLabel} read ${n} rows at N and ${n4} at 4N: a scan that grows with the catalog. Bound it with an index, or name it in SCALING_JOBS with a ceiling and a reason`).toBe(true);
      }
    }
  });

  it("keeps SCALING_JOBS to jobs that exist and still scale", () => {
    for (const name of Object.keys(SCALING_JOBS)) {
      expect(JOBS as readonly string[], `${name} is not a cron job`).toContain(name);
      const scales = [...measured.values()].some((jobs) => {
        const { n, n4 } = jobs.get(name)!;
        return n4 > Math.max(1.5 * n, 200);
      });
      expect(scales, `${name} no longer scales with the catalog: remove it from SCALING_JOBS`).toBe(true);
    }
  });
});

describe("a job's own D1 count", () => {
  const at = TICKS[0].at;
  const withTimers = async <T>(work: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      let settled = false;
      const run = work().finally(() => { settled = true; });
      while (!settled) await vi.advanceTimersByTimeAsync(1_000);
      return await run;
    } finally {
      vi.useRealTimers();
    }
  };

  beforeAll(async () => {
    await reset();
    await seed(APPS, at);
  }, 60_000);

  it("matches what the counting handle sees for sale_windows", async () => {
    const counter = countD1Usage(env.DB);
    const own = await withTimers(() => observeSaleWindows(counter.db, at, { pauseMs: 0, retryWaitMs: 0 }));
    expect(own.d1_rows_read).toBeGreaterThan(0);
    expect(counter.usage().d1_rows_read).toBe(own.d1_rows_read);
    expect(counter.usage().d1_rows_written).toBe(own.d1_rows_written);
  });

  it("matches what the counting handle sees for price_freshness and mapping_status", async () => {
    const freshness = countD1Usage(env.DB);
    const ownFreshness = await snapshotPriceFreshness({ ...env, DB: freshness.db }, at);
    expect(ownFreshness.d1_rows_read).toBeGreaterThan(0);
    expect(freshness.usage().d1_rows_read).toBe(ownFreshness.d1_rows_read);

    const mapping = countD1Usage(env.DB);
    const ownMapping = await withTimers(() => snapshotMappingStatus({ ...env, DB: mapping.db }, at));
    expect(ownMapping.d1_rows_read).toBeGreaterThan(0);
    expect(mapping.usage().d1_rows_read).toBe(ownMapping.d1_rows_read);
  });
});
