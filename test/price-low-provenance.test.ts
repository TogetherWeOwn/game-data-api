import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { priceRows } from "../src/exports/data";
import { CURRENCY_EXPONENT } from "../src/prices/money";
import { currentPricesRead, readCurrentPrices } from "../src/prices/read";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";

beforeAll(migrate);

const first = Date.now() - 60_000;
const at = (index: number) => first + index * 10_000;
const affiliate = { final: 1000, discount: 50, route: "affiliate_feed" };
const malformed = { final: 0, discount: 99 };
const publicPrice = { final: 1500, discount: 25 };
const valid = { final: 1000, discount: 50 };
const badDiscount = { final: 1000, discount: 5 };

interface Observation {
  currency?: string;
  initial?: number;
  final: number;
  discount: number;
  route?: string;
}

function snapshot(db = env.DB) {
  return db.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
     state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, 'priced', ?7, ?3, ?4, ?5, 'fixture', ?6, 'direct', 1, 'fixture')`);
}

async function seed(id: string, rows: readonly Observation[], cached: number, db = env.DB) {
  const insert = snapshot(db);
  await db.batch([
    ...rows.map(
      ({ currency = "USD", initial = 2000, final, discount, route = "store_api" }, index) =>
        insert.bind(id, at(index), initial, final, discount, route, currency),
    ),
    db
      .prepare(`INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
       low_currency, low_minor, low_since)
      SELECT store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, observed_at, source_route, fetch_step, api_sellable, source_ref, ?2, currency, ?3, ?4
      FROM game_price_snapshot WHERE store = 'steam' AND product_id = ?1 AND region = 'us'
      ORDER BY observed_at DESC LIMIT 1`)
      .bind(id, first, rows[cached].final, at(cached)),
  ]);
}

function lows(finalMinor: number, index: number) {
  const low = { finalMinor, since: new Date(at(index)).toISOString(), sinceExact: true };
  return { allTime: low, months3: low, months12: low };
}

it.each([
  ["771101", [affiliate, malformed, publicPrice]],
  ["771102", [affiliate, publicPrice, malformed]],
  ["771103", [malformed, affiliate, publicPrice]],
  ["771104", [malformed, publicPrice, affiliate]],
  ["771105", [publicPrice, affiliate, malformed]],
  ["771106", [publicPrice, malformed, affiliate]],
  ["771107", [affiliate, publicPrice]],
] as const)(
  "uses only eligible observations for cached and rolling lows of %s",
  async (id, rows) => {
    const history: readonly Observation[] = rows;
    await seed(id, history, Math.max(0, history.indexOf(malformed)));
    for (const view of ["withhold", "omit", "serve"] as const) {
      const prices = await readCurrentPrices(env, steamAdapter, [id], ["us"], Date.now(), view);
      const source = view === "serve" ? affiliate : publicPrice;
      const actual = prices.get(id)?.[0].lows;
      expect.soft(actual, view).toMatchObject(lows(source.final, history.indexOf(source)));
      if (view !== "serve" && history[0] === affiliate)
        expect.soft(actual?.trackedSince).toBeNull();
    }
  },
);

it("replays each product independently, including a giveaway and a history with no public low", async () => {
  const ids = ["771115", "771116", "771117"];
  await seed(ids[0], [affiliate, malformed, publicPrice], 1);
  await seed(ids[1], [affiliate, malformed, { final: 0, discount: 100 }], 1);
  await seed(ids[2], [affiliate, malformed], 1);
  const prices = await readCurrentPrices(env, steamAdapter, ids, ["us"], Date.now());
  expect(ids.map((id) => prices.get(id)?.[0].lows)).toMatchObject([
    lows(1500, 2),
    lows(0, 2),
    { allTime: null, months3: null, months12: null },
  ]);
});

it.each([
  ["771108", [valid, badDiscount, valid]],
  ["771112", [valid, badDiscount, valid, publicPrice]],
] as const)(
  "restarts the low after an ineligible observation at the same final price for %s",
  async (id, rows) => {
    await seed(id, rows, 0);
    const prices = await readCurrentPrices(env, steamAdapter, [id], ["us"], Date.now());
    expect(prices.get(id)?.[0].lows).toMatchObject(lows(1000, 2));
  },
);

it("keeps a public price period continuous across a private affiliate reading", async () => {
  const id = "771113";
  await seed(id, [valid, affiliate, valid], 0);
  const prices = await readCurrentPrices(env, steamAdapter, [id], ["us"], Date.now());
  expect(prices.get(id)?.[0].lows).toMatchObject(lows(1000, 0));
});

it("bounds all-time checks even for long histories without rolling windows", async () => {
  const id = "771114";
  await seed(id, [valid, badDiscount, valid], 0);
  await env.DB.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<3000)
    INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
    SELECT 'steam', ?1, 'us', ?2 + i, 'priced', 'USD', 2000, 1000, 50, 'fixture', 'store_api', 'direct', 1, 'fixture'
    FROM seq`)
    .bind(id, at(1))
    .run();
  const read = currentPricesRead(
    env,
    steamAdapter,
    [id],
    ["us"],
    Date.now(),
    "omit",
    undefined,
    false,
  );
  const results = await env.DB.batch(read.statements);
  expect(results).toHaveLength(2);
  expect(results[0].meta.rows_read).toBeLessThan(100);
  expect(read.parse(results).get(id)?.[0].lows?.allTime).toMatchObject({
    finalMinor: 1000,
    sinceExact: false,
  });
});

it.each([
  ["771109", badDiscount],
  ["771110", { ...valid, initial: 3000 }],
] as const)("resets low_since when refresh restores a valid price for %s", async (id, bad) => {
  await seed(id, [valid, bad], 0);
  await applyOffers(env, steamAdapter, {
    region: "us",
    checkKey: `product:${id}`,
    fetchedAt: at(2),
    offers: [
      {
        productId: id,
        status: "priced",
        currency: "USD",
        initialMinor: 2000,
        finalMinor: 1000,
        discountPercent: 50,
      },
    ],
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: id,
  });
  expect(
    await env.DB.prepare("SELECT low_since FROM price_current WHERE product_id = ?")
      .bind(id)
      .first("low_since"),
  ).toBe(at(2));
});

