import { createHmac } from "node:crypto";
import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import wrangler from "../wrangler.jsonc?raw";
import type { WorkerEnv } from "../src/env";
import worker from "../src/index";
import { handleNewsWebhookMessage } from "../src/news-webhooks/delivery";
import { NEWS_DELIVER, NEWS_DRAIN, type DeliveryMessage } from "../src/news-webhooks/outbox";
import { pollSteam } from "../src/news/ingest";
import { NEWS_CRON } from "../src/news/queue";
import { OFFICIAL_FEED, rssUrl, type Fetch } from "../src/news/steam";
import { DAY_MS, SLOT_MS } from "../src/news/storage";
import { ADMIN_TOKEN, BASE, admin, createAccount, migrate } from "./helpers";

const NOW = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
const PUBLISHED = NOW - 60_000;
const EVENT = "715666559007196081";
const BACKFILL = "715666559007196082";
const TITLE = "Fixture update build 715";
const BODY = "Damage: 30 to 27. Synthetic official notice stays private.";
const SECRET = "a".repeat(64);
const LEGACY_APP = 971100;
const sourceUrl = (appid: number, event = EVENT) =>
  `https://store.steampowered.com/news/app/${appid}/view/${event}`;

let legacyGame: string;
beforeAll(async () => {
  const deliveryMigration = env.TEST_MIGRATIONS.findIndex(({ name }) =>
    name.endsWith("_news_webhook_delivery.sql"),
  );
  expect(deliveryMigration).toBeGreaterThan(0);
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, deliveryMigration));
  legacyGame = await fixture(LEGACY_APP);
  await env.DB.prepare(`INSERT INTO steam_news_items
    (appid, event_id, game_id, published_at, first_seen_at, natural, title, title_key, source_url, kind, facts_kind, api_patch, rights)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'news', 'news', 0, 'clear')`)
    .bind(
      LEGACY_APP,
      EVENT,
      legacyGame,
      PUBLISHED,
      NOW,
      TITLE,
      TITLE.toLowerCase(),
      sourceUrl(LEGACY_APP),
    )
    .run();
  await migrate();
});

async function fixture(appid: number) {
  const game = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, 'Internal catalog title', 'fixture', 'igdb')",
    ).bind(game),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(String(appid), game),
    env.DB.prepare("INSERT INTO steam_news_sources (appid, first_success) VALUES (?, ?)").bind(
      appid,
      NOW - SLOT_MS,
    ),
  ]);
  return game;
}

async function subscriber(game: string, plan = "pro", verifiedAt: number | null = PUBLISHED - 1) {
  const account = await createAccount({ plan });
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO news_webhook_subscriptions
    (id, key_id, game_id, endpoint, signing_secret, challenge, created_at, verified_at)
    VALUES (?, ?, ?, ?, ?, 'fixture', ?, ?)`)
    .bind(
      id,
      account.keyId,
      game,
      `https://hooks.example.com/${id}`,
      SECRET,
      PUBLISHED - 1,
      verifiedAt,
    )
    .run();
  return { id, ...account };
}

function feed(appid: number, title = TITLE, reservation = false, publishedAt = PUBLISHED): Fetch {
  return async (url) => {
    if (url === rssUrl(appid)) {
      if (reservation)
        return new Response(null, { status: 304, headers: { "TDM-Reservation": "1" } });
      return new Response(
        `<rss version="2.0"><channel><link>https://store.steampowered.com/news/app/${appid}/</link>
        <language>en-us</language><generator>Steam News RSS</generator>
        <item><title>${title}</title><link>${sourceUrl(appid)}</link><pubDate>${new Date(publishedAt).toUTCString()}</pubDate>
        <description>${BODY}</description></item></channel></rss>`,
        { headers: { "content-type": "text/xml", ETag: '"fixture"' } },
      );
    }
    return Response.json({
      appnews: {
        appid,
        newsitems: [
          {
            appid,
            gid: "555",
            title,
            contents: BODY,
            date: publishedAt / 1_000,
            feedname: OFFICIAL_FEED,
            url: sourceUrl(appid),
          },
          {
            appid,
            gid: "556",
            title: "Backfill",
            contents: BODY,
            date: publishedAt / 1_000,
            feedname: OFFICIAL_FEED,
            url: sourceUrl(appid, BACKFILL),
          },
          {
            appid,
            gid: "557",
            title: "Press sentinel",
            contents: "Press body",
            date: publishedAt / 1_000,
            feedname: "press",
            url: sourceUrl(appid, "557"),
          },
        ],
      },
    });
  };
}

