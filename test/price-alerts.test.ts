import { createHmac } from "node:crypto";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import wrangler from "../wrangler.jsonc?raw";
import { ALERT_DELIVER, ALERT_DRAIN, DAY_MS, schedulePriceAlerts } from "../src/alerts/outbox";
import { handleAlertMessage } from "../src/alerts/queue";
import { type WorkerEnv } from "../src/env";
import { sha256Hex } from "../src/prices/engine";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

const root = "/v1/price-alerts";
const endpoint = "https://hooks.example.com/price";
const rule = { endpoint, region: "us", currency: "USD", store: "steam", targetMinor: 1200 };

function register(key: string, fields: Record<string, unknown> = {}) {
  return call(root, { method: "POST", key, body: JSON.stringify({ ...rule, ...fields }) });
}

interface CreatedAlert {
  data: { id: string };
  signingSecret: string;
  challenge: string;
}

async function activeAlert(key: string, fields?: Record<string, unknown>): Promise<CreatedAlert> {
  const created = await register(key, fields);
  expect(created.status).toBe(201);
  const result = await created.json<CreatedAlert>();
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(init?.redirect).toBe("manual");
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return dns(url);
    expect(url.href).toBe(
      `https://hooks.example.com/.well-known/gda-price-alerts/${result.data.id}`,
    );
    return new Response(null, { headers: { "X-GDA-Webhook-Challenge": result.challenge } });
  });
  try {
    const verified = await call(`${root}/${result.data.id}/verify`, { method: "POST", key });
    expect(verified.status).toBe(200);
  } finally {
    mock.mockRestore();
  }
  return result;
}

function dns(url: URL, ip = "93.184.215.14"): Response {
  return Response.json({
    Status: 0,
    Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: ip }] : [],
  });
}

function lane() {
  const work: unknown[] = [];
  const queue = {
    send: async (body: unknown) => {
      work.push(body);
    },
    sendBatch: async (batch: { body: unknown }[]) => {
      work.push(...batch.map(({ body }) => body));
    },
  } as unknown as Queue;
  return { work, isolated: { ...env, PRICE_ALERT_QUEUE: queue } as WorkerEnv };
}

async function observe(
  isolated: WorkerEnv,
  productId: string,
  finalMinor: number,
  fetchedAt: number,
  apiSellable = true,
) {
  const rawResponses = [
    { url: "https://store.steampowered.com/api/appdetails", body: String(finalMinor) },
  ];
  return applyOffers(
    isolated,
    { ...steamAdapter, apiSellable },
    {
      region: "us",
      checkKey: `product:${productId}`,
      unconfirmedIds: [],
      fetchedAt,
      rawResponses,
      bodyHash: await sha256Hex(JSON.stringify(rawResponses)),
      offers: [
        {
          productId,
          status: "priced",
          currency: "USD",
          initialMinor: 2000,
          finalMinor,
          discountPercent: (2000 - finalMinor) / 20,
        },
      ],
    },
  );
}

async function consume(
  isolated: WorkerEnv,
  body: unknown,
  now: number,
  fetcher: typeof fetch,
  attempts = 1,
  dlq = false,
) {
  const ack = vi.fn();
  const retry = vi.fn();
  const message = { body, ack, retry, attempts } as unknown as Message<unknown>;
  await expect(
    handleAlertMessage(isolated, dlq ? "test-altdlq" : "test-alerts", message, now, fetcher),
  ).resolves.toBe(true);
  return { ack, retry };
}

async function consumeAll(
  isolated: WorkerEnv,
  work: unknown[],
  now: number,
  fetcher: typeof fetch,
) {
  for (let count = 0; work.length; count += 1) {
    expect(count).toBeLessThan(20);
    const { ack } = await consume(isolated, work.shift(), now, fetcher);
    expect(ack).toHaveBeenCalledOnce();
  }
}