it("keeps product batches, game offers and MCP public while internal prices include the feed", async () => {
  const id = "771111";
  const game = "00000000-0000-4000-8000-000000771111";
  await seed(id, [affiliate, publicPrice], 0);
  await mapGame(id, game);
  const { key } = await createAccount({ plan: "pro" });
  const internal = await createAccount({ plan: "internal" });
  const expected = { lows: lows(1500, 1) };
  const path = `/v1/prices/steam?ids=${id}&region=us`;
  expect
    .soft(await (await call(path, { key })).json())
    .toMatchObject({ items: [{ prices: [expected] }] });
  expect
    .soft(await (await call(path, { key: internal.key })).json())
    .toMatchObject({ items: [{ prices: [{ lows: lows(1000, 0) }] }] });
  const offers = { offers: [expected], summary: [{ historicalLow: { finalMinor: 1500 } }] };
  expect
    .soft(await (await call(`/v1/games/${game}/prices?region=us`, { key })).json())
    .toMatchObject({ data: offers });
  const batch = await call("/v1/games/prices", {
    key,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [game], region: "us" }),
  });
  expect.soft(await batch.json()).toMatchObject({
    items: [
      {
        prices: {
          offers: [{ lows: { allTime: expected.lows.allTime, months12: null, months3: null } }],
        },
      },
    ],
  });
  const response = await call("/mcp", {
    key,
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "current_prices", arguments: { game_id: game, region: "us" } },
    }),
  });
  expect.soft(await response.json()).toMatchObject({ result: { structuredContent: offers } });
});

