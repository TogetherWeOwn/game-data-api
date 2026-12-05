import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { router } from "../src/index";
import fixture from "./fixtures/catalog/release-availability.sql?raw";
import { call, createAccount, migrate } from "./helpers";

const id = "b8a60000-1000-4000-8000-000000000001";
const missingMapping = "b8a60000-1000-4000-8000-000000000002";
const alias = "b8a60000-1000-4000-8000-000000000003";
const edition = "b8a60000-1000-4000-8000-000000000004";
const base = `/v1/games/${id}`;
const path = `${base}/availability`;
const batchPath = "/v1/games/availability";
const steam = { store: "steam", namespace: "app", id: "409810001" };
const xbox = { store: "xbox", namespace: "product", id: "ABC123456789" };
let paid: string;
let free: string;

beforeAll(async () => {
  await migrate();
  await env.DB.batch(fixture.split(";").map((query) => query.trim()).filter(Boolean).map((query) => env.DB.prepare(query)));
  paid = (await createAccount({ plan: "starter" })).key;
  free = (await createAccount({ plan: "free" })).key;
});

const steamSource = (market: string) => ({
  name: "Steam", url: `https://store.steampowered.com/app/409810001/?cc=${market}`,
});
const xboxSource = {
  name: "Microsoft Store", url: "https://www.xbox.com/en-US/games/store/_/ABC123456789",
};
const xboxGbSource = { ...xboxSource, url: "https://www.xbox.com/en-GB/games/store/_/ABC123456789" };
const checked_at = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
const post = (body: object, key?: string) => ({
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), key,
});

it("gates the paid projection and limits Free discovery to products, platforms and official links", async () => {
  expect(await (await call("/v1/plans")).json()).toMatchObject({ data: [
    { id: "free", regionalAvailability: false }, { id: "starter", regionalAvailability: true },
    { id: "pro", regionalAvailability: true }, { id: "business", regionalAvailability: true },
  ] });
  expect((await call(path)).status).toBe(401);
  expect((await call(`${base}/platforms`)).status).toBe(401);
  expect((await call(path, { key: free })).status).toBe(403);
  expect((await call(batchPath, post({ ids: [id], market: "us" }))).status).toBe(401);
  expect((await call(batchPath, post({ ids: [id], market: "us" }, free))).status).toBe(403);
  const discovery = await call(`${base}/platforms?market=us&view=display`, { key: free });
  expect(discovery.headers.has("RateLimit-Limit")).toBe(true);
  expect(await discovery.json()).toEqual({ data: { game_id: id, stores: [
    { store: "gog", product_id: "999901", source: { name: "GOG", url: "https://www.gog.com/en/game/availability_fixture" } },
    { store: "steam", product_id: steam.id, source: steamSource("gb") },
    { store: "xbox", product_id: xbox.id, source: xboxSource },
  ], platforms: [
    { product: steam, platform: "windows", source: { name: "Steam", url: "https://store.steampowered.com/app/409810001/" } },
    { product: steam, platform: "macos", source: { name: "Steam", url: "https://store.steampowered.com/app/409810001/" } },
    { product: xbox, platform: "xbox-one", source: xboxSource },
    { product: xbox, platform: "xbox-series", source: xboxSource },
  ] } });
  const editionDiscovery = await call(`/v1/games/${edition}/platforms`, { key: free });
  expect(await editionDiscovery.json()).toMatchObject({ data: { stores: expect.arrayContaining([{
    store: "xbox", product_id: "ABC123456790",
    source: { name: "Microsoft Store", url: "https://www.xbox.com/en-GB/games/store/_/ABC123456790" },
  }]) } });
});

