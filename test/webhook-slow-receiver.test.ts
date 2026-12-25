import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { ALERT_DELIVER } from "../src/alerts/outbox";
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