it("atomically enforces paid registration caps and scopes management to the issuing key", async () => {
  const free = await createAccount();
  expect((await register(free.key)).status).toBe(403);
  const paid = await createAccount({ plan: "starter" });
  const other = await createAccount({ plan: "starter" });
  for (const fields of [
    { endpoint: "https://127.0.0.1/price" },
    { endpoint: "https://hooks.example.com/price?token=secret" },
    { region: "gb" },
    { dropPercent: 50 },
    { targetMinor: -1 },
  ])
    expect((await register(paid.key, fields)).status).toBe(400);

  const responses = await Promise.all(Array.from({ length: 8 }, () => register(paid.key)));
  expect(responses.map(({ status }) => status).sort()).toEqual([
    201, 201, 201, 201, 201, 409, 409, 409,
  ]);
  const response = responses.find(({ status }) => status === 201)!;
  const {
    data: { id },
    signingSecret,
    challenge,
  } = await response.json<CreatedAlert>();
  const listed = await (await call(root, { key: paid.key })).text();
  expect(listed).not.toContain(signingSecret);
  expect(listed).not.toContain(challenge);
  expect(await (await call(root, { key: other.key })).json()).toMatchObject({ data: [] });
  expect((await call(`${root}/${id}/verify`, { key: other.key, method: "POST" })).status).toBe(404);
  expect((await call(`${root}/${id}`, { key: other.key, method: "DELETE" })).status).toBe(404);
  expect((await call(`${root}/${id}`, { key: paid.key, method: "DELETE" })).status).toBe(200);
  expect((await register(paid.key)).status).toBe(201);
});

it("signs exactly one event for a crossed target and stays quiet on first, unchanged, delayed and non-sellable observations", async () => {
  const { key } = await createAccount({ plan: "starter" });
  const product = "620";
  const gameId = "00000000-0000-4000-8000-000000000620";
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?, 'test', 'Private metadata', 'test', 'igdb')",
    ).bind(gameId),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(product, gameId),
  ]);
  const {
    data: { id },
    signingSecret,
  } = await activeAlert(key, { gameId, store: undefined });
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  const fetcher: typeof fetch = vi.fn(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return dns(url);
    expect(url.href).toBe(endpoint);
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    const eventId = headers.get("X-GDA-Event-Id");
    const body = String(init?.body);
    expect(JSON.parse(body)).toEqual({
      id: eventId,
      type: "price.drop",
      alertId: id,
      store: "steam",
      productId: product,
      gameId,
      storeUrl: "https://store.steampowered.com/app/620/?cc=us",
      region: "us",
      currency: "USD",
      observedAt: new Date(now + 2).toISOString(),
      previousMinor: 2000,
      finalMinor: 1200,
    });
    expect(headers.get("X-GDA-Signature")).toBe(
      `v1=${createHmac("sha256", signingSecret)
        .update(`${headers.get("X-GDA-Timestamp")}.${body}`)
        .digest("hex")}`,
    );
    return new Response(null, { status: 204 });
  });
  await observe(isolated, product, 2000, now);
  await observe(isolated, product, 2000, now + 1);
  expect(work).toEqual([]);
  await observe(isolated, product, 1200, now + 2);
  await observe(isolated, product, 1000, now - 1);
  await observe(isolated, product, 1200, now + 3);
  await observe(isolated, product, 1000, now + 4);
  expect(work).toEqual([{ kind: ALERT_DRAIN }]);
  await consumeAll(isolated, work, now + 10, fetcher);
  expect(fetcher).toHaveBeenCalledTimes(3);
  const log = await (await call(`${root}/deliveries`, { key })).json();
  expect(log).toMatchObject({
    data: [{ state: "delivered", attempts: 1, lastHttpStatus: 204 }],
    nextCursor: null,
  });
  const bystander = await createAccount({ plan: "starter" });
  expect(await (await call(`${root}/deliveries`, { key: bystander.key })).json()).toEqual({
    data: [],
    nextCursor: null,
  });
  await observe(isolated, product, 2000, now + 5);
  await observe(isolated, product, 1200, now + 6, false);
  expect(work).toEqual([]);
});