it("projects only attributed facts, including precision, offsets and different regional dates", async () => {
  const response = await call(path + "?view=display", { key: paid });
  expect(response.status).toBe(200);
  const { data } = await response.json<{ data: { availability: Record<string, unknown>[] } }>();
  const { availability: rows, ...scope } = data;
  expect({ ...scope, availability: rows.map((row) => Object.fromEntries(
    Object.entries(row).filter(([field]) => field !== "purchase"),
  )) }).toEqual({
    game_id: id, coverage: "observed", store: null, market: null, platform: null,
    availability: [
      { product: steam, market: "br", platform: "windows", status: "unknown", checked_at, source: steamSource("br"), release: null },
      { product: steam, market: "ca", platform: "windows", status: "delisted", checked_at, source: steamSource("ca"), release: null },
      { product: steam, market: "de", platform: "windows", status: "unknown", checked_at, source: steamSource("de"), release: null },
      { product: steam, market: "gb", platform: "macos", status: "upcoming", checked_at, source: steamSource("gb"),
        release: { time: "2099-10-31T02:30:00+00:00", source: { kind: "store", ...steamSource("gb") } } },
      { product: steam, market: "gb", platform: "windows", status: "unknown", checked_at, source: steamSource("gb"), release: null },
      { product: steam, market: "jp", platform: "macos", status: "upcoming", checked_at, source: steamSource("jp"),
        release: { date: "2099-10-31", source: { kind: "store", ...steamSource("jp") } } },
      { product: steam, market: "jp", platform: "windows", status: "unknown", checked_at, source: steamSource("jp"),
        release: { time: "2000-10-31T08:30:00+09:00", source: { kind: "store", ...steamSource("jp") } } },
      { product: steam, market: "us", platform: "macos", status: "upcoming", checked_at, source: steamSource("us"),
        release: { time: "2099-10-30T20:30:00-07:00", source: {
          kind: "publisher_announcement", name: "CD PROJEKT RED",
          url: "https://steamcommunity.com/games/409810001/announcements/detail/1805431065307946",
        } } },
      { product: steam, market: "us", platform: "windows", status: "available", checked_at, source: steamSource("us"),
        release: { date: "2026-10-28", source: { kind: "store", ...steamSource("us") } } },
      { product: xbox, market: "gb", platform: "xbox-one", status: "delisted", checked_at, source: xboxGbSource, release: null },
      { product: xbox, market: "us", platform: "xbox-one", status: "unknown", checked_at, source: xboxSource, release: null },
      { product: xbox, market: "us", platform: "xbox-series", status: "available", checked_at, source: xboxSource, release: null },
    ],
  });
  expect(rows.find(({ market }) => market === "ca")?.purchase).toEqual({
    status: "not_sold", last_observed_at: checked_at, source: steamSource("ca"),
  });
  expect(rows.find(({ market, platform }) => market === "us" && platform === "windows")?.purchase).toEqual({
    status: "available", last_observed_at: checked_at, source: steamSource("us"),
  });
  expect(rows.find(({ market }) => market === "de")?.purchase).toEqual({
    status: "not_sold", last_observed_at: checked_at, source: steamSource("de"),
  });
  const xboxDelisting = rows.find(({ product, market }) => (product as { store: string }).store === "xbox" && market === "gb");
  expect(xboxDelisting?.purchase).toEqual({
    status: "not_sold", last_observed_at: xboxDelisting?.checked_at, source: xboxGbSource,
  });
});

it("preserves aliases and reports unknown for unmapped products, unsupported scopes and old observations", async () => {
  const filter = "?store=steam&market=us&platform=windows";
  const canonical = await (await call(path + filter, { key: paid })).json();
  expect(await (await call(`/v1/games/${alias}/availability${filter}`, { key: paid })).json()).toEqual(canonical);
  for (const [game, market, platform] of [[id, "jp", "linux"], [missingMapping, "us", "windows"]]) {
    const response = await call(`/v1/games/${game}/availability?store=steam&market=${market}&platform=${platform}`, { key: paid });
    expect(await response.json()).toEqual({ data: {
      game_id: game, coverage: "unknown", store: "steam", market, platform, availability: [],
    } });
  }
  expect(await (await call(`/v1/games/${edition}/availability${filter}`, { key: paid })).json()).toMatchObject({
    data: { availability: [{ product: { id: "409810002" }, status: "unknown", release: null }] },
  });
  const invalid = await call(path + "?market=us&market=jp", { key: paid });
  expect(invalid.status).toBe(400);
  expect((await call("/v1/games/no-id/availability", { key: paid })).status).toBe(400);
  expect((await call("/v1/games/b8a60000-1000-4000-8000-000000000000/platforms", { key: free })).status).toBe(404);
});

it("rejects arbitrary announcement links and remains unknown when purchase evidence expires", async () => {
  const scope = "WHERE store = 'steam' AND market = 'us' AND product_id = '409810001'";
  const mac = `${scope} AND platform = 'macos'`;
  await expect(env.DB.prepare(`UPDATE release_availability SET announcement_gid = ? ${mac}`)
    .bind("https://press.example/story").run()).rejects.toThrow("CHECK");
  await expect(env.DB.prepare(`UPDATE release_availability SET announcement_feed = ? ${mac}`)
    .bind("steam_external_news").run()).rejects.toThrow("CHECK");
  await env.DB.prepare(`UPDATE release_availability SET release_time = '2000-10-30T20:30:00-07:00'
    ${mac}`).run();
  expect(await (await call(path + "?platform=macos&market=us", { key: paid })).json()).toMatchObject({
    data: { availability: [{ status: "upcoming", release: { time: "2000-10-30T20:30:00-07:00" } }] },
  });
  await env.DB.prepare(`UPDATE price_current SET changed_at = 1 WHERE store = 'steam' AND region = 'us' AND product_id = '409810001'`).run();
  const response = await call(path + "?platform=windows&market=us", { key: paid });
  expect(await response.json()).toMatchObject({ data: { availability: [{
    status: "unknown", purchase: { status: "unknown" }, release: { date: "2026-10-28" },
  }] } });
});

