import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { ALERT_DELIVER } from "../src/alerts/outbox";
import type { WorkerEnv } from "../src/env";
import { NEWS_DELIVER } from "../src/news-webhooks/outbox";
import { handleQueue } from "../src/queue";
import { createAccount, migrate } from "./helpers";

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

const DISPATCH_AT = 1;

/** Stores one verified rule for a new customer with one event that is due, and returns its queue message. */
async function dueDelivery(host: string) {
  const { keyId } = await createAccount({ plan: "starter" });
  const id = `evt_${host}`;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store,
        region, currency, target_minor, created_at, verified_at)
      VALUES (?1, ?2, ?3, 'secret', 'challenge', '', 'steam', 'us', 'USD', 1200, ?4, ?4)`).bind(
      host,
      keyId,
      `https://${host}/price`,
      now,
    ),
    env.DB.prepare(`INSERT INTO price_alert_deliveries (id, alert_id, key_id, payload, observed_at, day, dispatch_at)
      VALUES (?, ?, ?, '{}', ?, 0, ?)`).bind(id, host, keyId, now, DISPATCH_AT),
  ]);
  const body = { kind: ALERT_DELIVER, id, dispatchAt: DISPATCH_AT };
  return { body, ack: vi.fn(), retry: vi.fn(), attempts: 1 };
}

it("reaches a healthy receiver while others in the batch hang, then retries only those", async () => {
  const slow = await Promise.all(
    [1, 2, 3, 4].map((n) => dueDelivery(`slow-${n}.example-shop.com`)),
  );
  const healthy = await dueDelivery("healthy.example-shop.com");
  const contacted = new Set<string>();
  const hanging: (() => void)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const isV4 = url.searchParams.get("type") === "A";
      const Answer = isV4 ? [{ type: 1, data: "93.184.215.14" }] : [];
      return Promise.resolve(Response.json({ Status: 0, Answer }));
    }
    contacted.add(url.hostname);
    if (url.hostname.startsWith("healthy"))
      return Promise.resolve(new Response(null, { status: 204 }));
    return new Promise((_, reject) => {
      hanging.push(() => reject(new DOMException("timed out", "TimeoutError")));
    });
  });

  const batch = { queue: "test-alerts", messages: [...slow, healthy] };
  const handled = handleQueue(batch as unknown as MessageBatch<unknown>, env);
  try {
    await vi.waitFor(() => expect(healthy.ack).toHaveBeenCalledOnce(), 3_000);
    expect(contacted.size).toBe(5);
    for (const { ack, retry } of slow) {
      expect(ack).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
    }
  } finally {
    // Keep timing receivers out, so that the test also ends when they are reached one after the other.
    const timeouts = setInterval(() => hanging.splice(0).forEach((timeout) => timeout()), 10);
    await handled;
    clearInterval(timeouts);
  }
  for (const { ack, retry } of slow) {
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 30 });
  }
  const { results } = await env.DB.prepare(
    "SELECT state, COUNT(*) AS total FROM price_alert_deliveries GROUP BY state ORDER BY state",
  ).all();
  expect(results).toEqual([
    { state: "delivered", total: 1 },
    { state: "pending", total: 4 },
  ]);
});

function dnsOk(input: RequestInfo | URL): Response | null {
  const url = new URL(String(input));
  if (url.hostname !== "cloudflare-dns.com") return null;
  const isV4 = url.searchParams.get("type") === "A";
  const Answer = isV4 ? [{ type: 1, data: "93.184.215.14" }] : [];
  return Response.json({ Status: 0, Answer });
}

async function ensureAlertRule(keyId: string, alertId: string, endpoint: string) {
  const now = Date.now();
  await env.DB.prepare(`INSERT OR IGNORE INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store,
      region, currency, target_minor, created_at, verified_at)
    VALUES (?1, ?2, ?3, 'secret', 'challenge', '', 'steam', 'us', 'USD', 1200, ?4, ?4)`)
    .bind(alertId, keyId, endpoint, now)
    .run();
}

async function dueAlertForRule(keyId: string, alertId: string, endpoint: string, id: string) {
  await ensureAlertRule(keyId, alertId, endpoint);
  await env.DB.prepare(`INSERT INTO price_alert_deliveries (id, alert_id, key_id, payload, observed_at, day, dispatch_at)
    VALUES (?, ?, ?, '{}', ?, 0, ?)`)
    .bind(id, alertId, keyId, Date.now(), DISPATCH_AT)
    .run();
  return {
    body: { kind: ALERT_DELIVER, id, dispatchAt: DISPATCH_AT },
    ack: vi.fn(),
    retry: vi.fn(),
    attempts: 1,
  };
}

