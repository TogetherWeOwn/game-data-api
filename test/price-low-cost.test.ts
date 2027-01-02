import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { countD1Usage } from "../src/d1-usage";
import { productHistoricalLows } from "../src/prices/historical";
import { currentPricesRead } from "../src/prices/read";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";

beforeAll(migrate);
const first = Date.now() - 60_000;

// A malformed zero masks a public low near the beginning, followed by higher prices.
async function history(ids: string[], count: number, start = 0) {
  await env.DB.prepare(`WITH RECURSIVE seq(i) AS (VALUES(?4) UNION ALL SELECT i+1 FROM seq WHERE i+1 < ?3)
    INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
    SELECT 'steam', value, 'us', ?2 + i, 'priced', 'USD', 2000,
      CASE i WHEN 0 THEN 0 WHEN 1 THEN 1000 ELSE 1500 + i % 2 * 100 END,
      CASE i WHEN 0 THEN 99 WHEN 1 THEN 50 ELSE 25 - i % 2 * 5 END,
      'fixture', 'store_api', 'direct', 1, 'fixture'
    FROM json_each(?1) CROSS JOIN seq`)
    .bind(JSON.stringify(ids), first, count, start)
    .run();
}

it("bounds malformed all-time reads for 100 IDs without rolling windows", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => String(1000 + i));
  await history(ids, 2050);
  await env.DB.prepare(`INSERT INTO price_current
    (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
     state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
     low_currency, low_minor, low_since)
    SELECT 'steam', value, 'us', 'priced', 'USD', 2000, 1600, 20, 'fixture', ?2+2049,
      'store_api', 'direct', 1, 'fixture', ?2, 'USD', 0, ?2 FROM json_each(?1)`)
    .bind(JSON.stringify(ids), first)
    .run();
  const read = currentPricesRead(
    env,
    steamAdapter,
    ids,
    ["us"],
    Date.now(),
    "omit",
    undefined,
    false,
  );
  for (const removed of [0, 10, 50, 51]) {
    if (removed)
      await env.DB.prepare(`DELETE FROM game_price_snapshot
      WHERE store='steam' AND product_id IN (SELECT value FROM json_each(?1)) AND region='us'
        AND observed_at BETWEEN ?2 AND ?3`)
        .bind(JSON.stringify(ids), first + 2, first + 1 + removed)
        .run();
    const results = await env.DB.batch(read.statements);
    const reads = results.reduce((sum, r) => sum + r.meta.rows_read, 0);
    console.log(
      "batch reads",
      removed,
      reads,
      results.map((r) => r.meta.rows_read),
    );
    expect.soft(reads).toBeLessThan(10_000);
    const prices = read.parse(results);
    expect(prices.size).toBe(100);
    for (const id of ids)
      expect(prices.get(id)?.[0].lows).toMatchObject({
        allTime: { finalMinor: 1000, since: new Date(first + 1).toISOString(), sinceExact: true },
        months12: null,
        months3: null,
      });
  }
  // The oldest gap is now the cheapest, outside the chronological suffix.
  await env.DB.prepare(
    "DELETE FROM game_price_snapshot WHERE store='steam' AND product_id=? AND region='us' AND observed_at=?",
  )
    .bind(ids[0], first + 1)
    .run();
  expect(await current(ids[0], false)).toBeNull();
});

it("bounds dedicated all-time, 90-day and sale lows over 20,000 changes", async () => {
  const productId = "9100100";
  await env.DB.prepare(
    "INSERT INTO price_sale_event (id, store, starts_at, ends_at) VALUES ('cost', 'steam', ?, ?)",
  )
    .bind(first - 1, first + 60000)
    .run();
  await history([productId], 20_000);
  const { db, usage } = countD1Usage(env.DB);
  const response = await productHistoricalLows({
    db,
    params: { store: "steam", productId },
    url: new URL("https://example.test/?region=us&event=cost"),
  });
  console.log("dedicated reads", usage().d1_rows_read);
  expect.soft(usage().d1_rows_read).toBeLessThan(500);
  const low = { finalMinor: 1000, observedAt: new Date(first + 1).toISOString() };
  expect(await response.json()).toMatchObject({
    currencies: [{ allTime: low, days90: low, saleEvent: { low } }],
  });
});

