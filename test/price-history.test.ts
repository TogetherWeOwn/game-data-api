import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { DAY_MS } from "../src/prices/engine";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { BASE, call, createAccount, migrate } from "./helpers";

const now = Date.now();
const daysAgo = (days: number) => now - days * DAY_MS;
const occurred = (days: number) => new Date(daysAgo(days)).toISOString();
const keys: Record<string, string> = {};
const game = "00000000-0000-4000-8000-000000000101";
const merged = "00000000-0000-4000-8000-000000000102";
const productPath = (productId: string, route: "history" | "lows" = "lows") =>
  `/v1/prices/steam/${productId}/${route}?region=us`;
const gamePath = `/v1/games/${merged}/prices/lows?region=us`;

beforeAll(async () => {
  await migrate();
  for (const plan of ["free", "starter", "pro", "business"])
    keys[plan] = (await createAccount({ plan })).key;
  await env.DB.prepare(`INSERT INTO price_sale_event (id, store, starts_at, ends_at) VALUES
    ('history-test', 'steam', ?1, ?2), ('history-future', 'steam', ?3, ?4), ('history-gog', 'gog', ?1, ?2)`)
    .bind(daysAgo(15), daysAgo(5), daysAgo(-1), daysAgo(-2))
    .run();
});

function snapshot(
  productId: string,
  age: number,
  finalMinor: number | null,
  options: {
    store?: string;
    currency?: string;
    initial?: number;
    discount?: number;
    sellable?: number;
    source?: string;
    ends?: number;
    db?: D1Database;
  } = {},
) {
  const {
    store = "steam",
    currency = "USD",
    initial = 1_000,
    discount,
    sellable = 1,
    source = "store_api",
    ends,
    db = env.DB,
  } = options;
  return db
    .prepare(`INSERT INTO game_price_snapshot (
    store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
    sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES (?, ?, 'us', ?, ?, ?, ?, ?, ?, ?, 'state', ?, 'direct', ?, 'synthetic/raw')`)
    .bind(
      store,
      productId,
      daysAgo(age),
      finalMinor === null ? "unavailable" : "priced",
      finalMinor === null ? null : currency,
      finalMinor === null ? null : initial,
      finalMinor,
      finalMinor === null
        ? null
        : (discount ?? Math.floor((100 * (initial - finalMinor)) / initial)),
      ends ?? null,
      source,
      sellable,
    );
}

async function get<T = unknown>(path: string, plan = "starter"): Promise<T> {
  const response = await call(path, { key: keys[plan] });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json<T>();
}

it("exposes plan depths and enforces them across pages, regardless of earlier cursors or paid cache fills", async () => {
  await env.DB.batch([
    snapshot("1234801", 400, 900),
    snapshot("1234801", 200, 800),
    snapshot("1234801", 45, 600),
    snapshot("1234801", 6, 500),
    snapshot("1234801", 4, 25, { source: "affiliate_feed" }),
    snapshot("1234801", 3, 10, { sellable: 0 }),
    snapshot("1234801", 2, null),
    snapshot("1234802", 45, 300),
  ]);
  expect(await (await call("/v1/plans")).json()).toMatchObject({
    data: [
      { id: "free", priceHistoryDays: 7, historicalLows: false },
      { id: "starter", priceHistoryDays: 90, historicalLows: true },
      { id: "pro", priceHistoryDays: 365, historicalLows: true },
      { id: "business", priceHistoryDays: null, historicalLows: true },
    ],
  });
  const path = productPath("1234801", "history");
  for (const [plan, observations] of Object.entries({
    business: [2, 6, 45, 200, 400],
    pro: [2, 6, 45, 200],
    starter: [2, 6, 45],
    free: [2, 6],
  })) {
    const response = await get<{ changes: { observedAt: string }[]; next: number | null }>(
      path,
      plan,
    );
    expect(response.changes.map(({ observedAt }) => observedAt)).toEqual(
      observations.map(occurred),
    );
    expect(response.next).toBeNull();
  }
  const first = await get<{ next: number | null }>(`${path}&limit=1`, "free");
  expect(first.next).toBe(daysAgo(2));
  expect(await get(`${path}&limit=1&before=${first.next}`, "free")).toMatchObject({
    next: null,
    changes: [{ observedAt: occurred(6) }],
  });
  expect(await get(`${path}&before=${daysAgo(45)}`, "free")).toMatchObject({
    changes: [],
    next: null,
  });
  expect(await get(productPath("1234802", "history"), "free")).toMatchObject({
    changes: [],
    next: null,
  });
  for (const suffix of ["&before=-1", "&limit=1001"])
    expect((await call(path + suffix, { key: keys.free })).status).toBe(400);
  expect((await call(productPath("1234999", "history"), { key: keys.free })).status).toBe(404);
});