function poll(appid: number, at: number, fetch = feed(appid)) {
  return pollSteam(env, appid, at, { fetch, now: () => at, jitter: () => 0 });
}

function lane() {
  const work: ({ kind: typeof NEWS_DRAIN } | DeliveryMessage)[] = [];
  const queue = {
    send: async (body: (typeof work)[number]) => {
      work.push(body);
    },
    sendBatch: async (batch: { body: DeliveryMessage }[]) => {
      work.push(...batch.map(({ body }) => body));
    },
  } as unknown as Queue;
  const isolated = {
    ...env,
    PRICE_ALERT_QUEUE: queue,
    NEWS_PAID_READ: "on",
    NEWS_WEBHOOKS: "on",
  } as WorkerEnv;
  const fetcher = vi.fn<typeof fetch>();
  const receipts: { body: Record<string, unknown>; sentAt: number }[] = [];
  let status = 204;
  let dnsChange: (() => Promise<void>) | undefined;
  let postHold:
    | { started: PromiseWithResolvers<void>; finish: PromiseWithResolvers<Response> }
    | undefined;
  fetcher.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const a = url.searchParams.get("type") === "A";
      if (a) await dnsChange?.();
      return Response.json({ Status: 0, Answer: a ? [{ type: 1, data: "93.184.215.14" }] : [] });
    }
    if (postHold) {
      const hold = postHold;
      postHold = undefined;
      hold.started.resolve();
      return hold.finish.promise;
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    const timestamp = headers.get("X-GDA-Timestamp")!;
    const signature = createHmac("sha256", SECRET)
      .update(`${timestamp}.${String(init?.body)}`)
      .digest("hex");
    expect(headers.get("X-GDA-Signature")).toBe(`v1=${signature}`);
    expect(headers.get("X-GDA-Event-Id")).toBe(body.id);
    expect(url.pathname).toBe(`/${String(body.subscriptionId)}`);
    expect(init?.redirect).toBe("manual");
    receipts.push({ body, sentAt: Number(timestamp) });
    return new Response(null, { status });
  });
  async function consume(body: unknown, at: number, dlq = false, attempts = 1) {
    const ack = vi.fn();
    const retry = vi.fn();
    await expect(
      handleNewsWebhookMessage(
        isolated,
        dlq ? "site-altdlq" : "site-alerts",
        { body, ack, retry, attempts } as unknown as Message<unknown>,
        () => at,
        fetcher,
      ),
    ).resolves.toBe(true);
    return { ack, retry };
  }
  async function dispatch(at: number, recover = false) {
    if (recover) {
      await worker.scheduled({ cron: NEWS_CRON, scheduledTime: at, noRetry() {} }, isolated);
    } else {
      work.push({ kind: NEWS_DRAIN });
    }
    const messages: DeliveryMessage[] = [];
    let drains = 0;
    while (work.length) {
      const body = work.shift()!;
      if (body.kind === NEWS_DELIVER) messages.push(body);
      else {
        drains += 1;
        expect(drains).toBeLessThan(20);
        expect((await consume(body, at)).ack).toHaveBeenCalledOnce();
      }
    }
    return messages;
  }
  return {
    isolated,
    receipts,
    consume,
    dispatch,
    fail: () => {
      status = 503;
    },
    succeed: () => {
      status = 204;
    },
    changeDuringDns: (run: () => Promise<void>) => {
      dnsChange = run;
    },
    holdNextPost: () => {
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<Response>();
      postHold = { started, finish };
      return { started: started.promise, finish };
    },
  };
}