it("uses a later public minimum but withholds a low when a bad candidate hides the remaining history", async () => {
  const productId = "9100101";
  await history([productId], 100);
  const { key } = await createAccount({ plan: "pro" });
  const path = `/v1/prices/steam/${productId}/lows?region=us`;
  const snapshot = env.DB.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
     state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', 2000, ?3, ?4, 'fixture', 'store_api', 'direct', 1, 'fixture')`);
  await snapshot.bind(productId, first + 100, 500, 75).run();
  const low = { finalMinor: 500, observedAt: new Date(first + 100).toISOString() };
  expect(await (await call(path, { key })).json()).toMatchObject({
    currencies: [{ allTime: low, days90: low }],
  });
  await snapshot.bind(productId, first + 101, 0, 99).run();
  expect(await (await call(path, { key })).json()).toMatchObject({ currencies: [] });
});

async function append(productId: string, count: number, amounts: number[]) {
  await history([productId], count);
  const snapshot = env.DB.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
     state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', 2000, ?3, ?4, 'fixture', 'store_api', 'direct', 1, 'fixture')`);
  await env.DB.batch([
    ...amounts.map((amount, i) =>
      snapshot.bind(productId, first + count + i, amount, amount ? 100 - amount / 20 : 99),
    ),
    env.DB.prepare(`INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
       low_currency, low_minor, low_since)
      SELECT store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, observed_at, source_route, fetch_step, api_sellable, source_ref, ?2, currency, 0, ?3
      FROM game_price_snapshot WHERE store = 'steam' AND product_id = ?1 AND region = 'us'
      ORDER BY observed_at DESC LIMIT 1`).bind(
      productId,
      first,
      amounts[0] === 0 ? first + count : first,
    ),
  ]);
}

async function current(productId: string, windows: boolean) {
  const read = currentPricesRead(
    env,
    steamAdapter,
    [productId],
    ["us"],
    Date.now(),
    "omit",
    undefined,
    windows,
  );
  const results = await env.DB.batch(read.statements);
  console.log(
    "current",
    productId,
    windows,
    results.map((r) => r.meta.rows_read),
  );
  expect(results[0].meta.rows_read).toBeLessThan(100);
  return read.parse(results).get(productId)?.[0].lows?.allTime;
}

async function dedicated(productId: string) {
  const { db, usage } = countD1Usage(env.DB);
  const response = await productHistoricalLows({
    db,
    params: { store: "steam", productId },
    url: new URL("https://example.test/?region=us"),
  });
  console.log("dedicated", productId, usage());
  expect(usage().d1_rows_read).toBeLessThan(500);
  return response.json();
}

it.each([50, 51, 250, 2047, 3000])(
  "checks the replay boundary with a second malformed zero at %i",
  async (bad) => {
    const productId = String(9200000 + bad);
    await append(productId, bad, [0, 500, 1500]);
    const since = new Date(first + bad + 1).toISOString();
    const low = { finalMinor: 500, since, sinceExact: true };
    // Only the rolling read has evidence past a bad candidate outside the prefix,
    // and only if its existing 2050 rows cover the entire history.
    expect.soft(await current(productId, true)).toEqual(bad <= 2047 ? low : null);
    expect.soft(await current(productId, false)).toEqual(bad === 50 ? low : null);
    const observed = { finalMinor: 500, observedAt: since };
    expect(await dedicated(productId)).toMatchObject({
      currencies: bad === 50 ? [{ allTime: observed, days90: observed }] : [],
    });
  },
);

it.each([5, 3000])(
  "uses a current recurrence beyond %i snapshots without claiming an unseen start",
  async (count) => {
    const productId = String(9300000 + count);
    await append(productId, count, [1000]);
    const at = first + count;
    await env.DB.prepare(
      "DELETE FROM game_price_snapshot WHERE store = 'steam' AND product_id = ? AND region = 'us' AND observed_at = ?",
    )
      .bind(productId, at)
      .run();
    const since = new Date(at).toISOString();
    for (const windows of [true, false]) {
      expect
        .soft(await current(productId, windows))
        .toEqual({ finalMinor: 1000, since, sinceExact: count === 5 });
    }
    const low = { finalMinor: 1000, observedAt: since };
    expect(await dedicated(productId)).toMatchObject({
      currencies: [{ allTime: low, days90: low }],
    });
  },
);