it("matches a surviving game and its merged aliases, and signs the surviving ID", async () => {
  const { key } = await createAccount({ plan: "starter" });
  const product = "622";
  const [canonical, middle, leaf, sibling] = Array.from({ length: 4 }, () => crypto.randomUUID());
  const game = env.DB.prepare(
    "INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into) VALUES (?1, ?1, 'Test', 'test', 'igdb', ?2)",
  );
  await env.DB.batch([
    game.bind(canonical, null),
    game.bind(middle, canonical),
    game.bind(leaf, middle),
    game.bind(sibling, middle),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(product, leaf),
  ]);
  const canonicalAlert = await activeAlert(key, { gameId: canonical, store: undefined });
  const aliasAlert = await activeAlert(key, { gameId: sibling, store: undefined });
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  await observe(isolated, product, 2000, now);
  await observe(isolated, product, 1200, now + 1);
  expect(work).toEqual([{ kind: ALERT_DRAIN }]);
  const events = new Map<string, string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return dns(url);
    const event = JSON.parse(String(init?.body)) as { alertId: string; gameId: string };
    events.set(event.alertId, event.gameId);
    return new Response(null, { status: 204 });
  };
  await consumeAll(isolated, work, now + 2, fetcher);
  expect(events).toEqual(
    new Map([
      [canonicalAlert.data.id, canonical],
      [aliasAlert.data.id, canonical],
    ]),
  );
});

it.each([
  ["downgraded", "UPDATE accounts SET plan = 'free' WHERE id = ?", "accountId"],
  ["suspended", "UPDATE accounts SET status = 'suspended' WHERE id = ?", "accountId"],
  ["revoked", "UPDATE api_keys SET status = 'revoked' WHERE id = ?", "keyId"],
  ["expired", "UPDATE api_keys SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", "keyId"],
] as const)(
  "avoids outbox writes for verified rules on a %s account or key",
  async (_reason, deactivate, scope) => {
    const account = await createAccount({ plan: "starter" });
    await activeAlert(account.key);
    const { isolated, work } = lane();
    const now = Date.now() + 100;
    await observe(isolated, "623", 2000, now);
    await env.DB.prepare(deactivate).bind(account[scope]).run();
    await observe(isolated, "623", 1200, now + 1);
    expect(work).toEqual([]);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM price_alert_drops").first("count"),
    ).toBe(0);
  },
);

it("limits events per key per UTC day and preserves the event ID across retries and dead-letter delivery", async () => {
  const { key, keyId } = await createAccount({ plan: "starter" });
  await activeAlert(key, { targetMinor: undefined, dropPercent: 50 });
  await activeAlert(key, { targetMinor: undefined, dropPercent: 50 });
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  await env.DB.prepare("INSERT INTO price_alert_usage (key_id, day, count) VALUES (?, ?, 99)")
    .bind(keyId, Math.floor(now / DAY_MS))
    .run();
  const bodies: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return dns(url);
    bodies.push(String(init?.body));
    return new Response("details omitted from log", { status: 503 });
  };
  await observe(isolated, "621", 2000, now);
  await observe(isolated, "621", 1000, now + 1);
  expect((await consume(isolated, work.shift(), now + 2, fetcher)).ack).toHaveBeenCalledOnce();
  const [delivery] = work.filter((entry) => (entry as { kind: string }).kind === ALERT_DELIVER);
  expect(work.filter((entry) => (entry as { kind: string }).kind === ALERT_DELIVER)).toHaveLength(
    1,
  );
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const result = await consume(isolated, delivery, now + 10 + attempt, fetcher, attempt);
    expect(result.retry).toHaveBeenCalledWith({ delaySeconds: 30 * attempt });
  }
  expect(
    (await consume(isolated, delivery, now + 20, fetcher, 1, true)).ack,
  ).toHaveBeenCalledOnce();
  const afterDeadLetter = await consume(isolated, delivery, now + 21, fetcher);
  expect(afterDeadLetter.ack).toHaveBeenCalledOnce();
  expect(afterDeadLetter.retry).not.toHaveBeenCalled();
  expect(bodies).toHaveLength(4);
  expect(new Set(bodies).size).toBe(1);
  const log = await (await call(`${root}/deliveries`, { key })).text();
  expect(JSON.parse(log)).toMatchObject({
    data: [{ state: "dead_letter", attempts: 4, lastHttpStatus: 503 }],
  });
  expect(log).not.toContain("details omitted from log");
});