it("reports purchase state by exact market, keeping aliases and absent observations distinct", async () => {
  expect((await call(batchPath, post({ ids: [id], market: "US" }, paid))).status).toBe(400);
  const response = await call(batchPath, post({ ids: [alias, id, missingMapping, "bad"], market: "de" }, paid));
  const negative = {
    store: "steam", product_id: steam.id, status: "not_sold", last_observed_at: checked_at, source: steamSource("de"),
  };
  expect(await response.json()).toEqual({ market: "de", items: [
    { id: alias, game_id: id, availability: [negative] },
    { id, game_id: id, availability: [negative] },
    { id: missingMapping, game_id: missingMapping, availability: [] },
    { id: "bad", game_id: null, availability: [], error: "invalid_game_id" },
  ] });
  const unavailable = await call(batchPath, post({ ids: [id], market: "gb" }, paid));
  expect(await unavailable.json()).toMatchObject({ items: [{ availability: [
    { store: "steam", status: "available", source: steamSource("gb") },
    { store: "xbox", status: "unknown" },
  ] }] });
  const absent = await call(batchPath, post({ ids: [id], market: "br" }, paid));
  expect(await absent.json()).toEqual({ market: "br", items: [{ id, game_id: id, availability: [] }] });
  const stale = await call(batchPath, post({ ids: [id], market: "jp" }, paid));
  expect(await stale.json()).toMatchObject({ items: [{ availability: [
    { store: "steam", status: "unknown", last_observed_at: checked_at, source: steamSource("jp") },
  ] }] });
});

it("reads the same D1 rows and makes the same round trips as pricing 100 games", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => `0a000000-0000-4000-8000-${String(9000 + i).padStart(12, "0")}`);
  const bindings = JSON.stringify(ids);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      SELECT value, value, value, value, 'steam' FROM json_each(?1)`).bind(bindings),
    env.DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      SELECT 'steam', 9992000 + key, value FROM json_each(?1)`).bind(bindings),
    env.DB.prepare(`INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key,
        changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
      SELECT 'steam', external_id, 'us', 'priced', 'USD', 0, 0, 0, 'test', unixepoch() * 1000,
        'store_api', 'direct', 1, 'test', unixepoch() * 1000
      FROM game_external_ids WHERE provider = 'steam' AND external_id BETWEEN '9992000' AND '9992099'`),
  ]);
  const reads: number[][] = [];
  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === "withSession") return (mode: string) => {
        const session = target.withSession(mode);
        if (mode === "first-primary") return session;
        return {
          prepare(sql: string) {
            const statement = session.prepare(sql);
            return sql.startsWith("WITH RECURSIVE chain") ? {
              bind: (...params: unknown[]) => ({ all: async () => {
                const result = await statement.bind(...params).all();
                reads.push([result.meta.rows_read]);
                return result;
              } }),
            } : statement;
          },
          async batch(statements: D1PreparedStatement[]) {
            const results = await session.batch(statements);
            reads.push(results.map(({ meta }) => meta.rows_read));
            return results;
          },
          getBookmark: () => session.getBookmark(),
        };
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const request = (route: string, body: object) => router.handle(
    new Request(`https://${crypto.randomUUID()}.test${route}`, {
      ...post(body), headers: { Authorization: `Bearer ${paid}`, "Content-Type": "application/json" },
    }),
    { ...env, DB: db }, createExecutionContext(),
  );
  expect((await request("/v1/games/prices", { ids, region: "us" })).status).toBe(200);
  const baseline = reads.splice(0);
  const response = await request(batchPath, { ids, market: "us" });
  expect(response.status).toBe(200);
  const { items } = await response.json<{ items: { availability: { status: string }[] }[] }>();
  expect(items.map(({ availability }) => availability.map(({ status }) => status))).toEqual(ids.map(() => ["available"]));
  expect(baseline.map((roundTrip) => roundTrip.length)).toEqual([1, 2]);
  expect(reads).toEqual(baseline);
  console.log("100-game D1 rows read by statement for pricing and availability", baseline, reads);
});