it("signs one identity-only delivery per eligible subscriber and ignores replay, edits, backfill, and press", async () => {
  const appid = 971101;
  const game = await fixture(appid);
  const otherGame = await fixture(971199);
  const allowed = await Promise.all([subscriber(game), subscriber(game, "business")]);
  await Promise.all([
    subscriber(otherGame),
    subscriber(game, "pro", null),
    subscriber(game, "pro", PUBLISHED + 1),
  ]);
  expect(await poll(appid, NOW)).toBe("ok");
  const receiver = lane();
  const deliveries = await receiver.dispatch(NOW);
  expect(deliveries).toHaveLength(2);
  for (const delivery of deliveries) {
    expect(Object.keys(delivery).sort()).toEqual(["dispatchAt", "id", "kind"]);
    expect((await receiver.consume(delivery, NOW)).ack).toHaveBeenCalledOnce();
    expect((await receiver.consume(delivery, NOW + 1)).ack).toHaveBeenCalledOnce();
  }
  expect(await poll(appid, NOW + SLOT_MS, feed(appid, "Edited build 715"))).toBe("ok");
  expect(await receiver.dispatch(NOW + SLOT_MS)).toEqual([]);
  expect(receiver.receipts.map((row) => row.body.subscriptionId).sort()).toEqual(
    allowed.map((row) => row.id).sort(),
  );
  for (const { body, sentAt } of receiver.receipts) {
    expect(sentAt).toBe(NOW / 1_000);
    expect(body).toEqual({
      id: expect.any(String),
      gameId: game,
      type: "game.news.published",
      subscriptionId: expect.any(String),
      item: {
        title: TITLE,
        source: "Steam",
        source_url: sourceUrl(appid),
        published_at: PUBLISHED,
        kind: "news",
        version: null,
        build: "715",
        summary: expect.any(String),
        changed_value: { metric: "damage", before: "30", after: "27" },
      },
    });
  }
  const { results } = await env.DB.prepare("SELECT * FROM news_webhook_deliveries WHERE appid = ?")
    .bind(appid)
    .all();
  expect(results).toHaveLength(2);
  expect(Object.keys(results[0]).sort()).toEqual([
    "appid",
    "attempts",
    "dispatch_at",
    "event_id",
    "expires_at",
    "id",
    "last_http_status",
    "lease_until",
    "redriven",
    "state",
    "subscription_id",
  ]);
});

it("pages past 24 verified subscribers and includes a subscription on a merged game", async () => {
  const appid = 971105;
  const game = await fixture(appid);
  const alias = await fixture(971106);
  const subscriptions = await Promise.all([
    ...Array.from({ length: 24 }, () => subscriber(game)),
    subscriber(alias, "business"),
  ]);
  await env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?").bind(game, alias).run();
  expect(await poll(appid, NOW)).toBe("ok");
  const receiver = lane();
  expect((await receiver.consume({ kind: NEWS_DRAIN }, NOW)).ack).toHaveBeenCalledOnce();
  expect(
    await env.DB.prepare("SELECT count(*) AS total FROM news_webhook_deliveries WHERE appid = ?")
      .bind(appid)
      .first("total"),
  ).toBe(24);
  const deliveries = await receiver.dispatch(NOW);
  expect(deliveries.map(({ id }) => id).sort()).toEqual(
    subscriptions.map(({ id }) => `evt_news_${appid}_${EVENT}_${id}`).sort(),
  );
  for (const delivery of deliveries) {
    expect((await receiver.consume(delivery, NOW)).ack).toHaveBeenCalledOnce();
  }
  expect(await receiver.dispatch(NOW + 1)).toEqual([]);
});