async function rotate({ key, keyId }: { key: string; keyId: string }, graceSeconds: number) {
  const response = await call(`/v1/keys/${keyId}/rotate`, {
    method: "POST",
    key,
    body: JSON.stringify({ graceSeconds }),
  });
  expect(response.status).toBe(201);
  return (await response.json<{ key: { id: string; secret: string } }>()).key;
}

async function ruleIds(key: string) {
  return (await (await call(root, { key })).json<{ data: { id: string }[] }>()).data.map(
    ({ id }) => id,
  );
}

it("keeps alerting after a rotation ends the old key, and lets the replacement manage the rule", async () => {
  const account = await createAccount({ plan: "starter" });
  const {
    data: { id },
  } = await activeAlert(account.key);
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  await observe(isolated, "626", 2000, now);
  const replacement = await rotate(account, 0);
  await observe(isolated, "626", 1200, now + 1);
  expect(work).toEqual([{ kind: ALERT_DRAIN }]);
  const events: unknown[] = [];
  await consumeAll(isolated, work, now + 2, async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return dns(url);
    events.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  });
  expect(events).toEqual([expect.objectContaining({ alertId: id, finalMinor: 1200 })]);
  expect(await ruleIds(replacement.secret)).toEqual([id]);
  expect((await call(`${root}/${id}`, { method: "DELETE", key: replacement.secret })).status).toBe(
    200,
  );
});

it("delivers an event whose key is rotated while the delivery is being sent", async () => {
  const account = await createAccount({ plan: "starter" });
  await activeAlert(account.key);
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  await observe(isolated, "627", 2000, now);
  await observe(isolated, "627", 1200, now + 1);
  let replacement: { secret: string } | undefined;
  const prepare = (sql: string) => {
    const statement = env.DB.prepare(sql);
    if (!sql.startsWith("SELECT alert.endpoint")) return statement;
    return {
      bind: (...values: unknown[]) => ({
        first: async () => {
          replacement = await rotate(account, 0);
          return statement.bind(...values).first();
        },
      }),
    };
  };
  const DB = { prepare, batch: env.DB.batch.bind(env.DB) } as unknown as D1Database;
  await consumeAll({ ...isolated, DB }, work, now + 2, async (input) => {
    const url = new URL(String(input));
    return url.hostname === "cloudflare-dns.com" ? dns(url) : new Response(null, { status: 204 });
  });
  const log = await call(`${root}/deliveries`, { key: replacement!.secret });
  expect(await log.json()).toMatchObject({ data: [{ state: "delivered", attempts: 1 }] });
});

it("shares one set of rules, cap and daily count between a key in its grace period and its replacement", async () => {
  const account = await createAccount({ plan: "starter" });
  const day = Math.floor(Date.now() / DAY_MS);
  await env.DB.prepare("INSERT INTO price_alert_usage (key_id, day, count) VALUES (?, ?, 99)")
    .bind(account.keyId, day)
    .run();
  const {
    data: { id: before },
  } = await activeAlert(account.key);
  const replacement = await rotate(account, 3600);
  const {
    data: { id: during },
  } = await activeAlert(account.key);
  for (let count = 2; count < 5; count += 1)
    expect((await register(replacement.secret)).status).toBe(201);
  for (const key of [account.key, replacement.secret]) {
    const ids = await ruleIds(key);
    expect(ids).toHaveLength(5);
    expect(ids).toEqual(expect.arrayContaining([before, during]));
    expect((await register(key)).status).toBe(409);
  }
  expect((await call(`${root}/${before}`, { method: "DELETE", key: account.key })).status).toBe(
    200,
  );
  expect(await ruleIds(replacement.secret)).not.toContain(before);
  const usage = env.DB.prepare(
    "SELECT key_id, count FROM price_alert_usage WHERE key_id IN (?, ?)",
  );
  expect((await usage.bind(account.keyId, replacement.id).all()).results).toEqual([
    { key_id: replacement.id, count: 99 },
  ]);
});