it("drops a cached point when it leaves the plan window, like a fresh read", async () => {
  const leaves = daysAgo(7) + 5_000;
  const point = (productId: string) =>
    env.DB.prepare(`INSERT INTO price_point (store, product_id, region, observed_at, check_key, state_key, status,
      currency, initial_minor, final_minor, discount_percent, source_ref, source_route, fetch_step, api_sellable,
      conflict) VALUES ('steam', ?1, 'us', ?2, 'hot', 'point', 'priced', 'USD', 1000, 700, 30, 'synthetic/raw',
      'store_api', 'direct', 1, 0)`).bind(productId, leaves);
  await env.DB.batch([snapshot("1234811", 1 / 24, 900), point("1234811"), point("1234812")]);
  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    const read = async (productId: string, origin: string) => {
      const response = await call(productPath(productId, "history"), { key: keys.free, origin });
      const { points } = await response.json<{ points?: { observedAt: string }[] }>();
      return { status: response.status, points };
    };
    for (const productId of ["1234811", "1234812"]) {
      vi.setSystemTime(now);
      const warm = `https://warm-${productId}.test`;
      expect((await read(productId, warm)).points).toHaveLength(1);
      for (const at of [now + 4_000, now + 10_000]) {
        vi.setSystemTime(at);
        expect(await read(productId, warm)).toEqual(
          await read(productId, `https://cold-${at}.test`),
        );
      }
      expect(await read(productId, warm)).toMatchObject({
        status: productId === "1234811" ? 200 : 404,
      });
    }
  } finally {
    vi.useRealTimers();
  }
});

it("serves attributed lows by store and currency, including mapped aliases and sale windows", async () => {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata, merged_into)
      VALUES (?1, 'secret-game', 'Private Title', 'private title', 'igdb', '{"cover":"private"}', NULL),
             (?2, 'old-game', 'Old Title', 'old title', 'igdb', '{}', ?1)`).bind(game, merged),
    env.DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('steam', '1234803', ?1), ('steam', '1234804', ?1), ('gog', '1234805', ?2), ('igdb', '4291', ?1)`).bind(
      game,
      merged,
    ),
    env.DB.prepare(
      "INSERT INTO store_product_slug (store, product_id, slug, observed_at) VALUES ('gog', '1234805', 'the_game', ?1)",
    ).bind(now),
    snapshot("1234803", 200, 100),
    snapshot("1234803", 150, 500),
    snapshot("1234803", 120, 400),
    snapshot("1234803", 30, 600),
    snapshot("1234803", 16, 300),
    snapshot("1234803", 12, 550),
    snapshot("1234803", 10, 250),
    snapshot("1234803", 9, 250),
    snapshot("1234803", 8, 1, { sellable: 0 }),
    snapshot("1234803", 7, 5, { source: "affiliate_feed" }),
    snapshot("1234803", 5, 200),
    snapshot("1234803", 4, 100, { currency: "CAD" }),
    snapshot("1234803", 2, null),
    snapshot("1234804", 25, 50, { ends: daysAgo(20) }),
    snapshot("1234804", 10, 1_000),
    snapshot("1234805", 6, 150, { store: "gog" }),
  ]);

  const product = productPath("1234803");
  for (const path of [product, gamePath]) {
    expect((await call(path)).status).toBe(401);
    const blocked = await call(path, { key: keys.free });
    expect(blocked.status).toBe(403);
    const referenceId = blocked.headers.get("X-Request-Id");
    expect(referenceId).toBeTruthy();
    expect(await blocked.json()).toEqual({
      error: {
        code: "entitlement_required",
        message:
          "Dedicated historical lows require Starter or higher. Upgrade your account, then retry with the same API key.",
        referenceId,
        help: `${BASE}/docs#historical-lows-upgrade`,
      },
    });
    expect(blocked.headers.has("X-Quota-Limit")).toBe(false);
  }
  const docs = await (await call("/docs")).text();
  expect(docs).toContain('id="historical-lows-upgrade"');
  expect(docs).toContain('href="/dashboard?plan=starter">Starter upgrade in the dashboard');
  expect(docs).toContain('href="/contact">contact support to upgrade');
  const response = await get<{ currencies: unknown[] }>(`${product}&event=history-test`);
  expect(response.currencies).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        currency: "USD",
        allTime: expect.objectContaining({ finalMinor: 100, observedAt: occurred(200) }),
        days90: expect.objectContaining({ finalMinor: 200, observedAt: occurred(5) }),
        saleEvent: {
          id: "history-test",
          startsAt: occurred(15),
          endsAt: occurred(5),
          low: expect.objectContaining({ finalMinor: 250, observedAt: occurred(9) }),
        },
      }),
      expect.objectContaining({
        currency: "CAD",
        allTime: expect.objectContaining({ finalMinor: 100 }),
        saleEvent: expect.objectContaining({ low: null }),
      }),
    ]),
  );
  const resolved = await get<{ data: { id: string; stores: unknown[]; summary: unknown[] } }>(
    `${gamePath}&event=history-test`,
  );
  expect(resolved.data.id).toBe(game);
  expect(resolved.data.stores).toHaveLength(4);
  expect(resolved.data.summary).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        currency: "USD",
        allTime: expect.objectContaining({ finalMinor: 50, storeName: "Steam" }),
        days90: expect.objectContaining({ finalMinor: 50, store: "steam" }),
        saleEvents: [
          expect.objectContaining({
            id: "history-test",
            low: expect.objectContaining({ finalMinor: 250 }),
          }),
        ],
      }),
      expect.objectContaining({
        currency: "CAD",
        days90: expect.objectContaining({ finalMinor: 100 }),
      }),
    ]),
  );
  expect(JSON.stringify(resolved)).not.toMatch(/igdb|Private Title|synthetic\/raw/i);
  const gog = await get<{ currencies: unknown[] }>("/v1/prices/gog/1234805/lows?region=us");
  expect(gog.currencies[0]).toMatchObject({
    allTime: { storeName: "GOG", storeUrl: expect.stringContaining("the_game"), finalMinor: 150 },
    saleEvent: { id: "history-gog", low: { finalMinor: 150 } },
  });
  expect(await get(productPath("1234804") + "&event=history-test")).toMatchObject({
    currencies: [{ saleEvent: { low: null } }],
  });
  for (const id of ["unknown", "history-future", "history-gog"]) {
    expect((await call(`${product}&event=${id}`, { key: keys.starter })).status).toBe(404);
  }
});

