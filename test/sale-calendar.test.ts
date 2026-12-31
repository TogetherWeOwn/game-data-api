import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { router } from "../src/index";
import { isStoreSaleActive, SALE_CALENDAR_PATH } from "../src/prices/sale-calendar";
import { BASE, call, createAccount, migrate } from "./helpers";
import announcement from "./fixtures/steam/sale-announcement.json";

let starter: string;
let free: string;

beforeAll(async () => {
  await migrate();
  starter = (await createAccount({ plan: "starter" })).key;
  free = (await createAccount({ plan: "free" })).key;
});

const request = (query: string, key = starter) => call(`${SALE_CALENDAR_PATH}?${query}`, { key });

it("requires a Starter+ key, validates the requested region and interval, and can be switched off", async () => {
  expect((await call(SALE_CALENDAR_PATH)).status).toBe(401);
  const denied = await request("region=us", free);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({
    error: {
      code: "entitlement_required",
      message:
        "The sale calendar requires Starter or higher. Upgrade your account, then retry with the same API key.",
      help: `${BASE}/docs#historical-lows-upgrade`,
    },
  });
  for (const query of [
    "",
    "region=zz",
    "region=us&store=constructor",
    "region=us&state=planned",
    "region=us&from=2027-02-29",
    "region=us&from=2026-03-08T10:00:00-07:00",
    "region=us&from=2026-12-01&to=2028-01-01",
    "region=us&from=2026-12-01&to=2026-12-01",
  ]) {
    expect((await request(query)).status, query).toBe(400);
  }
  const disabled = await router.handle(
    new Request(`https://game-data-api.test${SALE_CALENDAR_PATH}?region=us`, {
      headers: { Authorization: `Bearer ${starter}` },
    }),
    { ...env, SALE_CALENDAR: "off" },
    { waitUntil: () => undefined } as unknown as ExecutionContext,
  );
  expect(disabled.status).toBe(503);
  expect(await disabled.json()).toMatchObject({ error: { code: "sale_calendar_unavailable" } });
});

it("uses the Steamworks winter and daylight-time UTC boundaries", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const [season, starts, ends] of [
      ["winter-2026", "2026-12-17T18:00:00.000Z", "2027-01-04T18:00:00.000Z"],
      ["spring-2027", "2027-03-18T17:00:00.000Z", "2027-03-25T17:00:00.000Z"],
    ]) {
      const id = `steam-${season}`;
      for (const [now, state] of [
        [Date.parse(starts) - 1, "upcoming"],
        [Date.parse(starts), "active"],
        [Date.parse(ends) - 1, "active"],
        [Date.parse(ends), "historical"],
      ] as const) {
        vi.setSystemTime(now);
        const response = await request(`region=us&store=steam&state=${state}`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          data: expect.arrayContaining([
            expect.objectContaining({
              id,
              state,
              startsAt: starts,
              endsAt: ends,
              region: null,
              source: { name: "Steamworks", url: expect.stringContaining(announcement.sourceUrl) },
            }),
          ]),
        });
        expect(await isStoreSaleActive(env.DB, "steam", now)).toBe(state === "active");
      }
    }
  } finally {
    vi.useRealTimers();
  }
});

it("uses the corrected store-wide window for canary scheduling", async () => {
  const starts = Date.parse("2026-12-17T18:00:00Z");
  const tomorrow = starts + 86_400_000;
  const id = "steam-winter-2026";
  await env.DB.prepare("UPDATE price_sale_event SET starts_at = ?1 WHERE id = ?2")
    .bind(tomorrow, id)
    .run();
  expect(await isStoreSaleActive(env.DB, "steam", starts)).toBe(false);
  expect(await isStoreSaleActive(env.DB, "steam", tomorrow)).toBe(true);
  await env.DB.prepare("UPDATE price_sale_event SET cancelled_at = ?1 WHERE id = ?2")
    .bind(starts, id)
    .run();
  expect(await isStoreSaleActive(env.DB, "steam", tomorrow)).toBe(false);
});