it("does not contact the receiver before verification when its DNS includes a non-public address", async () => {
  const { key } = await createAccount({ plan: "starter" });
  const result = await (await register(key)).json<CreatedAlert>();
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input) => dns(new URL(String(input)), "10.0.0.1"));
  const verified = await call(`${root}/${result.data.id}/verify`, { method: "POST", key });
  expect(verified.status).toBe(422);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(
    fetcher.mock.calls.every(([input]) => new URL(String(input)).hostname === "cloudflare-dns.com"),
  ).toBe(true);
});

it.each(["dns", "receiver"])(
  "rejects a redirect from the %s during verification",
  async (source) => {
    const { key } = await createAccount({ plan: "starter" });
    const result = await (await register(key)).json<CreatedAlert>();
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com" && source === "receiver") return dns(url);
      return new Response(null, {
        status: 302,
        headers: {
          Location: "https://redirect.example.com/",
          "X-GDA-Webhook-Challenge": result.challenge,
        },
      });
    });
    const verified = await call(`${root}/${result.data.id}/verify`, { method: "POST", key });
    expect(verified.status).toBe(422);
    expect(fetcher).toHaveBeenCalledTimes(source === "dns" ? 2 : 3);
    expect(fetcher.mock.calls.every(([, options]) => options?.redirect === "manual")).toBe(true);
  },
);

type AlertDeliveryMessage = { kind: typeof ALERT_DELIVER; id: string; dispatchAt: number };

async function drainDelivery(
  isolated: WorkerEnv,
  work: unknown[],
  now: number,
  alertId: string,
): Promise<AlertDeliveryMessage> {
  const deliveries: AlertDeliveryMessage[] = [];
  for (let drains = 0; work.length > 0;) {
    const entry = work.shift() as { kind: string };
    if (entry.kind === ALERT_DELIVER) {
      deliveries.push(entry as AlertDeliveryMessage);
    } else {
      drains += 1;
      expect(drains).toBeLessThan(20);
      expect((await consume(isolated, entry, now, fetch)).ack).toHaveBeenCalledOnce();
    }
  }
  const delivery = deliveries.find(({ id }) => id.endsWith(`_${alertId}`));
  expect(delivery).toBeDefined();
  return delivery!;
}

const alertsMaxRetries = (
  JSON.parse(wrangler) as {
    queues: { consumers: { queue: string; max_retries: number }[] };
  }
).queues.consumers.find(({ queue }) => queue.endsWith("-alerts"))!.max_retries;