async function mapGame(id: string, game: string) {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      VALUES (?1, ?1, 'Game', 'game', 'igdb', '{}')`).bind(game),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(id, game),
  ]);
}

it.each([
  [
    "771118",
    "omit",
    [
      malformed,
      { currency: "CAD", final: 1600, discount: 20 },
      valid,
      badDiscount,
      valid,
      publicPrice,
    ],
    2,
    4,
  ],
  ["771119", "serve", [affiliate, badDiscount, affiliate, publicPrice], 0, 2],
] as const)(
  "restarts the exact low for %s even when the public minimum cannot locate it",
  async (id, view, rows, cached, start) => {
    await seed(id, rows, cached);
    for (const windows of [true, false]) {
      const prices = await readCurrentPrices(
        env,
        steamAdapter,
        [id],
        ["us"],
        Date.now(),
        view,
        undefined,
        windows,
      );
      const expected = lows(1000, start);
      expect
        .soft(prices.get(id)?.[0].lows)
        .toMatchObject(
          windows ? expected : { allTime: expected.allTime, months3: null, months12: null },
        );
    }
  },
);

it.each([
  ["771120", malformed],
  ["771121", badDiscount],
] as const)(
  "withholds an unverified retained minimum for %s on product and game routes",
  async (id, bad) => {
    const game = "00000000-0000-4000-8000-000000" + id;
    await seed(id, [publicPrice, bad], 1);
    await mapGame(id, game);
    await env.DB.prepare("DELETE FROM game_price_snapshot WHERE product_id = ? AND observed_at = ?")
      .bind(id, at(1))
      .run();
    expect(
      await env.DB.prepare(
        "SELECT final_minor FROM price_history_minimum WHERE product_id = ? AND scope = 'all-time'",
      )
        .bind(id)
        .first("final_minor"),
    ).toBe(bad.final);
    const { key } = await createAccount({ plan: "pro" });
    const product = `/v1/prices/steam/${id}`;
    const offers = `/v1/games/${game}/prices`;
    const get = async (path: string) => (await call(path + "?region=us", { key })).json();
    const price = { status: "no_price", price: null, lows: lows(1500, 0) };
    expect.soft(await get(product)).toMatchObject({ prices: [price] });
    expect.soft(await get(offers)).toMatchObject({
      data: { offers: [price], summary: [{ historicalLow: { finalMinor: 1500 } }] },
    });
    const expected = { allTime: { finalMinor: 1500 }, days90: { finalMinor: 1500 } };
    expect.soft(await get(product + "/lows")).toMatchObject({ currencies: [expected] });
    expect
      .soft(await get(offers + "/lows"))
      .toMatchObject({ data: { stores: [expected], summary: [expected] } });
    const batch = await call("/v1/games/prices", {
      key,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [game], region: "us" }),
    });
    expect.soft(await batch.json()).toMatchObject({
      items: [
        {
          prices: {
            offers: [{ lows: { allTime: price.lows.allTime } }],
            summary: [{ historicalLow: { finalMinor: 1500 } }],
          },
        },
      ],
    });
  },
);

it("retains a valid giveaway proven by the current row after its snapshot is gone", async () => {
  const id = "771122";
  await seed(id, [publicPrice, { final: 0, discount: 100 }], 1);
  await env.DB.prepare("DELETE FROM game_price_snapshot WHERE product_id = ? AND observed_at = ?")
    .bind(id, at(1))
    .run();
  const { key } = await createAccount({ plan: "pro" });
  const path = `/v1/prices/steam/${id}`;
  expect(await (await call(path + "?region=us", { key })).json()).toMatchObject({
    prices: [{ lows: { allTime: lows(0, 1).allTime } }],
  });
  expect(await (await call(path + "/lows?region=us", { key })).json()).toMatchObject({
    currencies: [{ allTime: { finalMinor: 0 }, days90: { finalMinor: 0 } }],
  });
});

it("keeps a product tracked without publishing a malformed minimum when no snapshot survives", async () => {
  const id = "771123";
  await seed(id, [badDiscount], 0);
  await env.DB.prepare("DELETE FROM game_price_snapshot WHERE product_id = ?").bind(id).run();
  const prices = await readCurrentPrices(
    env,
    steamAdapter,
    [id],
    ["us"],
    Date.now(),
    "omit",
    undefined,
    false,
  );
  expect(prices.get(id)?.[0].lows?.allTime).toBeNull();
  const { key } = await createAccount({ plan: "pro" });
  const response = await call(`/v1/prices/steam/${id}/lows?region=us`, { key });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ currencies: [] });
});

it("preserves a proven all-time low when older history is truncated", async () => {
  const ids = ["771124", "771125"];
  await seed(ids[0], [publicPrice, valid, publicPrice], 1);
  await seed(ids[1], [publicPrice, badDiscount, publicPrice], 1);
  await env.DB.prepare(
    "DELETE FROM game_price_snapshot WHERE product_id IN (?, ?) AND observed_at = ?",
  )
    .bind(...ids, first)
    .run();
  const prices = await readCurrentPrices(env, steamAdapter, ids, ["us"], Date.now());
  expect(prices.get(ids[0])?.[0].lows?.allTime).toEqual(lows(1000, 1).allTime);
  expect(prices.get(ids[1])?.[0].lows).toMatchObject({
    allTime: null,
    months3: { finalMinor: 1500 },
    months12: { finalMinor: 1500 },
  });
});

async function prune(id: string, index: number) {
  await env.DB.prepare("DELETE FROM game_price_snapshot WHERE product_id = ? AND observed_at = ?")
    .bind(id, at(index))
    .run();
}

it.each([
  ["771126", []],
  ["771132", [malformed]],
] as const)(
  "does not promote a higher retained price over a pruned giveaway for %s",
  async (id, ties) => {
    const game = "00000000-0000-4000-8000-000000" + id;
    await seed(
      id,
      [{ final: 0, discount: 100 }, ...ties, { final: 1600, discount: 20 }, publicPrice],
      0,
    );
    await mapGame(id, game);
    await prune(id, 0);
    const { key } = await createAccount({ plan: "pro" });
    const get = async (path: string) => (await call(path + "?region=us", { key })).json();
    const prices = `/v1/games/${game}/prices`;
    expect.soft(await get(prices)).toMatchObject({
      data: { offers: [{ lows: { allTime: null } }], summary: [{ historicalLow: null }] },
    });
    expect.soft(await get(`/v1/prices/steam/${id}/lows`)).toMatchObject({ currencies: [] });
    expect.soft(await get(prices + "/lows")).toMatchObject({ data: { stores: [], summary: [] } });
  },
);

it("checks the amount at low_since and includes a missing latest recurrence proven by current", async () => {
  const ids = ["771127", "771128", "771129"];
  await seed(ids[0], [valid, publicPrice], 0);
  await env.DB.prepare("UPDATE price_current SET low_minor = 500 WHERE product_id = ?")
    .bind(ids[0])
    .run();
  await seed(ids[1], [valid, badDiscount, valid], 0);
  await seed(ids[2], [malformed, valid, publicPrice, valid], 0);
  await prune(ids[1], 2);
  await prune(ids[2], 3);
  for (const windows of [true, false]) {
    const prices = await readCurrentPrices(
      env,
      steamAdapter,
      ids,
      ["us"],
      Date.now(),
      "omit",
      undefined,
      windows,
    );
    for (const [i, start] of [0, 2, 3].entries()) {
      const expected = lows(1000, start);
      expect
        .soft(prices.get(ids[i])?.[0].lows, ids[i])
        .toMatchObject(windows ? expected : { allTime: expected.allTime });
    }
  }
});

it("uses the retained amount without dating the start of a pruned run", async () => {
  const id = "771130";
  const game = "00000000-0000-4000-8000-000000771130";
  await seed(id, [valid, valid, { final: 1600, discount: 20 }, publicPrice], 0);
  await mapGame(id, game);
  await prune(id, 0);
  const { key } = await createAccount({ plan: "pro" });
  const drops = [];
  for await (const drop of priceRows(env.DB, Date.now(), { d1_rows_read: 0 })) drops.push(drop);
  expect(drops.find((drop) => drop.store_product_id === id)).toMatchObject({
    previous_minor: 1600,
    final_minor: 1500,
    observed_at: new Date(at(3)).toISOString(),
  });
  const allTime = { ...lows(1000, 1).allTime, sinceExact: false };
  const expected = {
    offers: [{ lows: { allTime } }],
    summary: [{ historicalLow: { finalMinor: 1000, since: null } }],
  };
  expect
    .soft(await (await call(`/v1/games/${game}/prices?region=us`, { key })).json())
    .toMatchObject({ data: expected });
  const batch = await call("/v1/games/prices", {
    key,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [game], region: "us" }),
  });
  expect.soft(await batch.json()).toMatchObject({ items: [{ prices: expected }] });
  expect
    .soft(await (await call(`/v1/prices/steam/${id}/lows?region=us`, { key })).json())
    .toMatchObject({ currencies: [{ allTime: { finalMinor: 1000, observedAt: allTime.since } }] });
});

it("does not turn a later confirmation of a missing recurrence into its exact start", async () => {
  const id = "771131";
  await seed(id, [valid, publicPrice, valid, valid], 2);
  await prune(id, 2);
  const low = { ...lows(1000, 3).allTime, sinceExact: false };
  const prices = await readCurrentPrices(env, steamAdapter, [id], ["us"], Date.now());
  expect(prices.get(id)?.[0].lows).toMatchObject({ allTime: low, months3: low, months12: low });
});

it.each([
  ["771133", [publicPrice, valid, malformed, publicPrice], 2],
  ["771134", [malformed, valid, publicPrice], 0],
] as const)(
  "keeps an interrupted correction unknown across retries for %s",
  async (id, rows, cached) => {
    await seed(id, rows, cached);
    const game = "00000000-0000-4000-8000-000000" + id;
    await mapGame(id, game);
    const { key } = await createAccount({ plan: "pro" });
    const product = `/v1/prices/steam/${id}`;
    for (const attempt of [1, 2]) {
      await prune(id, 1);
      // A fresh cache key forces both attempts through D1.
      const origin = `https://retry-${attempt}.test`;
      const get = async (path: string) => {
        const response = await call(path + "?region=us", { key, origin });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await get(product + "/history")).toMatchObject({
        changes: rows
          .map((row, i) => ({
            observedAt: new Date(at(i)).toISOString(),
            price: row === malformed ? null : { finalMinor: row.final },
          }))
          .filter((_, i) => i !== 1)
          .reverse(),
      });
      const lows = { allTime: null, months3: null, months12: null };
      expect
        .soft(await get(product))
        .toMatchObject({ prices: [{ price: { finalMinor: 1500 }, lows }] });
      expect.soft(await get(product + "/lows")).toMatchObject({ currencies: [] });
      expect.soft(await get(`/v1/games/${game}/prices`)).toMatchObject({
        data: { offers: [{ lows }], summary: [{ historicalLow: null }] },
      });
      expect.soft(await get(`/v1/games/${game}/prices/lows`)).toMatchObject({
        data: { stores: [], summary: [] },
      });
      const batch = await call("/v1/games/prices", {
        key,
        origin,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [game], region: "us" }),
      });
      expect.soft(await batch.json()).toMatchObject({
        items: [
          { prices: { offers: [{ lows: { allTime: null } }], summary: [{ historicalLow: null }] } },
        ],
      });
    }

    await snapshot().bind(id, at(1), 2000, 1000, 50, "store_api", "USD").run();
    expect(
      (await readCurrentPrices(env, steamAdapter, [id], ["us"], Date.now())).get(id)?.[0].lows,
    ).toMatchObject(lows(1000, 1));
    expect(await (await call(product + "/lows?region=us", { key })).json()).toMatchObject({
      currencies: [{ allTime: { finalMinor: 1000 }, days90: { finalMinor: 1000 } }],
    });
  },
);