it("looks up rolling and sale carry-in prices and lets unavailable or private states interrupt them", async () => {
  await env.DB.batch([
    snapshot("1234806", 150, 40),
    snapshot("1234806", 100, 120),
    snapshot("1234806", 20, 350),
    snapshot("1234807", 150, 45),
    snapshot("1234807", 100, null),
    snapshot("1234808", 150, 55),
    snapshot("1234808", 100, 10, { sellable: 0 }),
    snapshot("1234808", 3, 205),
    snapshot("1234809", 14, null),
    snapshot("1234810", 14, 50, { sellable: 0 }),
  ]);
  expect(await get(`${productPath("1234806")}&event=history-test`)).toMatchObject({
    currencies: [
      {
        allTime: { finalMinor: 40 },
        days90: { finalMinor: 120, observedAt: occurred(100) },
        saleEvent: { low: { finalMinor: 350, observedAt: occurred(20) } },
      },
    ],
  });
  expect(await get(productPath("1234807"))).toMatchObject({
    currencies: [{ allTime: { finalMinor: 45 }, days90: null }],
  });
  expect(await get(productPath("1234808"))).toMatchObject({
    currencies: [{ allTime: { finalMinor: 55 }, days90: { finalMinor: 205 } }],
  });
  expect(await get(productPath("1234809"))).toMatchObject({ currencies: [] });
  expect((await call(productPath("1234810"), { key: keys.starter })).status).toBe(404);
  for (const path of [
    "/v1/games/invalid/prices/lows?region=us",
    `/v1/games/${game}/prices/lows`,
    `/v1/games/${game}/prices/lows?region=zz`,
    "/v1/prices/steam/1234806/lows",
  ]) {
    expect((await call(path, { key: keys.starter })).status).toBe(400);
  }
  expect(
    (
      await call("/v1/games/00000000-0000-4000-8000-000000000999/prices/lows?region=us", {
        key: keys.starter,
      })
    ).status,
  ).toBe(404);
});

it("attributes paid lows only to valid snapshots even when legacy prices dominate the indexes", async () => {
  const gameId = "00000000-0000-4000-8000-000000000103";
  const productId = "1234813";
  const invalid = { discount: 90 };
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      VALUES (?, 'legacy-price-game', 'Legacy Price Game', 'legacy price game', 'igdb', '{}')`).bind(
      gameId,
    ),
    env.DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('steam', ?, ?)`).bind(productId, gameId),
    snapshot(productId, 200, 250),
    snapshot(productId, 100, 50, invalid),
    snapshot(productId, 30, 450),
    snapshot(productId, 16, 70, invalid),
    snapshot(productId, 12, 25, invalid),
    snapshot(productId, 10, 500),
    snapshot(productId, 9, 100, { currency: "ZZZ" }),
    snapshot(productId, 8, 100, { currency: "CAD", initial: 10_000_000_001 }),
  ]);
  const attributed = (finalMinor: number, days: number) => ({
    store: "steam",
    productId,
    finalMinor,
    observedAt: occurred(days),
  });
  const allTime = attributed(250, 200);
  const days90 = attributed(450, 30);
  const event = { id: "history-test", low: attributed(500, 10) };
  const store = { currency: "USD", allTime, days90, saleEvent: event };
  expect.soft(await get(`${productPath(productId)}&event=history-test`)).toMatchObject({
    currencies: [store],
  });
  expect(await get(`/v1/games/${gameId}/prices/lows?region=us&event=history-test`)).toMatchObject({
    data: { stores: [store], summary: [{ currency: "USD", allTime, days90, saleEvents: [event] }] },
  });
});