it("retries a repeated alert after a stopped delivery's 30-second lease ends without double-sending or adding attempts", async () => {
  const { key } = await createAccount({ plan: "starter" });
  const alert = await activeAlert(key);
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  await observe(isolated, "624", 2000, now);
  await observe(isolated, "624", 1200, now + 1);
  const delivery = await drainDelivery(isolated, work, now + 2, alert.data.id);

  const postStarted = Promise.withResolvers<void>();
  const finishPost = Promise.withResolvers<Response>();
  let livePosts = 0;
  const hungFetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return dns(url);
    livePosts += 1;
    postStarted.resolve();
    return finishPost.promise;
  };
  let retryPosts = 0;
  const retryFetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return dns(url);
    retryPosts += 1;
    return new Response(null, { status: 204 });
  };

  const t0 = now + 10;
  const firstDelivery = consume(isolated, delivery, t0, hungFetcher, 1);
  try {
    await postStarted.promise;
    const repeated = await consume(isolated, delivery, t0 + 1_000, retryFetcher, 2);
    expect(repeated.ack).not.toHaveBeenCalled();
    expect(repeated.retry).toHaveBeenCalledOnce();
    const { delaySeconds } = repeated.retry.mock.calls[0][0] as { delaySeconds: number };
    expect(delaySeconds).toBe(29);
    expect(retryPosts).toBe(0);
    expect(livePosts).toBe(1);

    const waitingRow = await env.DB.prepare(
      "SELECT state, attempts, lease_until, dispatch_at FROM price_alert_deliveries WHERE id = ?",
    )
      .bind(delivery.id)
      .first<{ state: string; attempts: number; lease_until: number; dispatch_at: number }>();
    expect(waitingRow).toEqual({
      state: "pending",
      attempts: 1,
      lease_until: t0 + 30_000,
      dispatch_at: delivery.dispatchAt,
    });

    await schedulePriceAlerts(isolated, t0 + 60_000);
    expect(work).toEqual([]);

    const afterLease = t0 + 1_000 + delaySeconds * 1_000;
    const recovered = await consume(isolated, delivery, afterLease, retryFetcher, 3);
    expect(recovered.ack).toHaveBeenCalledOnce();
    expect(recovered.retry).not.toHaveBeenCalled();
    expect(retryPosts).toBe(1);

    const log = await (await call(`${root}/deliveries`, { key })).json();
    expect(log).toMatchObject({
      data: [{ id: delivery.id, state: "delivered", attempts: 2, lastHttpStatus: 204 }],
    });
  } finally {
    finishPost.resolve(new Response(null, { status: 204 }));
    await firstDelivery;
    await env.DB.prepare("DELETE FROM price_alerts WHERE id = ?").bind(alert.data.id).run();
  }
});

it("does not double-send when the live delivery finishes, and acknowledges delivered, cancelled, dead-lettered and superseded messages", async () => {
  const { key, keyId } = await createAccount({ plan: "starter" });
  const alert = await activeAlert(key);
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  try {
    await observe(isolated, "625", 2000, now);
    await observe(isolated, "625", 1200, now + 1);
    const liveMsg = await drainDelivery(isolated, work, now + 2, alert.data.id);

    const postStarted = Promise.withResolvers<void>();
    const finishPost = Promise.withResolvers<Response>();
    let posts = 0;
    const liveFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      posts += 1;
      postStarted.resolve();
      return finishPost.promise;
    };
    const okFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      posts += 1;
      return new Response(null, { status: 204 });
    };

    const t0 = now + 10;
    const firstDelivery = consume(isolated, liveMsg, t0, liveFetcher, 1);
    let delaySeconds = 0;
    try {
      await postStarted.promise;
      const duringLease = await consume(isolated, liveMsg, t0 + 1_000, okFetcher, 2);
      expect(duringLease.ack).not.toHaveBeenCalled();
      expect(duringLease.retry).toHaveBeenCalledOnce();
      delaySeconds = (duringLease.retry.mock.calls[0][0] as { delaySeconds: number }).delaySeconds;
      expect(posts).toBe(1);
    } finally {
      finishPost.resolve(new Response(null, { status: 204 }));
      const settled = await firstDelivery;
      expect(settled.ack).toHaveBeenCalledOnce();
    }

    const afterDelivery = await consume(
      isolated,
      liveMsg,
      t0 + 1_000 + delaySeconds * 1_000,
      okFetcher,
      3,
    );
    expect(afterDelivery.ack).toHaveBeenCalledOnce();
    expect(afterDelivery.retry).not.toHaveBeenCalled();
    expect(posts).toBe(1);
    expect(
      await env.DB.prepare("SELECT state, attempts FROM price_alert_deliveries WHERE id = ?")
        .bind(liveMsg.id)
        .first(),
    ).toEqual({ state: "delivered", attempts: 1 });

    await observe(isolated, "626", 2000, now + 20);
    await observe(isolated, "626", 1200, now + 21);
    const supersededMsg = await drainDelivery(isolated, work, now + 22, alert.data.id);
    await schedulePriceAlerts(isolated, supersededMsg.dispatchAt);
    const newerMsg = await drainDelivery(isolated, work, supersededMsg.dispatchAt, alert.data.id);
    expect(newerMsg.dispatchAt).toBeGreaterThan(supersededMsg.dispatchAt);

    const newerStarted = Promise.withResolvers<void>();
    const finishNewer = Promise.withResolvers<Response>();
    const newerFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      newerStarted.resolve();
      return finishNewer.promise;
    };
    const newerRun = consume(isolated, newerMsg, supersededMsg.dispatchAt + 10, newerFetcher, 1);
    try {
      await newerStarted.promise;
      const staleWhileLeased = await consume(
        isolated,
        supersededMsg,
        supersededMsg.dispatchAt + 1_000,
        okFetcher,
        2,
      );
      expect(staleWhileLeased.ack).toHaveBeenCalledOnce();
      expect(staleWhileLeased.retry).not.toHaveBeenCalled();
    } finally {
      finishNewer.resolve(new Response(null, { status: 204 }));
      await newerRun;
    }

    await observe(isolated, "627", 2000, now + 30);
    await observe(isolated, "627", 1200, now + 31);
    const cancelledMsg = await drainDelivery(isolated, work, now + 32, alert.data.id);
    await env.DB.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?").bind(keyId).run();
    expect((await consume(isolated, cancelledMsg, now + 33, okFetcher)).ack).toHaveBeenCalledOnce();
    const repeatCancelled = await consume(isolated, cancelledMsg, now + 34, okFetcher, 2);
    expect(repeatCancelled.ack).toHaveBeenCalledOnce();
    expect(repeatCancelled.retry).not.toHaveBeenCalled();
    expect(
      await env.DB.prepare("SELECT state FROM price_alert_deliveries WHERE id = ?")
        .bind(cancelledMsg.id)
        .first("state"),
    ).toBe("cancelled");
  } finally {
    await env.DB.prepare("DELETE FROM price_alerts WHERE id = ?").bind(alert.data.id).run();
  }
});