it.each([
  ["771135", [malformed, publicPrice]],
  ["771136", [publicPrice]],
] as const)(
  "never publishes a higher low than the valid current price at a conflicting timestamp for %s",
  async (id, rows) => {
    await seed(id, rows, 0);
    await env.DB.prepare(
      "UPDATE price_current SET final_minor = 1000, discount_percent = 50 WHERE product_id = ?",
    )
      .bind(id)
      .run();
    const { key } = await createAccount({ plan: "pro" });
    const path = `/v1/prices/steam/${id}`;
    expect.soft(await (await call(path + "?region=us", { key })).json()).toMatchObject({
      prices: [
        { price: { finalMinor: 1000 }, lows: { allTime: null, months3: null, months12: null } },
      ],
    });
    const prices = await readCurrentPrices(
      env,
      steamAdapter,
      [id],
      ["us"],
      Date.now(),
      "omit",
      undefined,
      false,
    );
    expect.soft(prices.get(id)?.[0].lows?.allTime).toBeNull();
    expect
      .soft(await (await call(path + "/lows?region=us", { key })).json())
      .toMatchObject({ currencies: [] });
  },
);

it("keeps corroborated, lower and unrelated prices after correction", async () => {
  const ids = ["771137", "771138", "771139", "771140"];
  await seed(ids[0], [malformed, valid, valid, publicPrice], 0);
  await seed(ids[1], [malformed, valid, { final: 0, discount: 100 }, publicPrice], 0);
  await seed(ids[2], [malformed, { ...valid, currency: "CAD" }, publicPrice], 0);
  await seed(ids[3], [malformed, affiliate, publicPrice], 0);
  for (const id of ids) await prune(id, 1);
  const tie = { ...lows(1000, 2).allTime, sinceExact: false };
  const expected = [
    { allTime: tie, months3: tie, months12: tie },
    lows(0, 2),
    lows(1500, 2),
    lows(1500, 2),
  ];
  const prices = await readCurrentPrices(env, steamAdapter, ids, ["us"], Date.now());
  expect(ids.map((id) => prices.get(id)?.[0].lows)).toMatchObject(expected);
  const { key } = await createAccount({ plan: "pro" });
  for (const [i, id] of ids.entries()) {
    const low = {
      finalMinor: expected[i].allTime.finalMinor,
      observedAt: expected[i].allTime.since,
    };
    expect(
      await (await call(`/v1/prices/steam/${id}/lows?region=us`, { key })).json(),
    ).toMatchObject({ currencies: [{ currency: "USD", allTime: low, days90: low }] });
  }
});

it("withholds only the affected sale low when an earlier cheaper price survives", async () => {
  const id = "771141";
  await env.DB.prepare(`INSERT INTO price_sale_event (id, store, starts_at, ends_at)
    VALUES ('correction', 'steam', ?, ?)`)
    .bind(at(1), at(5))
    .run();
  await seed(id, [{ final: 500, discount: 75 }, malformed, valid, publicPrice], 1);
  await prune(id, 2);
  const { key } = await createAccount({ plan: "pro" });
  const path = `/v1/prices/steam/${id}/lows?region=us&event=correction`;
  const low = { finalMinor: 500, observedAt: new Date(first).toISOString() };
  expect(await (await call(path, { key })).json()).toMatchObject({
    currencies: [{ allTime: low, days90: low, saleEvent: { low: null } }],
  });
});

it.each([
  ["771151", 0],
  ["771152", 2],
] as const)("limits a pruned USD bound to its currency run for %s", async (id, deleted) => {
  const cad = { ...publicPrice, currency: "CAD" };
  await seed(
    id,
    [
      deleted === 0 ? valid : publicPrice,
      cad,
      deleted === 2 ? valid : publicPrice,
      malformed,
      publicPrice,
    ],
    3,
  );
  const { key } = await createAccount({ plan: "pro" });
  const expected = deleted === 0 ? lows(1500, 4).allTime : null;
  for (const attempt of [1, 2]) {
    await prune(id, deleted);
    const origin = `https://currency-${attempt}.test`;
    const path = `/v1/prices/steam/${id}`;
    const response = await call(path + "?region=us", { key, origin });
    expect(await response.json()).toMatchObject({
      prices: [{ lows: { allTime: expected, months3: null, months12: null } }],
    });
    const dedicated = await call(path + "/lows?region=us", { key, origin });
    expect(await dedicated.json()).toMatchObject({
      currencies: [{ currency: "CAD", allTime: { finalMinor: 1500 } }],
    });
    const batch = await readCurrentPrices(
      env,
      steamAdapter,
      [id],
      ["us"],
      Date.now(),
      "omit",
      undefined,
      false,
    );
    expect(batch.get(id)?.[0].lows?.allTime).toEqual(expected);
  }
});

it("withholds even a sellable-marked affiliate-only price on public reads", async () => {
  const id = "771153";
  await seed(id, [affiliate], 0);
  const { key } = await createAccount({ plan: "pro" });
  const path = `/v1/prices/steam/${id}`;
  for (const attempt of [1, 2]) {
    const origin = `https://affiliate-${attempt}.test`;
    expect(await (await call(path + "?region=us", { key, origin })).json()).toMatchObject({
      prices: [
        {
          status: "no_price",
          price: null,
          lows: { trackedSince: null, allTime: null, months3: null, months12: null },
        },
      ],
    });
    for (const suffix of ["/history", "/lows"])
      expect((await call(path + suffix + "?region=us", { key, origin })).status).toBe(404);
  }
});