it("keeps a corrected or cancelled ID in scope and rebuilds its lows from public observations", async () => {
  const now = Date.now();
  const id = "steam-regional-test";
  const product = "1234901";
  const opening = now - 60_000;
  const closing = now + 60_000;
  const snapshot = (region: string, at: number, price: number, source = "store_api") =>
    env.DB.prepare(`INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', ?1, ?2, ?3, 'priced', 'USD', 1000, ?4, (1000 - ?4) / 10, 'test', ?5, 'direct', 1, 'fixture')`).bind(
      product,
      region,
      at,
      price,
      source,
    );

  await env.DB.batch([
    snapshot("us", opening + 1, 150),
    snapshot("us", opening + 20_000, 250),
    snapshot("us", opening + 30_000, 10, "affiliate_feed"),
    snapshot("gb", opening + 21_000, 350),
    env.DB.prepare("ALTER TABLE price_sale_event ADD COLUMN announcement_copy TEXT"),
    env.DB.prepare("ALTER TABLE price_sale_event ADD COLUMN media_url TEXT"),
    env.DB.prepare("ALTER TABLE price_sale_event ADD COLUMN press_url TEXT"),
    env.DB.prepare(`INSERT INTO price_sale_event
      (id, store, region, starts_at, ends_at, name, source_url, announcement_copy, media_url, press_url)
      VALUES (?1, 'steam', 'us', ?2, ?3, ?4, ?5, ?6, ?7, ?8)`).bind(
      id,
      opening,
      closing,
      announcement.name,
      announcement.sourceUrl,
      announcement.announcementCopy,
      announcement.mediaUrl,
      announcement.pressUrl,
    ),
  ]);
  await expect(
    env.DB.prepare(`INSERT INTO price_sale_event (id, store, starts_at, ends_at, name, source_url)
    VALUES ('third-party', 'steam', ?1, ?2, 'Press headline', ?3)`)
      .bind(opening, closing, announcement.pressUrl)
      .run(),
  ).rejects.toThrow();

  const calendar = async (filters: string) => {
    const response = await request(filters);
    expect(response.status).toBe(200);
    return response
      .json<{ data: { id: string }[] }>()
      .then(({ data }) => data.find((event) => event.id === id));
  };
  const lows = (region: string) =>
    call(`/v1/prices/steam/${product}/lows?region=${region}&event=${id}`, { key: starter });
  expect(await calendar("region=us&state=active")).toEqual({
    id,
    name: announcement.name,
    store: "steam",
    storeName: "Steam",
    region: "us",
    state: "active",
    startsAt: new Date(opening).toISOString(),
    endsAt: new Date(closing).toISOString(),
    source: { name: "Steamworks", url: announcement.sourceUrl },
  });
  expect(await calendar("region=gb")).toBeUndefined();
  expect(await calendar("region=us&store=gog")).toBeUndefined();
  expect(await (await lows("us")).json()).toMatchObject({
    currencies: [{ saleEvent: { id, low: { finalMinor: 150 } } }],
  });
  expect((await lows("gb")).status).toBe(404);
  await snapshot("gb", opening + 25_000, 300).run();
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM price_history_minimum WHERE scope = ?1 AND region = 'gb'",
    )
      .bind(id)
      .first("n"),
  ).toBe(0);

  await env.DB.batch([
    env.DB.prepare(`INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', ?1, 'us', ?2, 'unavailable', 'test', 'store_api', 'direct', 1, 'fixture')`).bind(
      product,
      opening + 10_000,
    ),
    env.DB.prepare("UPDATE price_sale_event SET starts_at = ?1 WHERE id = ?2").bind(
      opening + 15_000,
      id,
    ),
  ]);
  expect(await (await lows("us")).json()).toMatchObject({
    currencies: [{ saleEvent: { id, low: { finalMinor: 250 } } }],
  });
  expect(await calendar("region=us&state=active")).toMatchObject({
    startsAt: new Date(opening + 15_000).toISOString(),
  });

  await env.DB.prepare("UPDATE price_sale_event SET region = 'gb' WHERE id = ?1").bind(id).run();
  expect((await lows("us")).status).toBe(404);
  expect(await (await lows("gb")).json()).toMatchObject({
    currencies: [{ saleEvent: { id, low: { finalMinor: 300 } } }],
  });
  expect(await calendar("region=gb")).toMatchObject({ region: "gb" });

  await env.DB.prepare("UPDATE price_sale_event SET cancelled_at = ?1 WHERE id = ?2")
    .bind(now, id)
    .run();
  expect(await calendar("region=gb&state=cancelled")).toMatchObject({ state: "cancelled" });
  expect(await calendar("region=gb&state=active")).toBeUndefined();
  expect((await lows("gb")).status).toBe(404);
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM price_history_minimum WHERE scope = ?1")
      .bind(id)
      .first("n"),
  ).toBe(0);
});

it("caps the response and reports truncation", async () => {
  await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101)
    INSERT INTO price_sale_event (id, store, starts_at, ends_at, region, name, source_url, cancelled_at)
    SELECT 'cap-' || i, 'steam', ?1 + i, ?1 + 1000, 'us', ?2, ?3, ?1 FROM n`)
    .bind(Date.parse("2035-01-01"), announcement.name, announcement.sourceUrl)
    .run();
  const response = await request("region=us&from=2035-01-01&to=2035-01-02");
  expect(response.status).toBe(200);
  const { data, truncated } = await response.json<{ data: unknown[]; truncated: boolean }>();
  expect(data).toHaveLength(100);
  expect(truncated).toBe(true);
});