it("keeps a live or deliverable alert pending when a lease-waiting message exhausts queue retries into the DLQ", async () => {
  expect(alertsMaxRetries).toBe(3);
  const { key } = await createAccount({ plan: "starter" });
  const alert = await activeAlert(key);
  const { isolated, work } = lane();
  const now = Date.now() + 100;
  try {
    await observe(isolated, "628", 2000, now);
    await observe(isolated, "628", 1200, now + 1);
    const liveMsg = await drainDelivery(isolated, work, now + 2, alert.data.id);

    const liveStarted = Promise.withResolvers<void>();
    const finishLive = Promise.withResolvers<Response>();
    const liveFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      liveStarted.resolve();
      return finishLive.promise;
    };
    const okFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      return new Response(null, { status: 204 });
    };

    const t0 = now + 10;
    const liveDelivery = consume(isolated, liveMsg, t0, liveFetcher, 1);
    try {
      await liveStarted.promise;
      for (let attempt = 2; attempt <= alertsMaxRetries + 1; attempt += 1) {
        const wait = await consume(isolated, liveMsg, t0 + attempt * 1_000, okFetcher, attempt);
        expect(wait.ack).not.toHaveBeenCalled();
        expect(wait.retry).toHaveBeenCalledOnce();
      }
      const dlqLive = await consume(isolated, liveMsg, t0 + 5_000, okFetcher, 1, true);
      expect(dlqLive.ack).toHaveBeenCalledOnce();
      expect(
        await env.DB.prepare(
          "SELECT state, attempts, lease_until FROM price_alert_deliveries WHERE id = ?",
        )
          .bind(liveMsg.id)
          .first(),
      ).toEqual({ state: "pending", attempts: 1, lease_until: t0 + 30_000 });
    } finally {
      finishLive.resolve(new Response(null, { status: 204 }));
      await liveDelivery;
    }
    expect(
      await env.DB.prepare("SELECT state, attempts FROM price_alert_deliveries WHERE id = ?")
        .bind(liveMsg.id)
        .first(),
    ).toEqual({ state: "delivered", attempts: 1 });

    await observe(isolated, "629", 2000, now + 20);
    await observe(isolated, "629", 1200, now + 21);
    const deliverableMsg = await drainDelivery(isolated, work, now + 22, alert.data.id);

    const stoppedStarted = Promise.withResolvers<void>();
    const finishStopped = Promise.withResolvers<Response>();
    const stoppedFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      stoppedStarted.resolve();
      return finishStopped.promise;
    };

    const t1 = now + 30;
    const stoppedDelivery = consume(isolated, deliverableMsg, t1, stoppedFetcher, 1);
    try {
      await stoppedStarted.promise;
      for (let attempt = 2; attempt <= alertsMaxRetries + 1; attempt += 1) {
        const wait = await consume(
          isolated,
          deliverableMsg,
          t1 + attempt * 1_000,
          okFetcher,
          attempt,
        );
        expect(wait.retry).toHaveBeenCalledOnce();
      }
      const dlqAfterLease = await consume(
        isolated,
        deliverableMsg,
        t1 + 31_000,
        okFetcher,
        1,
        true,
      );
      expect(dlqAfterLease.ack).toHaveBeenCalledOnce();
      expect(
        await env.DB.prepare("SELECT state, attempts FROM price_alert_deliveries WHERE id = ?")
          .bind(deliverableMsg.id)
          .first(),
      ).toEqual({ state: "pending", attempts: 1 });

      await schedulePriceAlerts(isolated, deliverableMsg.dispatchAt);
      const redisp = await drainDelivery(isolated, work, deliverableMsg.dispatchAt, alert.data.id);
      expect(
        (await consume(isolated, redisp, deliverableMsg.dispatchAt + 10, okFetcher)).ack,
      ).toHaveBeenCalledOnce();
      expect(
        await env.DB.prepare("SELECT state, attempts FROM price_alert_deliveries WHERE id = ?")
          .bind(deliverableMsg.id)
          .first(),
      ).toEqual({ state: "delivered", attempts: 2 });
    } finally {
      finishStopped.resolve(new Response(null, { status: 204 }));
      await stoppedDelivery;
    }

    await observe(isolated, "630", 2000, now + 40);
    await observe(isolated, "630", 1200, now + 41);
    const exhaustedMsg = await drainDelivery(isolated, work, now + 42, alert.data.id);
    const failFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      return new Response(null, { status: 503 });
    };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await consume(
        isolated,
        exhaustedMsg,
        now + 50 + attempt * 10,
        failFetcher,
        attempt,
      );
      expect(res.retry).toHaveBeenCalledOnce();
    }
    const fourthStarted = Promise.withResolvers<void>();
    const finishFourth = Promise.withResolvers<Response>();
    const fourthFetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      fourthStarted.resolve();
      return finishFourth.promise;
    };
    const t4 = now + 200;
    const fourthRun = consume(isolated, exhaustedMsg, t4, fourthFetcher, 4);
    try {
      await fourthStarted.promise;
      expect(
        (await consume(isolated, exhaustedMsg, t4 + 1_000, okFetcher, 1, true)).ack,
      ).toHaveBeenCalledOnce();
      expect(
        await env.DB.prepare("SELECT state, attempts FROM price_alert_deliveries WHERE id = ?")
          .bind(exhaustedMsg.id)
          .first(),
      ).toEqual({ state: "pending", attempts: 4 });

      expect(
        (await consume(isolated, exhaustedMsg, t4 + 31_000, okFetcher, 1, true)).ack,
      ).toHaveBeenCalledOnce();
      expect(
        await env.DB.prepare("SELECT state, attempts FROM price_alert_deliveries WHERE id = ?")
          .bind(exhaustedMsg.id)
          .first(),
      ).toEqual({ state: "dead_letter", attempts: 4 });
    } finally {
      finishFourth.resolve(new Response(null, { status: 204 }));
      await fourthRun;
    }
  } finally {
    await env.DB.prepare("DELETE FROM price_alerts WHERE id = ?").bind(alert.data.id).run();
  }
});