function refreshUsd(id: string, index: number, finalMinor = 1600) {
  return applyOffers(env, steamAdapter, {
    region: "us",
    checkKey: "product:" + id,
    fetchedAt: at(index),
    offers: [
      {
        productId: id,
        status: "priced",
        currency: "USD",
        initialMinor: 2000,
        finalMinor,
        discountPercent: 100 - finalMinor / 20,
      },
    ],
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: id + index,
  });
}

it("repairs a malformed cache within the latest currency run on refresh", async () => {
  const id = "771154";
  await seed(id, [valid, { ...publicPrice, currency: "CAD" }, malformed, publicPrice], 2);
  await refreshUsd(id, 4);
  expect(
    await env.DB.prepare("SELECT low_minor,low_since FROM price_current WHERE product_id=?")
      .bind(id)
      .first(),
  ).toEqual({ low_minor: 1500, low_since: at(3) });
});

it("keeps historical and rolling USD lows across a reset while an interrupted correction blocks the new run", async () => {
  const id = "771155";
  const earlier = { final: 500, discount: 75 };
  await env.DB.prepare(
    "INSERT INTO price_sale_event (id,store,starts_at,ends_at) VALUES ('reset','steam',?,?)",
  )
    .bind(at(2), at(6))
    .run();
  await seed(id, [earlier, { ...publicPrice, currency: "CAD" }, valid, malformed, publicPrice], 3);
  const { key } = await createAccount({ plan: "pro" });
  for (const attempt of [1, 2]) {
    await prune(id, 2);
    const origin = `https://after-reset-${attempt}.test`;
    const path = `/v1/prices/steam/${id}`;
    const rolling = lows(500, 0).months3;
    expect(await (await call(path + "?region=us", { key, origin })).json()).toMatchObject({
      prices: [{ lows: { allTime: null, months3: rolling, months12: rolling } }],
    });
    const low = { finalMinor: 500, observedAt: rolling.since };
    expect(
      await (await call(path + "/lows?region=us&event=reset", { key, origin })).json(),
    ).toMatchObject({
      currencies: expect.arrayContaining([
        expect.objectContaining({
          currency: "USD",
          allTime: expect.objectContaining(low),
          days90: expect.objectContaining(low),
          saleEvent: expect.objectContaining({ low: null }),
        }),
      ]),
    });
  }
});

it("does not revive an earlier USD low after pruning the currency transition", async () => {
  const id = "771156";
  const cad = { ...publicPrice, currency: "CAD" };
  await seed(id, [valid, cad, publicPrice, malformed, publicPrice], 3);
  const rolling = lows(1000, 0).months3;
  for (const delay of [0, 60_000]) {
    await prune(id, 1);
    for (const windows of [true, false]) {
      const prices = await readCurrentPrices(
        env,
        steamAdapter,
        [id],
        ["us"],
        Date.now() + delay,
        "omit",
        undefined,
        windows,
      );
      expect.soft(prices.get(id)?.[0].lows).toMatchObject({
        allTime: null,
        months3: windows ? rolling : null,
        months12: windows ? rolling : null,
      });
    }
  }
  await snapshot().bind(id, at(1), 2000, cad.final, cad.discount, "store_api", cad.currency).run();
  const restored = await readCurrentPrices(env, steamAdapter, [id], ["us"], Date.now());
  expect(restored.get(id)?.[0].lows).toMatchObject({
    allTime: lows(1500, 4).allTime,
    months3: rolling,
    months12: rolling,
  });
});

it("recovers legacy lows shortened by affiliate or invalid currency resets", async () => {
  const db = env.UNMIGRATED_DB;
  const legacy = env.TEST_MIGRATIONS.filter(
    (m) => m.name < "0075" && !/^007[34]_price_/.test(m.name),
  );
  await applyD1Migrations(db, legacy);
  const feed = { ...publicPrice, currency: "CAD", route: "affiliate_feed" };
  const unsupported = { ...publicPrice, currency: "ZZZ" };
  const invalid = { ...publicPrice, currency: "CAD", discount: 5 };
  const ids = ["771200", "771201", "771202"];
  for (const [index, reset] of [feed, unsupported, invalid].entries())
    await seed(ids[index], [valid, reset, publicPrice], 2, db);

  const resetIds = ["771501", "771502", "771503"];
  const resets = [unsupported, invalid, { ...publicPrice, currency: "CAD" }];
  for (const [index, reset] of resets.entries())
    await seed(resetIds[index], [valid, reset, { final: 1800, discount: 10 }, publicPrice], 3, db);

  // A later genuine CAD reset may survive only as a candidate when
  // the malformed row is cheaper and owns the lifetime minimum.
  const retained = "771504";
  const masked = "771505";
  const deletedMinimum = "771506";
  const cadIds = [retained, masked, deletedMinimum];
  const usd = { final: 1800, discount: 10 };
  const reset = { ...usd, currency: "CAD" };
  for (const id of cadIds) {
    const malformedCad = id === deletedMinimum ? { ...invalid, final: 2000 } : invalid;
    await seed(id, [valid, malformedCad, reset, usd, publicPrice], 4, db);
    if (id !== retained)
      await db
        .prepare("DELETE FROM game_price_snapshot WHERE product_id = ? AND observed_at = ?")
        .bind(id, at(2))
        .run();
  }
  // The cheaper malformed CAD row displaced both records of the genuine reset.
  const overwritten = "771507";
  await seed(overwritten, [valid, reset, invalid, usd, publicPrice], 4, db);
  await db
    .prepare("DELETE FROM game_price_snapshot WHERE product_id = ? AND observed_at = ?")
    .bind(overwritten, at(1))
    .run();
  const mixed = "771508";
  await seed(mixed, [valid, unsupported, invalid, usd, publicPrice], 4, db);
  const laterIds = [...resetIds, ...cadIds, overwritten, mixed];
  await applyD1Migrations(db, env.TEST_MIGRATIONS);

  for (const days of [0, 400])
    for (const view of ["omit", "serve"] as const)
      for (const windows of [false, true]) {
        const prices = await readCurrentPrices(
          { DB: db },
          steamAdapter,
          laterIds,
          ["us"],
          at(10) + days * 86400000,
          view,
          undefined,
          windows,
        );
        const amounts = laterIds.map((id) => prices.get(id)?.[0].lows?.allTime?.finalMinor);
        expect
          .soft(amounts, [days, view, windows].join(" "))
          .toEqual([1000, 1500, 1500, 1500, 1500, 1500, 1500, 1500]);
      }

  async function check() {
    for (const windows of [false, true])
      for (const view of ["omit", "serve"] as const) {
        const prices = await readCurrentPrices(
          { DB: db },
          steamAdapter,
          ids,
          ["us"],
          at(10),
          view,
          undefined,
          windows,
        );
        for (const id of ids) {
          const low = lows(1000, 0).allTime;
          expect.soft(prices.get(id)?.[0].lows, id + " " + view + " " + windows).toMatchObject({
            allTime:
              id === ids[2] || (id === ids[0] && view === "serve") ? lows(1500, 2).allTime : low,
            months3: windows ? low : null,
            months12: windows ? low : null,
          });
        }
      }
  }

  await check();
  const remove = db
    .prepare("DELETE FROM game_price_snapshot WHERE product_id=? AND observed_at=?")
    .bind(ids[0], at(1));
  const restore = snapshot(db).bind(ids[0], at(1), 2000, 1500, 25, "affiliate_feed", "CAD");
  await expect(db.batch([remove, restore, restore])).rejects.toThrow(/UNIQUE/);
  const links = db
    .prepare("SELECT count(*) AS n FROM price_currency_change WHERE product_id=? AND internal=1")
    .bind(ids[0]);
  expect(await links.first<number>("n")).toBe(2);
  await check();
  await remove.run();
  await check();
  await restore.run();
  await check();
});