it("bootstraps existing snapshots, including ties and private inputs, and maintains candidates in the price transaction", async () => {
  const db = env.UNMIGRATED_DB;
  const migrations = env.TEST_MIGRATIONS;
  const firstMigration = "0026_price_history.sql";
  await applyD1Migrations(
    db,
    migrations.filter(({ name }) => name < firstMigration),
  );
  await db.batch([
    snapshot("1234811", 400, 50, { db }),
    snapshot("1234811", 350, 50, { db }),
    snapshot("1234811", 100, 250, { db }),
    snapshot("1234811", 1, 200, { db }),
    snapshot("1234811", 0, 10, { sellable: 0, db }),
  ]);
  await applyD1Migrations(
    db,
    migrations.filter(
      ({ name }) => name >= firstMigration && name < "0028_price_history_minimums.sql",
    ),
  );
  await snapshot("1234812", 10, 225, { db }).run();
  await applyD1Migrations(
    db,
    migrations.filter(({ name }) => name === "0028_price_history_minimums.sql"),
  );
  expect(
    await db.prepare("SELECT MAX(version) AS version FROM schema_version").first("version"),
  ).toBe(28);
  const candidates = () =>
    db
      .prepare(
        "SELECT observed_at, final_minor FROM price_history_candidate WHERE product_id = '1234811' ORDER BY observed_at",
      )
      .all();
  expect((await candidates()).results).toEqual([
    { observed_at: daysAgo(350), final_minor: 50 },
    { observed_at: daysAgo(1), final_minor: 200 },
  ]);
  expect(
    await db
      .prepare(
        "SELECT observed_at, final_minor FROM price_history_minimum WHERE product_id = '1234811' AND scope = 'all-time'",
      )
      .first(),
  ).toEqual({ observed_at: daysAgo(350), final_minor: 50 });
  expect(
    await db
      .prepare("SELECT final_minor FROM price_history_minimum WHERE product_id = '1234812'")
      .first("final_minor"),
  ).toBe(225);

  await snapshot("1234811", 9, 225, { db }).run();
  expect((await candidates()).results).toHaveLength(2);

  await applyD1Migrations(
    db,
    migrations.filter(({ name }) => name > "0028_price_history_minimums.sql"),
  );
  const apply = (after: D1PreparedStatement[] = []) =>
    applyOffers({ ...env, DB: db }, steamAdapter, {
      region: "us",
      checkKey: "bucket:12",
      unconfirmedIds: [],
      fetchedAt: now + 1,
      after,
      offers: [
        {
          productId: "1234811",
          status: "priced",
          currency: "USD",
          initialMinor: 1000,
          finalMinor: 40,
          discountPercent: 96,
        },
      ],
      rawResponses: [{ url: "https://store.steampowered.com/", body: "synthetic" }],
      bodyHash: "history-test",
    });
  await expect(
    apply([
      db.prepare(
        "INSERT INTO price_sale_event (id, store, starts_at, ends_at) VALUES ('invalid', 'steam', 8, 7)",
      ),
    ]),
  ).rejects.toThrow();
  expect((await candidates()).results).toHaveLength(2);
  expect((await apply()).changes).toBe(1);
  expect((await apply()).changes).toBe(0);
  expect((await candidates()).results).toEqual([{ observed_at: now + 1, final_minor: 40 }]);
});

it("withholds invalid amounts in both history changes and conflict points", async () => {
  const product = "1234899";
  await env.DB.batch([
    snapshot(product, 1, 0, { discount: 99 }),
    env.DB.prepare(`INSERT INTO price_point
      (store, product_id, region, observed_at, check_key, state_key, status, currency,
       initial_minor, final_minor, discount_percent, conflict, api_sellable, source_route)
      VALUES ('steam', ?, 'us', ?, 'second', 'invalid', 'priced', 'USD', 2000, 1900, 90, 1, 1, 'store_api')`).bind(
      product,
      daysAgo(1),
    ),
  ]);
  const hidden = { status: "no_price", price: null };
  expect(await get(productPath(product, "history"))).toMatchObject({
    changes: [hidden],
    points: [{ ...hidden, conflict: true }],
  });
});