async function dueNewsDelivery(keyId: string, endpoint: string, appid: number) {
  const now = Date.now();
  const gameId = crypto.randomUUID();
  const subId = crypto.randomUUID();
  const eventId = "715666559007196081";
  const id = `evt_news_${appid}_${eventId}_${subId}`;
  const published = now - 60_000;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, 'Fixture', 'fixture', 'igdb')",
    ).bind(gameId),
    env.DB.prepare(`INSERT INTO steam_news_items
      (appid, event_id, game_id, published_at, first_seen_at, natural, title, title_key, source_url, kind, facts_kind, api_patch, rights)
      VALUES (?, ?, ?, ?, ?, 1, 'Fixture update', 'fixture update', ?, 'news', 'news', 0, 'clear')`).bind(
      appid,
      eventId,
      gameId,
      published,
      now,
      `https://store.steampowered.com/news/app/${appid}/view/${eventId}`,
    ),
    env.DB.prepare(`INSERT INTO news_webhook_subscriptions
      (id, key_id, game_id, endpoint, signing_secret, challenge, created_at, verified_at)
      VALUES (?, ?, ?, ?, ?, 'challenge', ?, ?)`).bind(
      subId,
      keyId,
      gameId,
      endpoint,
      "a".repeat(64),
      published - 1,
      published - 1,
    ),
    env.DB.prepare(`INSERT INTO news_webhook_deliveries (id, appid, event_id, subscription_id, expires_at, dispatch_at)
      VALUES (?, ?, ?, ?, ?, ?)`).bind(id, appid, eventId, subId, now + 86_400_000, DISPATCH_AT),
  ]);
  return {
    body: { kind: NEWS_DELIVER, id, dispatchAt: DISPATCH_AT },
    ack: vi.fn(),
    retry: vi.fn(),
    attempts: 1,
  };
}

it("serializes same-customer deliveries within a batch while keeping other customers concurrent", async () => {
  const customerA = await createAccount({ plan: "pro" });
  const customerB = await createAccount({ plan: "starter" });
  const customerC = await createAccount({ plan: "starter" });
  const a1 = await dueAlertForRule(
    customerA.keyId,
    "serial-a-1",
    "https://serial.example-shop.com/price-1",
    "evt_serial_a_1",
  );
  const a2 = await dueAlertForRule(
    customerA.keyId,
    "serial-a-2",
    "https://serial.example-shop.com/price-2",
    "evt_serial_a_2",
  );
  const aNews = await dueNewsDelivery(
    customerA.keyId,
    "https://serial.example-shop.com/news",
    972001,
  );
  const bHang = await dueAlertForRule(
    customerB.keyId,
    "shared-b",
    "https://shared.example-shop.com/hanging",
    "evt_shared_b",
  );
  const cHealthy = await dueAlertForRule(
    customerC.keyId,
    "shared-c",
    "https://shared.example-shop.com/healthy",
    "evt_shared_c",
  );

  let serialInFlight = 0;
  let serialMaxInFlight = 0;
  const hanging: (() => void)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const dns = dnsOk(input);
    if (dns) return dns;
    const url = new URL(String(input));
    if (url.hostname === "serial.example-shop.com") {
      serialInFlight += 1;
      serialMaxInFlight = Math.max(serialMaxInFlight, serialInFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(null, { status: 204 });
      } finally {
        serialInFlight -= 1;
      }
    }
    if (url.pathname === "/hanging") {
      return new Promise((_, reject) => {
        hanging.push(() => reject(new DOMException("timed out", "TimeoutError")));
      });
    }
    return new Response(null, { status: 204 });
  });

  const newsEnv = { ...env, NEWS_PAID_READ: "on", NEWS_WEBHOOKS: "on" } as WorkerEnv;
  const batch = { queue: "test-alerts", messages: [bHang, a1, a2, aNews, cHealthy] };
  const handled = handleQueue(batch as unknown as MessageBatch<unknown>, newsEnv);
  try {
    await vi.waitFor(() => {
      expect(cHealthy.ack).toHaveBeenCalledOnce();
      expect(a1.ack).toHaveBeenCalledOnce();
      expect(a2.ack).toHaveBeenCalledOnce();
      expect(aNews.ack).toHaveBeenCalledOnce();
    }, 3_000);
    expect(bHang.ack).not.toHaveBeenCalled();
    expect(bHang.retry).not.toHaveBeenCalled();
    expect(serialMaxInFlight).toBe(1);
  } finally {
    const timeouts = setInterval(() => hanging.splice(0).forEach((timeout) => timeout()), 10);
    await handled;
    clearInterval(timeouts);
  }
  expect(bHang.ack).not.toHaveBeenCalled();
  expect(bHang.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 30 });
  const { results: alerts } = await env.DB.prepare(
    "SELECT id, state FROM price_alert_deliveries WHERE id IN ('evt_serial_a_1', 'evt_serial_a_2', 'evt_shared_b', 'evt_shared_c') ORDER BY id",
  ).all();
  expect(alerts).toEqual([
    { id: "evt_serial_a_1", state: "delivered" },
    { id: "evt_serial_a_2", state: "delivered" },
    { id: "evt_shared_b", state: "pending" },
    { id: "evt_shared_c", state: "delivered" },
  ]);
  const newsState = await env.DB.prepare("SELECT state FROM news_webhook_deliveries WHERE id = ?")
    .bind(aNews.body.id)
    .first("state");
  expect(newsState).toBe("delivered");
});