it("requires evidence of the currency run across the gap tracking upgrade", async () => {
  const db = env.UNMIGRATED_DB;
  const legacy = env.TEST_MIGRATIONS.filter((m) => m.name < "0073");
  await applyD1Migrations(db, legacy);
  const id = "771157";
  const retained = "771158";
  const cad = { ...publicPrice, currency: "CAD" };
  for (const product of [id, retained])
    await seed(product, [valid, cad, publicPrice, malformed, publicPrice], 3, db);
  const remove = db
    .prepare("DELETE FROM game_price_snapshot WHERE product_id=? AND observed_at=?")
    .bind(id, at(1));
  await remove.run();
  const stale = "771165";
  await seed(stale, currencyHistory(3002, "CAD"), 0, db);
  const feed = { ...cad, route: "affiliate_feed" };
  const current = { final: 1600, discount: 20 };
  await seed("771196", [valid, feed, current], 2, db);
  await seed("771197", [valid, cad, feed, current], 3, db);
  await db
    .prepare("DELETE FROM game_price_snapshot WHERE product_id='771197' AND observed_at=?")
    .bind(at(1))
    .run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await seed("771196", [valid, feed, current], 2);
  await checkViews("771196", 1000, 1600);
  await checkViews("771196", 1000, 1600, db);
  // A deleted public CAD reset leaves a lifetime minimum but no replayable point.
  await checkViews("771197", null, 1600, db);
  for (const windows of [false, true]) {
    const prices = await readCurrentPrices(
      { DB: db },
      steamAdapter,
      [stale],
      ["us"],
      at(3004),
      "omit",
      undefined,
      windows,
    );
    expect.soft(prices.get(stale)?.[0].lows?.allTime).toBeNull();
  }
  const rolling = lows(1000, 0).months3;
  const recovered = lows(1500, 4).allTime;
  async function check(restored: boolean, delay: number) {
    for (const windows of [false, true]) {
      const prices = await readCurrentPrices(
        { ...env, DB: db },
        steamAdapter,
        [id, retained],
        ["us"],
        Date.now() + delay,
        "omit",
        undefined,
        windows,
      );
      for (const product of [id, retained])
        expect.soft(prices.get(product)?.[0].lows).toMatchObject({
          allTime: restored || product === retained ? recovered : null,
          months3: windows ? rolling : null,
          months12: windows ? rolling : null,
        });
    }
  }
  await check(false, 0);
  await check(false, 86400000);
  const refresh = (index: number, finalMinor: number) =>
    applyOffers({ ...env, DB: db }, steamAdapter, {
      region: "us",
      checkKey: "product:" + id,
      fetchedAt: at(index),
      offers: [
        {
          productId: id,
          status: "priced",
          currency: "USD",
          initialMinor: 2000,
          finalMinor,
          discountPercent: 100 - finalMinor / 20,
        },
      ],
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: id + index,
    });
  // A refresh between deletion and restoration must not cement the old USD low.
  await refresh(5, 1600);
  await check(false, 86400000);
  await snapshot(db).bind(id, at(1), 2000, 1500, 25, "store_api", "CAD").run();
  await check(true, 86400000);
  await remove.run();
  await remove.run();
  await check(false, 86400000);

  await refresh(6, 500);
  for (const windows of [false, true]) {
    const prices = await readCurrentPrices(
      { ...env, DB: db },
      steamAdapter,
      [id],
      ["us"],
      Date.now() + 86400000,
      "omit",
      undefined,
      windows,
    );
    expect(prices.get(id)?.[0].lows?.allTime).toEqual(lows(500, 6).allTime);
  }
});

it("keeps a pruned reset from poisoning refresh through repeated recovery", async () => {
  const id = "771159";
  const retained = "771160";
  const cad = { ...publicPrice, currency: "CAD" };
  for (const product of [id, retained])
    await seed(product, [valid, cad, publicPrice, malformed, publicPrice], 3);
  const cache = env.DB.prepare("SELECT low_minor, low_since FROM price_current WHERE product_id=?");
  const recovered = lows(1500, 4).allTime;
  const rolling = lows(1000, 0).months3;
  async function check(restored: boolean) {
    for (const windows of [false, true]) {
      const prices = await readCurrentPrices(
        env,
        steamAdapter,
        [id, retained],
        ["us"],
        at(5) + 86400000,
        "omit",
        undefined,
        windows,
      );
      for (const product of [id, retained])
        expect.soft(prices.get(product)?.[0].lows).toMatchObject({
          allTime: restored || product === retained ? recovered : null,
          months3: windows ? rolling : null,
          months12: windows ? rolling : null,
        });
    }
  }

  await prune(id, 1);
  await refreshUsd(id, 5);
  await refreshUsd(retained, 5);
  expect.soft(await cache.bind(retained).first()).toEqual({ low_minor: 1500, low_since: at(4) });
  expect.soft(await cache.bind(id).first()).toEqual({ low_minor: 0, low_since: at(3) });
  for (let attempt = 0; attempt < 2; attempt++) {
    await prune(id, 1);
    await check(false);
    await snapshot().bind(id, at(1), 2000, 1500, 25, "store_api", "CAD").run();
    await check(true);
  }
  await refreshUsd(id, 6, 1700);
  expect(await cache.bind(id).first()).toEqual({ low_minor: 1500, low_since: at(4) });
  await check(true);
});