it("bounds reads before and after a correction removes the cheapest valid change", async () => {
  const normal = "9400000";
  await history([normal], 3002, 1);
  await env.DB.prepare(`INSERT INTO price_current
    (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
     state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
     low_currency, low_minor, low_since)
    VALUES ('steam', ?1, 'us', 'priced', 'USD', 2000, 1600, 20, 'fixture', ?2+3001,
      'store_api', 'direct', 1, 'fixture', ?2+1, 'USD', 1000, ?2+1)`)
    .bind(normal, first)
    .run();
  const low = { finalMinor: 1000, since: new Date(first + 1).toISOString(), sinceExact: true };
  expect(await current(normal, false)).toEqual(low);
  expect(await current(normal, true)).toEqual(low);
  expect(await dedicated(normal)).toMatchObject({
    currencies: [{ allTime: { finalMinor: 1000 } }],
  });

  // A delayed correction outside even the rolling history limit invalidates the cache.
  await env.DB.prepare("DELETE FROM game_price_snapshot WHERE product_id=? AND observed_at=?")
    .bind(normal, first + 2)
    .run();
  await env.DB.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
     state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?, 'us', ?, 'priced', 'CAD', 2000, 1500, 25, 'fixture', 'store_api', 'direct', 1, 'fixture')`)
    .bind(normal, first + 2)
    .run();
  for (const windows of [false, true]) expect.soft(await current(normal, windows)).toBeNull();

  const productId = "9400001";
  await append(productId, 3000, [1500]);
  for (const corrected of [false, true]) {
    if (corrected) {
      await env.DB.prepare(
        "DELETE FROM game_price_snapshot WHERE product_id = ? AND observed_at = ?",
      )
        .bind(productId, first + 1)
        .run();
    }
    expect.soft(await current(productId, false)).toEqual(corrected ? null : low);
    expect.soft(await current(productId, true)).toEqual(corrected ? null : low);
    expect.soft(await dedicated(productId)).toMatchObject({
      currencies: corrected ? [] : [{ allTime: { finalMinor: 1000 } }],
    });
  }
});

it("bounds mixed currency gap reads across repeated pruning", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => String(8000 + i));
  await history(ids, 150);
  await env.DB.prepare(`INSERT INTO game_price_snapshot
(store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
state_key, source_route, fetch_step, api_sellable, source_ref)
SELECT 'steam',value,'us',?2,'priced','CAD',2000,1600,20,'fixture','store_api','direct',1,'fixture' FROM json_each(?1)`)
    .bind(JSON.stringify(ids), first - 1)
    .run();
  await env.DB.prepare(`INSERT INTO price_current
    (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
     state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
     low_currency, low_minor, low_since)
    SELECT 'steam', value, 'us', 'priced', 'USD', 2000, 1600, 20, 'fixture', ?2+149,
      'store_api', 'direct', 1, 'fixture', ?2, 'USD', 0, ?2 FROM json_each(?1)`)
    .bind(JSON.stringify(ids), first)
    .run();

  for (const removed of [9, 10, 20, 49, 50, 50]) {
    await env.DB.prepare(`DELETE FROM game_price_snapshot WHERE store='steam' AND product_id IN (SELECT value FROM json_each(?1)) AND region='us'
AND (observed_at=?2-1 OR observed_at BETWEEN ?2+2 AND ?2+1+?3)`)
      .bind(JSON.stringify(ids), first, removed)
      .run();
    const read = currentPricesRead(
      env,
      steamAdapter,
      ids,
      ["us"],
      Date.now(),
      "omit",
      undefined,
      false,
    );
    const results = await env.DB.batch(read.statements);
    const reads = results.reduce((sum, r) => sum + r.meta.rows_read, 0);
    console.log("mixed", removed, reads);
    expect.soft(reads).toBeLessThan(10000);
    const prices = read.parse(results);
    for (const id of ids)
      expect
        .soft(prices.get(id)?.[0].lows?.allTime)
        .toEqual({ finalMinor: 1000, since: new Date(first + 1).toISOString(), sinceExact: true });
  }
});