it("skips pre-migration publications and clears an expired cursor without delaying a fresh publication", async () => {
  const expiredApp = 971107;
  const freshApp = 971108;
  await subscriber(legacyGame);
  const expired = await fixture(expiredApp);
  const fresh = await fixture(freshApp);
  await subscriber(expired);
  const recipient = await subscriber(fresh);
  expect(await poll(expiredApp, NOW)).toBe("ok");
  const cutoff = NOW + DAY_MS;
  expect(await poll(freshApp, cutoff, feed(freshApp, TITLE, false, PUBLISHED + DAY_MS))).toBe("ok");

  const receiver = lane();
  const deliveries = await receiver.dispatch(cutoff);
  expect(deliveries).toEqual([
    {
      kind: NEWS_DELIVER,
      id: `evt_news_${freshApp}_${EVENT}_${recipient.id}`,
      dispatchAt: expect.any(Number),
    },
  ]);
  expect((await receiver.consume(deliveries[0], cutoff)).ack).toHaveBeenCalledOnce();
  expect(await receiver.dispatch(cutoff, true)).toEqual([]);
  expect(
    (
      await env.DB.prepare(`SELECT appid, webhook_cursor, webhook_first_seen_at FROM steam_news_publications
    WHERE appid IN (?, ?) ORDER BY appid`)
        .bind(LEGACY_APP, expiredApp)
        .all()
    ).results,
  ).toEqual([
    { appid: LEGACY_APP, webhook_cursor: null, webhook_first_seen_at: null },
    { appid: expiredApp, webhook_cursor: null, webhook_first_seen_at: NOW },
  ]);
});