it("does not overload a single-concurrency receiver across concurrent consumers", async () => {
  const customer = await createAccount({ plan: "starter" });
  const messages = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      dueAlertForRule(
        customer.keyId,
        "burst-rule",
        "https://burst.example-shop.com/price",
        `evt_burst_${String(i).padStart(2, "0")}`,
      ),
    ),
  );

  let inFlight = 0;
  let maxInFlight = 0;
  let posts = 0;
  let queueTail = Promise.resolve();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const dns = dnsOk(input);
    if (dns) return dns;
    posts += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const turn = queueTail.then(() => new Promise((resolve) => setTimeout(resolve, 15)));
    queueTail = turn.then(
      () => undefined,
      () => undefined,
    );
    try {
      await turn;
      return new Response(null, { status: 204 });
    } finally {
      inFlight -= 1;
    }
  });

  const left = [...messages];
  await Promise.all(
    [0, 1].map(async () => {
      while (left.length > 0) {
        const batch = { queue: "test-alerts", messages: left.splice(0, 5) };
        await handleQueue(batch as unknown as MessageBatch<unknown>, env);
      }
    }),
  );

  expect(maxInFlight).toBeLessThanOrEqual(2);
  expect(posts).toBe(20);
  for (const message of messages) {
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  }
  const delivered = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM price_alert_deliveries WHERE alert_id = 'burst-rule' AND state = 'delivered'",
  ).first("total");
  expect(delivered).toBe(20);
});

it("dead-letters -altdlq batches without contacting receivers and falls back cleanly on lane-lookup errors", async () => {
  const dlqCustomer = await createAccount({ plan: "starter" });
  const dlqMessages = await Promise.all([
    dueAlertForRule(
      dlqCustomer.keyId,
      "dlq-rule",
      "https://dlq.example-shop.com/price",
      "evt_dlq_1",
    ),
    dueAlertForRule(
      dlqCustomer.keyId,
      "dlq-rule",
      "https://dlq.example-shop.com/price",
      "evt_dlq_2",
    ),
  ]);
  // A delivery only becomes a dead letter once it has used all four attempts.
  await env.DB.prepare(
    "UPDATE price_alert_deliveries SET attempts = 4 WHERE id IN ('evt_dlq_1', 'evt_dlq_2')",
  ).run();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const dns = dnsOk(input);
    if (dns) return dns;
    return new Response(null, { status: 204 });
  });

  await handleQueue(
    { queue: "test-altdlq", messages: dlqMessages } as unknown as MessageBatch<unknown>,
    env,
  );
  expect(fetchSpy).not.toHaveBeenCalled();
  for (const message of dlqMessages) expect(message.ack).toHaveBeenCalledOnce();
  const { results: dlqStates } = await env.DB.prepare(
    "SELECT id, state FROM price_alert_deliveries WHERE id IN ('evt_dlq_1', 'evt_dlq_2') ORDER BY id",
  ).all();
  expect(dlqStates).toEqual([
    { id: "evt_dlq_1", state: "dead_letter" },
    { id: "evt_dlq_2", state: "dead_letter" },
  ]);

  const fallbackCustomer = await createAccount({ plan: "starter" });
  const fallbackMessages = await Promise.all([
    dueAlertForRule(
      fallbackCustomer.keyId,
      "fallback-rule",
      "https://fallback.example-shop.com/price",
      "evt_fallback_1",
    ),
    dueAlertForRule(
      fallbackCustomer.keyId,
      "fallback-rule",
      "https://fallback.example-shop.com/price",
      "evt_fallback_2",
    ),
  ]);
  let failedOnce = false;
  const failingDb = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return (...args: Parameters<D1Database["batch"]>) => {
          if (!failedOnce) {
            failedOnce = true;
            return Promise.reject(new Error("transient_d1"));
          }
          return target.batch(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await handleQueue(
    { queue: "test-alerts", messages: fallbackMessages } as unknown as MessageBatch<unknown>,
    { ...env, DB: failingDb } as WorkerEnv,
  );
  expect(failedOnce).toBe(true);
  for (const message of fallbackMessages) {
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  }
  const { results: fallbackStates } = await env.DB.prepare(
    "SELECT id, state FROM price_alert_deliveries WHERE id IN ('evt_fallback_1', 'evt_fallback_2') ORDER BY id",
  ).all();
  expect(fallbackStates).toEqual([
    { id: "evt_fallback_1", state: "delivered" },
    { id: "evt_fallback_2", state: "delivered" },
  ]);
});
