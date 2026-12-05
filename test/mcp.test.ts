import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeAll, expect, it } from "vitest";
import { snapshotWrites } from "../src/global/blend";
import worker from "../src/index";
import { DAY_MS } from "../src/prices/engine";
import { ADMIN_TOKEN, BASE, call, createAccount, migrate } from "./helpers";

const gameId = "00000000-0000-4000-8000-000000000043";
const igdbUrl = "https://www.igdb.com/games/example-game";
const hidden = "fixture-display-only";
const headers = { Accept: "application/json, text/event-stream", "Content-Type": "application/json" };
const rpc = (method: string, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });

beforeAll(async () => {
  await migrate();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      VALUES (?, ?, ?, ?, 'igdb', ?)`)
      .bind(gameId, hidden, hidden, hidden, JSON.stringify({ igdb_game_url: igdbUrl, genres: [hidden] })),
    env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '730', ?1), ('igdb', '1942', ?1)").bind(gameId),
    env.DB.prepare(`INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key,
       changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
      VALUES ('steam', '730', 'us', 'priced', 'USD', 2000, 1000, 50, 'k', ?1, 'store_api', 'direct', 1, ?2, ?1)`)
      .bind(now - 100, hidden),
    env.DB.prepare(`INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', '730', 'us', ?1, 'priced', 'USD', 2000, 1000, 50, 'k', 'store_api', 'direct', 1, ?3),
             ('steam', '730', 'us', ?2, 'priced', 'USD', 2000, 1, 99, 'p', 'store_api', 'direct', 0, ?3),
             ('steam', '730', 'us', ?4, 'priced', 'USD', 2000, 1200, 40, 'old', 'store_api', 'direct', 1, ?3)`)
      .bind(now - 100, now - 50, hidden, now - 10 * DAY_MS),
  ]);
  const rank = { rank: 1, subject: `game:${gameId}`, game_id: gameId, steam_appid: 730, score: 40 };
  await env.DB.batch(await snapshotWrites(env.DB, now - DAY_MS, [rank]));
  await env.DB.batch(await snapshotWrites(env.DB, now, [{ ...rank, score: 70 }]));
});

it("lists and calls every tool through a Streamable HTTP client, sharing REST quota and Analytics Engine metering", async () => {
  const { key } = await createAccount({ plan: "free", monthlyQuota: 10 });
  const metered: AnalyticsEngineDataPoint[] = [];
  const workerEnv = { ...env, METERING: { writeDataPoint: (point: AnalyticsEngineDataPoint) => { metered.push(point); } } };
  const fetcher: typeof fetch = (input, init) => worker.fetch(new Request(input, init), workerEnv, createExecutionContext());
  const client = new Client({ name: "gda-mcp-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp?view=display`), {
    fetch: fetcher, requestInit: { headers: { Authorization: `Bearer ${key}` } },
  }));
  try {
    const fixtures = [
      ["game_mappings", { provider: "steam", product_id: "730" }, { game_id: gameId, external_ids: { steam: ["730"], igdb: ["1942"] }, igdb_url: igdbUrl }],
      ["current_prices", { game_id: gameId, region: "us" }, { game_id: gameId, igdb_url: igdbUrl, offers: [
        expect.objectContaining({ storeName: "Steam", price: expect.objectContaining({ finalMinor: 1000 }) }),
      ] }],
      ["price_history", { store: "steam", product_id: "730", region: "us", limit: 1 }, { game_id: gameId, igdb_url: igdbUrl,
        changes: [expect.objectContaining({ price: expect.objectContaining({ finalMinor: 1000 }) })], next: null }],
      ["global_ranks", {}, { data: { chart: "global-top", entries: [expect.objectContaining({ game_id: gameId, igdb_url: igdbUrl, score: 70 })] } }],
      ["global_trends", {}, { data: { chart: "global-trending", entries: [expect.objectContaining({ game_id: gameId, score_change_24h: 30 })] } }],
      ["search_deals", { region: "us" }, { items: [expect.objectContaining({ gameId, igdb_url: igdbUrl, storeName: "Steam" })] }],
    ] as const;
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(fixtures.map(([name]) => name).sort());
    for (const [name, args, expected] of fixtures) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject(expected);
      expect(JSON.stringify(result)).not.toContain(hidden);
    }

    expect((await call("/v1/prices/steam?region=us", { key })).headers.get("X-Quota-Remaining")).toBe("0");
    const denied = await fetcher(`${BASE}/mcp`, { method: "POST", headers: { ...headers, "X-API-Key": key }, body: JSON.stringify(rpc("ping")) });
    expect(denied.status).toBe(429);
    expect(denied.headers.get("Retry-After")).not.toBeNull();
    expect(await denied.json()).toMatchObject({ error: { code: "quota_exceeded" } });
    expect(await (await call("/v1/usage", { key })).json()).toMatchObject({ quota: { used: 10 } });
    expect(metered.slice(0, -1)).toHaveLength(9);
    expect(metered.slice(0, -1).every(({ blobs, doubles }) => blobs?.[2] === "/mcp" && doubles?.[3] === 1)).toBe(true);
    expect(metered.at(-1)).toMatchObject({ blobs: expect.arrayContaining(["/mcp", "quota_exceeded"]), doubles: [1, 429, expect.any(Number), 0] });
  } finally {
    await client.close();
  }
});

