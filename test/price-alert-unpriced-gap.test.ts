import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { ALERT_DRAIN } from "../src/alerts/outbox";
import { handleAlertMessage } from "../src/alerts/queue";
import type { WorkerEnv } from "../src/env";
import { sha256Hex } from "../src/prices/engine";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { createAccount, migrate } from "./helpers";

beforeAll(migrate);

const US = steamAdapter.regions[0];

function price(final: number) {
  const discount_percent = (2000 - final) / 20;
  const final_formatted = `$${final / 100}.00`;
  return {
    success: true,
    data: {
      price_overview: { currency: "USD", initial: 2000, final, discount_percent, final_formatted },
    },
  };
}

async function watch(product: string, now: number) {
  const { keyId } = await createAccount({ plan: "starter" });
  const gameId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, 'Test', 'test', 'igdb')",
    ).bind(gameId),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(product, gameId),
    env.DB.prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store,
        region, currency, target_minor, created_at, verified_at)
      VALUES (?1, ?2, 'https://hooks.example.com/price', 'secret', 'challenge', ?3, '', 'us', 'USD', 1200, ?4, ?4)`).bind(
      crypto.randomUUID(),
      keyId,
      gameId,
      now,
    ),
  ]);
}

it.each([
  ["unavailable", "624", { success: false }],
  ["no_price", "625", { success: true, data: [] }],
])("sends one alert when an %s reading precedes the sale", async (status, product, gap) => {
  const now = Date.now();
  await watch(product, now);
  const work: unknown[] = [];
  const queue = {
    send: async (body: unknown) => {
      work.push(body);
    },
    sendBatch: async (batch: { body: unknown }[]) => {
      work.push(...batch.map(({ body }) => body));
    },
  } as unknown as Queue;
  const isolated: WorkerEnv = { ...env, PRICE_ALERT_QUEUE: queue };
  const observe = async (answer: unknown, fetchedAt: number) => {
    const body = JSON.stringify({ [product]: answer });
    const { offers } = steamAdapter.parseBatch(body, [product], US);
    await applyOffers(isolated, steamAdapter, {
      region: US.code,
      checkKey: `product:${product}`,
      unconfirmedIds: [],
      fetchedAt,
      rawResponses: [{ url: "https://store.steampowered.com/api/appdetails", body }],
      bodyHash: await sha256Hex(body),
      offers,
    });
    return offers[0].status;
  };

  expect(await observe(gap, now + 1)).toBe(status);
  await observe(price(2000), now + 2);
  await observe(gap, now + 3);
  expect(work).toEqual([]);
  await observe(price(1200), now + 4);
  await observe(gap, now + 5);
  await observe(price(1200), now + 6);
  expect(work).toEqual([{ kind: ALERT_DRAIN }]);

  const events: unknown[] = [];
  const receiver: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const isV4 = url.searchParams.get("type") === "A";
      return Response.json({ Status: 0, Answer: isV4 ? [{ type: 1, data: "93.184.215.14" }] : [] });
    }
    events.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  };
  while (work.length) {
    const message = { body: work.shift(), ack() {}, retry() {}, attempts: 1 };
    const delivery = message as unknown as Message<unknown>;
    await handleAlertMessage(isolated, "test-alerts", delivery, now + 7, receiver);
  }
  expect(events).toEqual([
    expect.objectContaining({
      productId: product,
      previousMinor: 2000,
      finalMinor: 1200,
      observedAt: new Date(now + 4).toISOString(),
    }),
  ]);
});