it("withholds a previously repaired cache that predates a restored reset", async () => {
  const id = "771161";
  await seed(
    id,
    [valid, { ...publicPrice, currency: "CAD" }, publicPrice, malformed, publicPrice],
    0,
  );
  for (const windows of [false, true]) {
    const prices = await readCurrentPrices(
      env,
      steamAdapter,
      [id],
      ["us"],
      at(5) + 86400000,
      "omit",
      undefined,
      windows,
    );
    expect.soft(prices.get(id)?.[0].lows?.allTime).toBeNull();
  }
});

function currencyHistory(count: number, currency: string) {
  const tail = Array.from({ length: count - 3 }, (_, i) =>
    i % 2 ? { final: 1700, discount: 15 } : { final: 1600, discount: 20 },
  );
  return [valid, { ...publicPrice, currency }, publicPrice, malformed, publicPrice, ...tail];
}

it("ignores an invalid observation between currencies even when removed", async () => {
  const id = "771166";
  await seed(id, [valid, malformed, { ...publicPrice, currency: "CAD" }, publicPrice], 0);
  await prune(id, 1);
  const prices = await readCurrentPrices(
    env,
    steamAdapter,
    [id],
    ["us"],
    at(4),
    "omit",
    undefined,
    false,
  );
  expect(prices.get(id)?.[0].lows?.allTime).toBeNull();
});

it.each([24, 25, 26, 51, 512, 3002])(
  "remembers a restored CAD reset after %i newer observations",
  async (count) => {
    const id = String(800000 + count);
    const control = String(810000 + count);
    const db = env.DB;
    for (const product of [id, control]) {
      await seed(product, currencyHistory(count, product === id ? "CAD" : "USD"), 0);
    }
    const remove = db
      .prepare("DELETE FROM game_price_snapshot WHERE product_id=? AND observed_at=?")
      .bind(id, at(1));
    const restore = snapshot(db).bind(id, at(1), 2000, 1500, 25, "store_api", "CAD");
    async function check(stage: string) {
      for (const windows of [false, true]) {
        const prices = await readCurrentPrices(
          { DB: db },
          steamAdapter,
          [id, control],
          ["us"],
          at(count + 2) + 86400000,
          "omit",
          undefined,
          windows,
        );
        expect.soft(prices.get(id)?.[0].lows?.allTime, stage + " windows=" + windows).toBeNull();
        expect.soft(prices.get(control)?.[0].lows?.allTime?.finalMinor).toBe(1000);
        if (windows && count <= 512)
          expect
            .soft(prices.get(id)?.[0].lows)
            .toMatchObject({ months3: lows(1000, 0).months3, months12: lows(1000, 0).months12 });
      }
    }
    await check("initial");
    for (let cycle = 0; cycle < 2; cycle++) {
      await remove.run();
      await check("pruned");
      await expect(db.batch([restore, restore])).rejects.toThrow(/UNIQUE/);
      expect(
        await db
          .prepare("SELECT 1 FROM price_history_gap WHERE product_id=? AND observed_at=?")
          .bind(id, at(1))
          .first(),
      ).not.toBeNull();
      await check("interrupted");
      await restore.run();
      await check("restored " + cycle);
    }
  },
);

it("keeps a stale USD low withheld across ordinary refreshes", async () => {
  const id = "771164";
  await seed(
    id,
    [valid, { ...publicPrice, currency: "CAD" }, publicPrice, malformed, publicPrice],
    0,
  );
  for (let i = 5; i <= 53; i++) await refreshUsd(id, i, i % 2 ? 1600 : 1700);
  for (const windows of [false, true]) {
    const prices = await readCurrentPrices(
      env,
      steamAdapter,
      [id],
      ["us"],
      at(54),
      "omit",
      undefined,
      windows,
    );
    expect.soft(prices.get(id)?.[0].lows?.allTime).toBeNull();
  }
});

async function checkViews(id: string, expected: number | null, internal = expected, db = env.DB) {
  for (const windows of [false, true])
    for (const view of ["omit", "serve"] as const) {
      const prices = await readCurrentPrices(
        { DB: db },
        steamAdapter,
        [id],
        ["us"],
        at(10) + 86400000,
        view,
        undefined,
        windows,
      );
      const actual = prices.get(id)?.[0].lows?.allTime;
      expect
        .soft(actual && actual.finalMinor, id + " " + view + " " + windows)
        .toBe(view === "serve" ? internal : expected);
    }
}

it("recovers a restored cheaper observation after refresh", async () => {
  const id = "771190";
  await seed(id, [publicPrice, valid, publicPrice], 1);
  const restore = snapshot().bind(id, at(1), 2000, 1000, 50, "store_api", "USD");
  for (const index of [3, 4]) {
    await prune(id, 1);
    await refreshUsd(id, index);
    await refreshUsd(id, index);
    await checkViews(id, null);
    await expect(env.DB.batch([restore, restore])).rejects.toThrow(/UNIQUE/);
    await checkViews(id, null);
    await restore.run();
    await checkViews(id, 1000);
  }
});

it("ignores an affiliate currency reset only in public history", async () => {
  const id = "771191";
  await seed(id, [valid, { ...publicPrice, currency: "CAD", route: "affiliate_feed" }], 1);
  for (const index of [2, 3]) {
    await refreshUsd(id, index);
    await checkViews(id, 1000, 1600);
  }
});

it("preserves the public low across pruning and interrupted affiliate restores", async () => {
  const id = "771194";
  await seed(id, [valid, { ...publicPrice, currency: "CAD", route: "affiliate_feed" }], 1);
  await refreshUsd(id, 2);
  const restore = snapshot().bind(id, at(1), 2000, 1500, 25, "affiliate_feed", "CAD");
  await checkViews(id, 1000, 1600);
  for (const index of [3, 10]) {
    await prune(id, 1);
    await checkViews(id, 1000, 1600);
    await refreshUsd(id, index);
    await refreshUsd(id, index);
    await expect(env.DB.batch([restore, restore])).rejects.toThrow(/UNIQUE/);
    await checkViews(id, 1000, 1600);
    await restore.run();
    await checkViews(id, 1000, 1600);
  }
});

