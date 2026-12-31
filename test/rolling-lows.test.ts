import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { DAY_MS } from "../src/prices/engine";
import { currentPricesRead } from "../src/prices/read";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";

const midnight = Date.parse("2026-12-10T00:00:00Z");
const ago = (days: number) => midnight - days * DAY_MS;
const gameId = (id: string) => "00000000-0000-4000-8000-000000" + id;
let key: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(midnight);
  await migrate();
  key = (await createAccount({ plan: "pro" })).key;
});
afterAll(() => vi.useRealTimers());

type Change = [at: number, final: number, ends?: number | null, discount?: number];

async function seed(id: string, changes: Change[], cached: number) {
  vi.setSystemTime(midnight);
  const snapshot = env.DB.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
     sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', 2000, ?3, ?4, ?5, 'test', 'store_api', 'direct', 1, 'test')`);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      VALUES (?1, ?1, 'Game', 'game', 'igdb', '{}')`).bind(gameId(id)),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(id, gameId(id)),
    ...changes.map(([at, final, ends = null, discount = 100 - final / 20]) =>
      snapshot.bind(id, at, final, discount, ends),
    ),
    env.DB.prepare(`INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
       low_currency, low_minor, low_since)
      SELECT store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, observed_at, source_route, fetch_step, api_sellable, source_ref, ?2, currency, ?3, ?4
      FROM game_price_snapshot WHERE store = 'steam' AND product_id = ?1 AND region = 'us'
      ORDER BY observed_at DESC LIMIT 1`).bind(
      id,
      changes[0][0],
      changes[cached][1],
      changes[cached][0],
    ),
  ]);
}

const low = (finalMinor: number, at: number) => ({
  finalMinor,
  since: new Date(at).toISOString(),
  sinceExact: true,
});

async function check(
  id: string,
  months3: ReturnType<typeof low> | null,
  months12: ReturnType<typeof low> | null,
) {
  const product = `/v1/prices/steam/${id}`;
  const game = `/v1/games/${gameId(id)}/prices`;
  async function get(path: string) {
    const response = await call(path, { key });
    expect(response.status, path).toBe(200);
    return response.json();
  }
  const price = { lows: { months3, months12 } };
  const days90 = months3 && { finalMinor: months3.finalMinor, observedAt: months3.since };
  expect.soft(await get(product + "/lows?region=us")).toMatchObject({ currencies: [{ days90 }] });
  expect.soft(await get(game + "/lows?region=us")).toMatchObject({
    data: { stores: [{ days90 }], summary: [{ days90 }] },
  });
  expect.soft(await get(product + "?region=us")).toMatchObject({ prices: [price] });
  expect.soft(await get(game + "?region=us")).toMatchObject({ data: { offers: [price] } });
  expect
    .soft(await get(`/v1/prices/steam?ids=${id}&region=us`))
    .toMatchObject({ items: [{ prices: [price] }] });
}

it("does not carry an expired sale through a malformed zero into either window", async () => {
  const id = "777001";
  await seed(
    id,
    [
      [ago(450), 200, ago(449)],
      [ago(5), 0, null, 99],
      [ago(4), 800],
    ],
    1,
  );
  await check(id, low(800, ago(4)), low(800, ago(4)));
});

it.each([90, 365])("expires the carry exactly %i days after the sale ends", async (days) => {
  const id = String(777000 + days);
  const start = ago(days);
  await seed(
    id,
    [
      [start - 1, 200, start],
      [start + 1, 600],
      [ago(5), 0, null, 0],
      [ago(4), 800],
      [ago(1), 1200],
    ],
    2,
  );
  for (const offset of [-2000, -1, 0, 1]) {
    vi.setSystemTime(midnight + offset);
    const before = low(200, start - 1);
    const inside = low(600, start + 1);
    const rolling = offset < 0 ? before : inside;
    await check(id, days === 90 ? rolling : inside, days === 365 ? rolling : before);
  }
});

it.each([false, true])("stops at the request instant with replay %s", async (replay) => {
  const id = replay ? "777003" : "777002";
  const changes: Change[] = [];
  if (replay) changes.push([ago(5), 200, null, 0]);
  changes.push([ago(4), 800], [midnight, 600], [midnight + 1, 400]);
  await seed(id, changes, replay ? 0 : changes.length - 1);
  await check(id, low(600, midnight), low(600, midnight));
  vi.setSystemTime(midnight + 1);
  await check(id, low(400, midnight + 1), low(400, midnight + 1));
});

it.each([100, 10])(
  "withholds only windows with incomplete replay over 3000 changes %i days ago",
  async (days) => {
    const id = String(778000 + days);
    await seed(
      id,
      [
        [ago(450), 100, ago(449)],
        [ago(5), 200, null, 0],
        [ago(4), 800],
      ],
      0,
    );
    await env.DB.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<3000)
    INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref)
    SELECT 'steam', ?1, 'us', ?2+i, 'priced', 'USD', 2000, 400 + i%2*100, 80 - i%2*5,
       ?2+i+1, 'test', 'store_api', 'direct', 1, 'test' FROM seq`)
      .bind(id, ago(days))
      .run();
    const read = currentPricesRead(env, steamAdapter, [id], ["us"], midnight);
    const results = await env.DB.batch(read.statements);
    const rows = results.map((r) => r.meta.rows_read);
    console.log("rolling reads", days, rows);
    expect(rows.reduce((a, b) => a + b)).toBeLessThan(2300);
    expect(read.parse(results).get(id)?.[0].lows?.allTime).toEqual(low(100, ago(450)));
    await check(id, days === 100 ? low(800, ago(4)) : null, null);
  },
);