it("rejects unsafe transport inputs and establishes a shared free-tier minute limit", async () => {
  const { key } = await createAccount({ plan: "free" });
  const post = (body: string, extra: Record<string, string> = {}) => call("/mcp", { key, method: "POST", headers: { ...headers, ...extra }, body });
  const ping = JSON.stringify(rpc("ping"));
  expect((await call("/mcp", { method: "POST", headers, body: ping })).status).toBe(401);
  expect((await call("/mcp")).status).toBe(405);
  expect((await call("/mcp", { method: "DELETE", headers: { Origin: "https://another.test" } })).status).toBe(403);
  expect((await post(ping, { Origin: "https://another.test" })).status).toBe(403);
  expect((await post(ping, { Origin: BASE })).status).toBe(200);
  expect((await post(ping, { "MCP-Protocol-Version": "2000-01-01" })).status).toBe(400);
  expect((await post("[")).status).toBe(400);
  expect((await post(`[${ping},${ping}]`)).status).toBe(400);
  expect((await post(" ".repeat(16 * 1024 + 1))).status).toBe(413);
  const invalidTool = await post(JSON.stringify(rpc("tools/call", { name: "game_mappings", arguments: { provider: "igdb", product_id: "1942", view: "display" } })));
  expect(await invalidTool.json()).toMatchObject({ result: { isError: true } });
  const { key: limited } = await createAccount({ plan: "free", requestsPerMinute: 1 });
  expect((await call("/v1/prices/steam?region=us", { key: limited })).status).toBe(200);
  const denied = await call("/mcp", { key: limited, method: "POST", headers, body: ping });
  expect(denied.status).toBe(429);
  expect(await denied.json()).toMatchObject({ error: { code: "rate_limited" } });
});

it("requires a paid plan for live keys", async () => {
  const live = { ...env, KEY_ENV: "live" as const };
  const fetchLive = (path: string, init: RequestInit) =>
    worker.fetch(new Request(`${BASE}${path}`, init), live, createExecutionContext());
  for (const [plan, status] of [["free", 403], ["starter", 200], ["internal", 403]] as const) {
    const created = await fetchLive("/v1/admin/accounts", {
      method: "POST", headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plan, name: "Live MCP test" }),
    });
    expect(created.status).toBe(201);
    const { key } = await created.json<{ key: { secret: string } }>();
    expect((await fetchLive("/mcp", {
      method: "POST", headers: { ...headers, Authorization: `Bearer ${key.secret}` }, body: JSON.stringify(rpc("ping")),
    })).status).toBe(status);
  }
});

it("links the MCP documentation from the API docs and describes shared plan limits", async () => {
  expect(await (await call("/docs")).text()).toContain('href="/docs/mcp"');
  const response = await call("/docs/mcp");
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain(`${BASE}/mcp`);
  expect(body).toContain("Starter, Pro or Business");
  expect(body).toContain("Each admitted MCP POST");
});
