import assert from "node:assert/strict";
import { test } from "node:test";
import { createGameDataClient, GameDataError } from "./dist/index.js";

const baseUrl = "https://example.com";
const apiKey = "test-key";

test("serializes encoded path parameters, query, JSON and auth by operation", async () => {
  const requests = [];
  const signal = new AbortController().signal;
  const client = createGameDataClient({ baseUrl, apiKey, fetch: async (url, init) => {
    requests.push({ url: String(url), ...init });
    return Response.json({ data: [] }, { headers: { "X-Quota-Remaining": "3" } });
  } });
  await client.request("listPlans");
  const result = await client.request("getGameByExternalId", { path: { provider: "steam", externalId: "a/b?c" }, signal });
  await client.request("getUsage", { query: { breakdown: false } });
  await client.request("batchGamePrices", { body: { ids: ["game-id"], region: "us" } });

  assert.equal(requests[0].headers.get("Authorization"), null);
  assert.equal(requests[1].url, `${baseUrl}/v1/games/external/steam/a%2Fb%3Fc`);
  assert.equal(requests[1].headers.get("Authorization"), `Bearer ${apiKey}`);
  assert.equal(requests[1].signal, signal);
  assert.equal(result.response.headers.get("X-Quota-Remaining"), "3");
  assert.equal(requests[2].url, `${baseUrl}/v1/usage?breakdown=false`);
  assert.equal(requests[3].method, "POST");
  assert.equal(requests[3].headers.get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(requests[3].body), { ids: ["game-id"], region: "us" });
  await assert.rejects(client.request("getGame", { path: { id: ".." } }), TypeError);
});

test("preserves API errors and Cloudflare's non-JSON HTTP errors", async () => {
  const error = { code: "rate_limited", message: "Try again in 8 seconds", referenceId: "ref", help: `${baseUrl}/docs#error-rate_limited` };
  const client = createGameDataClient({ baseUrl, fetch: async () => Response.json({ error }, { status: 429, headers: { "Retry-After": "8" } }) });
  await assert.rejects(client.request("getUsage"), (thrown) => {
    assert.ok(thrown instanceof GameDataError);
    assert.equal(thrown.status, 429);
    for (const [field, value] of Object.entries(error)) assert.equal(thrown[field], value);
    assert.equal(thrown.response.headers.get("Retry-After"), "8");
    return true;
  });

  const blocked = createGameDataClient({ baseUrl, fetch: async () => new Response("error code: 1010", { status: 403 }) });
  await assert.rejects(blocked.request("listPlans"), { name: "GameDataError", code: "http_error", status: 403 });
});

test("the retired Steam chart operation gives existing callers migration guidance", async () => {
  const message = "Use GET /v1/games/{id}/rank and read data.charts";
  const client = createGameDataClient({ baseUrl, apiKey, fetch: async (url, init) => {
    assert.equal(String(url), `${baseUrl}/v1/charts/steam-most-played`);
    assert.equal(init.headers.get("Authorization"), `Bearer ${apiKey}`);
    return Response.json({ error: { code: "chart_list_retired", message } }, { status: 410 });
  } });
  await assert.rejects(client.request("getStoreChart", { path: { chart: "steam-most-played" } }), {
    name: "GameDataError", code: "chart_list_retired", status: 410, message,
  });
});
