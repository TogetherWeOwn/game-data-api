import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import fixture from "./fixtures/catalog/release-availability.sql?raw";
import { call, createAccount, migrate } from "./helpers";

const id = "b8a60000-1000-4000-8000-000000000001";
const missingMapping = "b8a60000-1000-4000-8000-000000000002";
const alias = "b8a60000-1000-4000-8000-000000000003";
const edition = "b8a60000-1000-4000-8000-000000000004";
const base = `/v1/games/${id}`;
const path = `${base}/availability`;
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
const checked_at = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);

it("gates the paid projection and limits Free discovery to products, platforms and official links", async () => {
  expect(await (await call("/v1/plans")).json()).toMatchObject({ data: [
    { id: "free", regionalAvailability: false }, { id: "starter", regionalAvailability: true },
    { id: "pro", regionalAvailability: true }, { id: "business", regionalAvailability: true },
  ] });
  expect((await call(path)).status).toBe(401);
  expect((await call(`${base}/platforms`)).status).toBe(401);
  expect((await call(path, { key: free })).status).toBe(403);
  const discovery = await call(`${base}/platforms?market=us&view=display`, { key: free });
  expect(discovery.headers.has("RateLimit-Limit")).toBe(true);
  expect(await discovery.json()).toEqual({ data: { game_id: id, platforms: [
    { product: steam, platform: "windows", source: { name: "Steam", url: "https://store.steampowered.com/app/409810001/" } },
    { product: steam, platform: "macos", source: { name: "Steam", url: "https://store.steampowered.com/app/409810001/" } },
    { product: xbox, platform: "xbox-one", source: xboxSource },
    { product: xbox, platform: "xbox-series", source: xboxSource },
  ] } });
});

it("projects only attributed facts, including precision, offsets and different regional dates", async () => {
  const response = await call(path + "?view=display", { key: paid });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: {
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
      { product: xbox, market: "us", platform: "xbox-one", status: "unknown", checked_at, source: xboxSource, release: null },
      { product: xbox, market: "us", platform: "xbox-series", status: "available", checked_at, source: xboxSource, release: null },
    ],
  } });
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
  expect(await response.json()).toMatchObject({ data: { availability: [{ status: "unknown", release: { date: "2026-10-28" } }] } });
});
