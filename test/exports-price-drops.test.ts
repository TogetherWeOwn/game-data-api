import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { EXPORT_JOB, latestExport, snapshotKey } from "../src/exports/storage";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { handleQueue } from "../src/queue";
import { migrate } from "./helpers";

const start = Date.parse("2026-03-01T12:00:00Z");

async function deliver(now: number, interruptedBucket?: R2Bucket) {
  const ack = vi.fn();
  const retry = vi.fn();
  const message = { body: { kind: EXPORT_JOB, dataset: "prices" }, attempts: 1, ack, retry };
  await handleQueue(
    { messages: [message] } as unknown as MessageBatch<unknown>,
    { ...env, DATA: interruptedBucket ?? env.DATA },
    { now: () => now, fetcher: vi.fn() },
  );
  expect(ack).toHaveBeenCalledTimes(interruptedBucket ? 0 : 1);
  expect(retry).toHaveBeenCalledTimes(interruptedBucket ? 1 : 0);
}

async function published(now: number) {
  const latest = await latestExport(env.DATA, "prices", now, env.DB);
  const file = await env.DATA.get(snapshotKey("prices", latest!.id));
  const rows = (await file!.text())
    .trimEnd()
    .split("\n")
    .map((line) => {
      const row = JSON.parse(line);
      return [row.store_product_id, row.previous_minor, row.final_minor, row.drop_minor];
    });
  expect(rows).toHaveLength(latest!.rows);
  return { id: latest!.id, rows };
}

it("filters malformed current and previous prices on recent and paginated queue builds", async () => {
  await migrate();
  const current = env.DB.prepare(`
    INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
      discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
    SELECT 'steam', external_id, 'us', 'priced', 'USD', 2000,
      CASE WHEN external_id IN ('11000','11002') THEN 0 ELSE 1000 END,
      CASE external_id WHEN '11000' THEN 99 WHEN '11001' THEN 5 WHEN '11002' THEN 100 ELSE 50 END,
      'current', ?1, 'store_api', 'direct', 1, 'fixture', ?1
    FROM game_external_ids WHERE provider = 'steam' AND (external_id BETWEEN '11000' AND '11004') = ?2`);
  await env.DB.batch([
    env.DB
      .prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      VALUES ('g', 'game', 'Game', 'game', 'igdb', '{}')`),
    env.DB
      .prepare(`WITH RECURSIVE seq(n) AS (VALUES(10001) UNION ALL SELECT n+1 FROM seq WHERE n < 14005)
      INSERT INTO game_external_ids (provider, external_id, game_id) SELECT 'steam', n, 'g' FROM seq`),
    env.DB.prepare(`INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
      initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
      SELECT 'steam', external_id, 'us', ?1, 'priced', 'USD', 2000, 2000, 0, 'previous',
        'store_api', 'direct', 1, 'fixture' FROM game_external_ids WHERE provider = 'steam'`).bind(
      start - DAY_MS,
    ),
    // A malformed immediate predecessor must not expose the older valid price.
    env.DB.prepare(`INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
      initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', '11004', 'us', ?, 'priced', 'USD', 3000, 1500, 5, 'bad', 'store_api', 'direct', 1, 'fixture')`).bind(
      start - 1,
    ),
    current.bind(start, 1),
  ]);

  await deliver(start);
  const first = await published(start);
  expect.soft(first.rows).toEqual([
    ["11002", 2000, 0, 2000],
    ["11003", 2000, 1000, 1000],
  ]);
  await deliver(start);
  expect(await published(start)).toEqual(first);

  // Exceed the recent limit, with malformed prices around the first page boundary.
  await current.bind(start, 0).run();
  const refresh = start + 21 * HOUR_MS;
  const interrupted = {
    head: env.DATA.head.bind(env.DATA),
    put: vi.fn().mockRejectedValue(new Error("interrupted upload")),
  };
  await deliver(refresh, interrupted as unknown as R2Bucket);
  expect(interrupted.put).toHaveBeenCalledOnce();
  expect(await published(refresh)).toEqual(first);
  await deliver(refresh);
  const next = await published(refresh);
  expect(next.id).not.toBe(first.id);
  const expected = Array.from({ length: 4005 }, (_, i) => String(10001 + i))
    .filter((id) => !["11000", "11001", "11004"].includes(id))
    .map((id) => (id === "11002" ? [id, 2000, 0, 2000] : [id, 2000, 1000, 1000]));
  expect(next.rows).toEqual(expected);
});