it.each([malformed, affiliate, publicPrice])(
  "bounds predecessor reads after $final",
  async (row) => {
    const id = String(771192 + row.final);
    const start = Date.UTC(2025, 0, 1);
    await snapshot()
      .bind(id, start - 2, 2000, 1500, 25, "store_api", "USD")
      .run();
    await env.DB.prepare(`WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<1999)
      INSERT INTO game_price_snapshot
        (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
         state_key, source_route, fetch_step, api_sellable, source_ref)
      SELECT 'steam', ?1, 'us', ?2+i, 'priced', 'USD', 2000, ?3, ?4, 'fixture', ?5, 'direct', 1, 'fixture'
      FROM seq`)
      .bind(id, start, row.final, row.discount, "route" in row ? row.route : "store_api")
      .run();
    const { meta } = await snapshot()
      .bind(id, start + 3000, 2000, 1600, 20, "store_api", "USD")
      .run();
    console.log("predecessor", row.final, meta.rows_read, meta.rows_written);
    // A late CAD point must still link to the next eligible USD point in each view.
    const transition = snapshot().bind(id, start - 1, 2000, 1500, 25, "store_api", "CAD");
    for (let cycle = 0; cycle < 2; cycle++) {
      const insert = await transition.run();
      const links = await env.DB.prepare(
        "SELECT observed_at FROM price_currency_change WHERE product_id=? AND currency='USD' ORDER BY internal",
      )
        .bind(id)
        .raw();
      expect(links).toEqual([
        [row === publicPrice ? start : start + 3000],
        [row === malformed ? start + 3000 : start],
      ]);
      const remove = await env.DB.prepare(
        "DELETE FROM game_price_snapshot WHERE store='steam' AND product_id=? AND region='us' AND observed_at=?",
      )
        .bind(id, start - 1)
        .run();
      console.log("late transition", row.final, insert.meta.rows_read, remove.meta.rows_read);
      expect.soft(insert.meta.rows_read).toBeLessThan(150);
      expect.soft(remove.meta.rows_read).toBeLessThan(150);
    }
    expect(meta.rows_read).toBeLessThan(100);
    expect(meta.rows_written).toBe(row === malformed ? 6 : row === affiliate ? 5 : 4);
  },
);

it("bounds early corrections across alternating currencies in both histories", async () => {
  // The first EUR insert writes both lifetime and winter sale minima (0028).
  const first = Date.parse("2026-12-24T00:00:00Z");
  const id = "771193";
  await env.DB.prepare(`WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<5999)
    INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
    SELECT 'steam', ?1, 'us', ?2+2*i, 'priced', CASE i%2 WHEN 0 THEN 'USD' ELSE 'CAD' END,
      2000, 1500, 25, 'fixture', 'store_api', 'direct', 1, 'fixture' FROM seq`)
    .bind(id, first)
    .run();
  const insert = snapshot().bind(id, first + 1, 2000, 1500, 25, "store_api", "EUR");
  const remove = env.DB.prepare(
    "DELETE FROM game_price_snapshot WHERE store='steam' AND product_id=? AND region='us' AND observed_at=?",
  ).bind(id, first + 1);
  const links = env.DB.prepare(
    "SELECT internal, observed_at, previous_at FROM price_currency_change WHERE store='steam' AND product_id=? AND region='us' AND observed_at<=? ORDER BY internal, observed_at",
  ).bind(id, first + 2);
  for (let cycle = 0; cycle < 2; cycle++) {
    await expect(env.DB.batch([insert, insert])).rejects.toThrow(/UNIQUE/);
    expect(await links.raw()).toEqual([0, 1].map((mode) => [mode, first + 2, first]));
    for (const op of [insert, remove]) {
      const { meta } = await op.run();
      console.log("correction", meta.rows_read, meta.rows_written);
      expect(meta.rows_written).toBe(op === remove ? 9 : cycle === 0 ? 12 : 10);
      expect.soft(meta.rows_read).toBeLessThan(150);
      expect(await links.raw()).toEqual(
        [0, 1].flatMap((mode) =>
          op === insert
            ? [
                [mode, first + 1, first],
                [mode, first + 2, first + 1],
              ]
            : [[mode, first + 2, first]],
        ),
      );
    }
  }
});

it("recovers a cheaper gap after interrupted malformed cache repair", async () => {
  const id = "771198";
  await seed(id, [publicPrice, valid, malformed, publicPrice], 2);
  const restore = snapshot().bind(id, at(1), 2000, 1000, 50, "store_api", "USD");
  for (const index of [4, 10]) {
    await prune(id, 1);
    if (index === 4) {
      await env.DB.prepare(`CREATE TRIGGER interrupt_repair BEFORE UPDATE ON price_current
        WHEN NEW.product_id='771198' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`).run();
      await expect(refreshUsd(id, index)).rejects.toThrow(/interrupted/);
      await env.DB.prepare("DROP TRIGGER interrupt_repair").run();
    }
    await refreshUsd(id, index);
    await refreshUsd(id, index);
    await checkViews(id, null);
    await expect(env.DB.batch([restore, restore])).rejects.toThrow(/UNIQUE/);
    await checkViews(id, null);
    await restore.run();
    await checkViews(id, 1000);
    const delayed = await readCurrentPrices(env, steamAdapter, [id], ["us"], at(10) + 86400000);
    expect(delayed.get(id)?.[0].lows).toMatchObject(lows(1000, 1));
  }
});

it("ignores unsupported currency resets", async () => {
  const id = "771195";
  await seed(id, [valid, { ...publicPrice, currency: "ZZZ" }, publicPrice], 0);
  await checkViews(id, 1000);
  await prune(id, 1);
  await checkViews(id, 1000);
  await snapshot().bind(id, at(1), 2000, 1500, 25, "store_api", "ZZZ").run();
  await checkViews(id, 1000);
});

it("keeps the migration currency filter aligned with price validation", async () => {
  const sql = await env.DB.prepare(
    "SELECT sql FROM sqlite_schema WHERE name='price_low_observation'",
  ).first<string>("sql");
  expect(sql?.match(/'[A-Z]{3}'/g)?.sort()).toEqual(
    Object.keys(CURRENCY_EXPONENT)
      .map((code) => `'${code}'`)
      .sort(),
  );
});