it("reprojects a retry after reservation and stops queued sends on publisher removal, downgrade and key revocation", async () => {
  const appid = 971102;
  const game = await fixture(appid);
  const target = await subscriber(game);
  const revoked = await subscriber(game, "business");
  const downgraded = await subscriber(game);
  await poll(appid, NOW);
  const receiver = lane();
  const deliveries = await receiver.dispatch(NOW);
  const deliveryFor = (id: string) => deliveries.find((delivery) => delivery.id.endsWith(id))!;
  const retry = deliveryFor(target.id);
  receiver.fail();
  expect((await receiver.consume(retry, NOW)).retry).toHaveBeenCalledOnce();
  expect(receiver.receipts[0].body.item).toHaveProperty("summary");
  await poll(appid, NOW + SLOT_MS, feed(appid, TITLE, true));

  receiver.succeed();
  await receiver.consume(retry, NOW + SLOT_MS);
  expect(receiver.receipts[1]).toEqual({
    body: {
      ...receiver.receipts[0].body,
      item: {
        title: TITLE,
        source: "Steam",
        source_url: sourceUrl(appid),
        published_at: PUBLISHED,
        kind: "news",
        version: null,
        build: "715",
      },
    },
    sentAt: (NOW + SLOT_MS) / 1_000,
  });

  receiver.changeDuringDns(async () => {
    await env.DB.prepare("UPDATE accounts SET plan = 'starter' WHERE id = ?")
      .bind(downgraded.accountId)
      .run();
  });
  await receiver.consume(deliveryFor(downgraded.id), NOW + SLOT_MS);
  expect(
    (await admin(`/v1/admin/accounts/${revoked.accountId}/keys/${revoked.keyId}`, "DELETE")).status,
  ).toBe(200);
  await receiver.consume(deliveryFor(revoked.id), NOW + SLOT_MS);
  expect(receiver.receipts).toHaveLength(2);

  const otherApp = 971103;
  await subscriber(await fixture(otherApp));
  await poll(otherApp, NOW);
  const [removed] = await receiver.dispatch(NOW);
  receiver.fail();
  await receiver.consume(removed, NOW);
  const route = "/v1/admin/news/takedowns";
  expect(
    (
      await admin(route, "POST", {
        id: "webhook-removal",
        appid: otherApp,
        source_url: sourceUrl(otherApp),
        received_at: NOW,
        assigned_to: "fixture-support",
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await admin(`${route}/webhook-removal/complete`, "POST", {
        completed_by: "fixture-support",
        verification_ref: "synthetic-case",
      })
    ).status,
  ).toBe(200);
  await receiver.consume(removed, NOW + SLOT_MS);
  await receiver.consume(removed, NOW + SLOT_MS, true);
  expect(await receiver.dispatch(NOW + SLOT_MS)).toEqual([]);
  expect(receiver.receipts).toHaveLength(3);
  expect(
    await env.DB.prepare("SELECT id FROM news_webhook_deliveries WHERE id = ?")
      .bind(removed.id)
      .first(),
  ).toBeNull();
});

it("cancels a queued Steam webhook when a catalog merge reveals a removed publisher copy", async () => {
  const appid = 971109;
  const game = await fixture(appid);
  const publisherGame = await fixture(971110);
  const recipient = await subscriber(game);
  expect(await poll(appid, NOW)).toBe("ok");
  const receiver = lane();
  const deliveries = await receiver.dispatch(NOW);
  const delivery = deliveries.find(({ id }) => id.endsWith(recipient.id))!;

  const url = "https://www.guildwars2.com/en/news/webhook-takedown-fixture/";
  await env.DB.prepare(`INSERT INTO publisher_news_items
    (source, source_url, game_id, title, title_key, title_hash, published_at, first_seen_at, kind, facts_kind, rights)
    SELECT 'arenanet', ?, ?, title, title_key, title_hash, published_at, first_seen_at, 'news', 'news', 'unresolved'
    FROM steam_news_items WHERE appid = ? AND event_id = ?`)
    .bind(url, publisherGame, appid, EVENT)
    .run();

  const route = "/v1/admin/news/publisher-takedowns";
  const id = "webhook-publisher-copy";
  expect(
    (
      await admin(route, "POST", {
        id,
        source_url: url,
        received_at: NOW,
        assigned_to: "fixture-support",
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await admin(`${route}/${id}/complete`, "POST", {
        completed_by: "fixture-support",
        verification_ref: "synthetic-case",
      })
    ).status,
  ).toBe(200);
  await env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?")
    .bind(game, publisherGame)
    .run();

  expect((await receiver.consume(delivery, NOW)).ack).toHaveBeenCalledOnce();
  expect(receiver.receipts).toEqual([]);
  expect(
    await env.DB.prepare("SELECT state FROM news_webhook_deliveries WHERE id = ?")
      .bind(delivery.id)
      .first("state"),
  ).toBe("cancelled");
});

it("recovers a lost dispatch, fences stale queue and DLQ messages, and redrives the same event once", async () => {
  const appid = 971104;
  await subscriber(await fixture(appid));
  await poll(appid, NOW);
  const receiver = lane();
  const [lost] = await receiver.dispatch(NOW);
  expect(await receiver.dispatch(NOW + 1)).toEqual([]);
  const [reclaimed] = await receiver.dispatch(lost.dispatchAt, true);
  expect(reclaimed).toEqual({ ...lost, dispatchAt: expect.any(Number) });
  expect(reclaimed.dispatchAt).toBeGreaterThan(lost.dispatchAt);
  await receiver.consume(lost, lost.dispatchAt, true);
  await receiver.consume(lost, lost.dispatchAt);
  expect(receiver.receipts).toEqual([]);

  receiver.fail();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    expect(
      (await receiver.consume(reclaimed, lost.dispatchAt + attempt * 10, false, attempt)).retry,
    ).toHaveBeenCalledOnce();
  }
  const fourthAt = lost.dispatchAt + 100;
  const fourthHold = receiver.holdNextPost();
  const fourthRun = receiver.consume(reclaimed, fourthAt, false, 4);
  try {
    await fourthHold.started;
    await receiver.consume(lost, fourthAt + 31_000, true);
    expect(
      await env.DB.prepare("SELECT state FROM news_webhook_deliveries WHERE id = ?")
        .bind(lost.id)
        .first("state"),
    ).toBe("pending");
    await receiver.consume(reclaimed, fourthAt + 1_000, true);
    expect(
      await env.DB.prepare("SELECT state FROM news_webhook_deliveries WHERE id = ?")
        .bind(lost.id)
        .first("state"),
    ).toBe("pending");
    await receiver.consume(reclaimed, fourthAt + 31_000, true);
    expect(
      await env.DB.prepare("SELECT state FROM news_webhook_deliveries WHERE id = ?")
        .bind(lost.id)
        .first("state"),
    ).toBe("dead_letter");
  } finally {
    fourthHold.finish.resolve(new Response(null, { status: 204 }));
    await fourthRun;
  }

  receiver.succeed();
  const path = `/v1/admin/news-webhooks/deliveries/${lost.id}/retry`;
  const redrive = (token?: string) =>
    worker.fetch(
      new Request(BASE + path, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
      receiver.isolated,
      createExecutionContext(),
    );
  expect((await redrive()).status).toBe(401);
  expect((await redrive(ADMIN_TOKEN)).status).toBe(202);
  expect((await redrive(ADMIN_TOKEN)).status).toBe(409);
  const [retry] = await receiver.dispatch(reclaimed.dispatchAt);
  expect(retry.id).toBe(lost.id);
  expect((await receiver.consume(retry, reclaimed.dispatchAt)).ack).toHaveBeenCalledOnce();
  expect(receiver.receipts).toHaveLength(4);
});

it("retries a repeated news webhook after a stopped delivery's 30-second lease ends instead of waiting 15 minutes", async () => {
  const appid = 971111;
  await subscriber(await fixture(appid));
  expect(await poll(appid, NOW)).toBe("ok");
  const receiver = lane();
  const [delivery] = await receiver.dispatch(NOW);
  expect(delivery.dispatchAt).toBe(NOW + 15 * 60_000);

  const hold = receiver.holdNextPost();
  const firstDelivery = receiver.consume(delivery, NOW, false, 1);
  try {
    await hold.started;
    const repeated = await receiver.consume(delivery, NOW + 1_000, false, 2);
    expect(await receiver.dispatch(NOW + 5 * 60_000, true)).toEqual([]);
    expect(await receiver.dispatch(NOW + 10 * 60_000, true)).toEqual([]);
    expect(repeated.ack).not.toHaveBeenCalled();
    expect(repeated.retry).toHaveBeenCalledOnce();
    const { delaySeconds } = repeated.retry.mock.calls[0][0] as { delaySeconds: number };
    expect(delaySeconds).toBe(29);
    expect(receiver.receipts).toEqual([]);
    expect(
      await env.DB.prepare(
        "SELECT state, attempts, lease_until FROM news_webhook_deliveries WHERE id = ?",
      )
        .bind(delivery.id)
        .first(),
    ).toEqual({ state: "pending", attempts: 1, lease_until: NOW + 30_000 });

    const afterLease = NOW + 1_000 + delaySeconds * 1_000;
    const recovered = await receiver.consume(delivery, afterLease, false, 3);
    expect(recovered.ack).toHaveBeenCalledOnce();
    expect(recovered.retry).not.toHaveBeenCalled();
    expect(receiver.receipts).toHaveLength(1);
    expect(
      await env.DB.prepare("SELECT state, attempts FROM news_webhook_deliveries WHERE id = ?")
        .bind(delivery.id)
        .first(),
    ).toEqual({ state: "delivered", attempts: 2 });
  } finally {
    hold.finish.resolve(new Response(null, { status: 204 }));
    await firstDelivery;
  }
});

it("does not double-send a live news webhook and keeps live or deliverable events pending when lease waits hit the DLQ", async () => {
  const maxRetries = (
    JSON.parse(wrangler) as {
      queues: { consumers: { queue: string; max_retries: number }[] };
    }
  ).queues.consumers.find(({ queue }) => queue.endsWith("-alerts"))!.max_retries;
  expect(maxRetries).toBe(3);

  const liveApp = 971112;
  await subscriber(await fixture(liveApp));
  expect(await poll(liveApp, NOW)).toBe("ok");
  const liveReceiver = lane();
  const [liveDeliveryMsg] = await liveReceiver.dispatch(NOW);
  const liveHold = liveReceiver.holdNextPost();
  const liveRun = liveReceiver.consume(liveDeliveryMsg, NOW, false, 1);
  let liveDelay = 0;
  try {
    await liveHold.started;
    for (let attempt = 2; attempt <= maxRetries + 1; attempt += 1) {
      const waited = await liveReceiver.consume(
        liveDeliveryMsg,
        NOW + attempt * 1_000,
        false,
        attempt,
      );
      expect(waited.ack).not.toHaveBeenCalled();
      expect(waited.retry).toHaveBeenCalledOnce();
      liveDelay = (waited.retry.mock.calls[0][0] as { delaySeconds: number }).delaySeconds;
    }
    expect(
      (await liveReceiver.consume(liveDeliveryMsg, NOW + 5_000, true, 1)).ack,
    ).toHaveBeenCalledOnce();
    expect(
      await env.DB.prepare(
        "SELECT state, attempts, lease_until FROM news_webhook_deliveries WHERE id = ?",
      )
        .bind(liveDeliveryMsg.id)
        .first(),
    ).toEqual({ state: "pending", attempts: 1, lease_until: NOW + 30_000 });
    expect(liveReceiver.receipts).toEqual([]);
  } finally {
    liveHold.finish.resolve(new Response(null, { status: 204 }));
    const settled = await liveRun;
    expect(settled.ack).toHaveBeenCalledOnce();
  }
  const afterLive = await liveReceiver.consume(
    liveDeliveryMsg,
    NOW + (maxRetries + 1) * 1_000 + liveDelay * 1_000,
    false,
    3,
  );
  expect(afterLive.ack).toHaveBeenCalledOnce();
  expect(afterLive.retry).not.toHaveBeenCalled();
  expect(
    await env.DB.prepare("SELECT state, attempts FROM news_webhook_deliveries WHERE id = ?")
      .bind(liveDeliveryMsg.id)
      .first(),
  ).toEqual({ state: "delivered", attempts: 1 });

  const deliverableApp = 971113;
  await subscriber(await fixture(deliverableApp));
  expect(await poll(deliverableApp, NOW)).toBe("ok");
  const deliverableReceiver = lane();
  const [deliverableMsg] = await deliverableReceiver.dispatch(NOW);
  const stoppedHold = deliverableReceiver.holdNextPost();
  const stoppedRun = deliverableReceiver.consume(deliverableMsg, NOW, false, 1);
  try {
    await stoppedHold.started;
    for (let attempt = 2; attempt <= maxRetries + 1; attempt += 1) {
      const waited = await deliverableReceiver.consume(
        deliverableMsg,
        NOW + attempt * 1_000,
        false,
        attempt,
      );
      expect(waited.retry).toHaveBeenCalledOnce();
    }
    expect(
      (await deliverableReceiver.consume(deliverableMsg, NOW + 31_000, true, 1)).ack,
    ).toHaveBeenCalledOnce();
    expect(
      await env.DB.prepare("SELECT state, attempts FROM news_webhook_deliveries WHERE id = ?")
        .bind(deliverableMsg.id)
        .first(),
    ).toEqual({ state: "pending", attempts: 1 });

    const [redisp] = await deliverableReceiver.dispatch(deliverableMsg.dispatchAt, true);
    expect(redisp.id).toBe(deliverableMsg.id);
    expect(
      (await deliverableReceiver.consume(redisp, deliverableMsg.dispatchAt + 10, false, 1)).ack,
    ).toHaveBeenCalledOnce();
    expect(deliverableReceiver.receipts).toHaveLength(1);
    expect(
      await env.DB.prepare("SELECT state, attempts FROM news_webhook_deliveries WHERE id = ?")
        .bind(deliverableMsg.id)
        .first(),
    ).toEqual({ state: "delivered", attempts: 2 });
  } finally {
    stoppedHold.finish.resolve(new Response(null, { status: 204 }));
    await stoppedRun;
  }
});
