import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, createAccount, migrate } from "./helpers";

const root = "/v1/news-webhooks";
const gameId = "00000000-0000-4000-8000-000000000730";
const endpoint = "https://hooks.example.com/updates";

beforeAll(async () => {
  await migrate();
  await env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
    VALUES (?, 'news-subscriptions', 'Fixture', 'fixture', 'igdb')`)
    .bind(gameId)
    .run();
});
afterEach(() => vi.restoreAllMocks());

function request(key: string, method: string, path = root, body?: unknown, enabled = true) {
  return worker.fetch(
    new Request(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, NEWS_PAID_READ: "on", NEWS_WEBHOOKS: enabled ? "on" : undefined },
    createExecutionContext(),
  );
}

interface Created {
  data: { id: string; gameId: string; verifiedAt: string | null };
  signingSecret: string;
  challenge: string;
}

it("keeps registration disabled by default and enforces the current paid plan", async () => {
  for (const plan of ["free", "starter", "internal"]) {
    const { key } = await createAccount({ plan });
    expect((await request(key, "POST", root, { endpoint, gameId })).status).toBe(403);
  }
  const { key, accountId } = await createAccount({ plan: "pro" });
  expect((await request(key, "POST", root, { endpoint, gameId }, false)).status).toBe(404);
  expect(
    (await request(key, "POST", root, { endpoint: "https://127.0.0.1/updates", gameId })).status,
  ).toBe(400);
  expect((await request(key, "POST", root, { endpoint, gameId: crypto.randomUUID() })).status).toBe(
    404,
  );
  expect((await request(key, "POST", root, { endpoint, gameId })).status).toBe(201);
  expect((await request(key, "POST", root, { endpoint, gameId })).status).toBe(409);

  await env.DB.prepare("UPDATE accounts SET plan = 'starter' WHERE id = ?").bind(accountId).run();
  expect((await request(key, "POST", root, { endpoint: endpoint + "/new", gameId })).status).toBe(
    403,
  );
});

it("verifies ownership on the receiver origin and scopes management to the issuing key", async () => {
  const { key } = await createAccount({ plan: "business" });
  const other = await createAccount({ plan: "business" });
  const response = await request(key, "POST", root, { endpoint, gameId });
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const { data, signingSecret, challenge } = await response.json<Created>();
  expect(data).toMatchObject({ gameId, endpoint, verifiedAt: null });
  expect(signingSecret).toMatch(/^[a-f0-9]{64}$/);
  expect(challenge).toMatch(/^[a-f0-9]{64}$/);
  expect(challenge).not.toBe(signingSecret);
  const path = `${root}/${data.id}`;
  const verify = `${path}/verify`;
  const otherList = await request(other.key, "GET");
  expect(await otherList.json()).toEqual({ data: [] });
  expect((await request(other.key, "POST", verify)).status).toBe(404);
  expect((await request(other.key, "DELETE", path)).status).toBe(404);

  let echo = "wrong-challenge";
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(init?.redirect).toBe("manual");
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json({
        Status: 0,
        Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.215.14" }] : [],
      });
    }
    expect(url.href).toBe(`https://hooks.example.com/.well-known/gda-news-webhooks/${data.id}`);
    return new Response(null, { headers: { "X-GDA-Webhook-Challenge": echo } });
  });
  expect((await request(key, "POST", verify)).status).toBe(422);
  echo = challenge;
  const verified = await request(key, "POST", verify);
  expect(verified.status).toBe(200);
  expect(await verified.json()).toMatchObject({
    data: { id: data.id, verifiedAt: expect.any(String) },
  });
  fetcher.mockClear();
  expect((await request(key, "POST", verify)).status).toBe(200);
  expect(fetcher).not.toHaveBeenCalled();

  const listed = await (await request(key, "GET")).text();
  expect(listed).toContain(data.id);
  expect(listed).not.toContain(signingSecret);
  expect(listed).not.toContain(challenge);
  expect((await request(key, "DELETE", path)).status).toBe(204);
  expect((await request(key, "POST", verify)).status).toBe(404);
});

it("moves a subscription to the replacement of a rotated key, which shares it during the grace period", async () => {
  const { key, keyId } = await createAccount({ plan: "pro" });
  const { data, challenge } = await (
    await request(key, "POST", root, { endpoint, gameId })
  ).json<Created>();
  const rotated = await request(key, "POST", `/v1/keys/${keyId}/rotate`, { graceSeconds: 3600 });
  expect(rotated.status).toBe(201);
  const replacement = (await rotated.json<{ key: { secret: string } }>()).key.secret;
  for (const caller of [key, replacement]) {
    expect(await (await request(caller, "GET")).json()).toMatchObject({ data: [{ id: data.id }] });
    expect((await request(caller, "POST", root, { endpoint, gameId })).status).toBe(409);
  }
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname !== "cloudflare-dns.com")
      return new Response(null, { headers: { "X-GDA-Webhook-Challenge": challenge } });
    const isV4 = url.searchParams.get("type") === "A";
    return Response.json({ Status: 0, Answer: isV4 ? [{ type: 1, data: "93.184.215.14" }] : [] });
  });
  expect((await request(key, "POST", `${root}/${data.id}/verify`)).status).toBe(200);
  expect((await request(replacement, "DELETE", `${root}/${data.id}`)).status).toBe(204);
});

it("keeps a subscription unverified when its account downgrades during the challenge", async () => {
  const { key, accountId } = await createAccount({ plan: "pro" });
  const { data, challenge } = await (
    await request(key, "POST", root, { endpoint, gameId })
  ).json<Created>();
  const receiver = vi.fn(async () => {
    await env.DB.prepare("UPDATE accounts SET plan = 'starter' WHERE id = ?").bind(accountId).run();
    return new Response(null, { headers: { "X-GDA-Webhook-Challenge": challenge } });
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json({
        Status: 0,
        Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.215.14" }] : [],
      });
    }
    return receiver();
  });

  expect((await request(key, "POST", `${root}/${data.id}/verify`)).status).toBe(404);
  expect(receiver).toHaveBeenCalledOnce();
  expect(await (await request(key, "GET")).json()).toMatchObject({
    data: [{ id: data.id, verifiedAt: null }],
  });
});

it.each([
  ["pro", 25],
  ["business", 100],
])("enforces the %s key cap on concurrent registration", async (plan, cap) => {
  const { key, keyId } = await createAccount({ plan });
  await env.DB.prepare(`WITH RECURSIVE fixture(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM fixture WHERE n < ?3
    )
    INSERT INTO news_webhook_subscriptions (id, key_id, game_id, endpoint, signing_secret, challenge, created_at)
    SELECT ?1 || '/' || n, ?1, ?2, 'https://hooks.example.com/fixture/' || n, 'fixture', 'fixture', 0 FROM fixture
  `)
    .bind(keyId, gameId, cap - 1)
    .run();

  const results = await Promise.all([
    request(key, "POST", root, { endpoint: endpoint + "/one", gameId }),
    request(key, "POST", root, { endpoint: endpoint + "/two", gameId }),
  ]);
  expect(results.map(({ status }) => status).sort()).toEqual([201, 409]);
});
