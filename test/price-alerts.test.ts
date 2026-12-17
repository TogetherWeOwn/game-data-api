import { createHmac } from "node:crypto";
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  CAPTURE_ROWS as RECOVERY_ROWS,
  holdStatement,
  LIFT_SQL,
  MARKS_SQL,
  mismatched,
  releaseStatements,
  SNAPSHOT_SQL,
  startOf,
  uncaptured,
} from "../scripts/alert-recovery.mjs";
import { replayCapture } from "../scripts/alert-replay-worker";
import { ALERT_DELIVER, ALERT_DRAIN, DAY_MS, schedulePriceAlerts } from "../src/alerts/outbox";
import { handleAlertMessage } from "../src/alerts/queue";
import { type WorkerEnv } from "../src/env";
import { CAPTURE_ROWS } from "../src/prices/capture";
import { sha256Hex } from "../src/prices/engine";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { xboxAdapter } from "../src/stores/xbox/adapter";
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
  adapter = steamAdapter,
) {
  const rawResponses = [
    { url: "https://store.steampowered.com/api/appdetails", body: String(finalMinor) },
  ];
  return applyOffers(
    isolated,
    { ...adapter, apiSellable },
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
  expect((await consume(isolated, delivery, now + 21, fetcher)).ack).toHaveBeenCalledOnce();
  expect(bodies).toHaveLength(4);
  expect(new Set(bodies).size).toBe(1);
  const log = await (await call(`${root}/deliveries`, { key })).text();
  expect(JSON.parse(log)).toMatchObject({
    data: [{ state: "dead_letter", attempts: 4, lastHttpStatus: 503 }],
  });
  expect(log).not.toContain("details omitted from log");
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

it.each([
  ["steam", steamAdapter],
  ["xbox", xboxAdapter],
] as const)(
  "releases only the %s drops a verified replay raised, once, within their day",
  async (store, adapter) => {
    const { key, keyId, accountId } = await createAccount({ plan: "starter" });
    const alert = await activeAlert(key, { store });
    const { isolated, work } = lane();
    // the replay's database starts as the live one did when the starting export was taken
    const replica = { ...isolated, DB: env.UNMIGRATED_DB };
    await applyD1Migrations(env.UNMIGRATED_DB, env.TEST_MIGRATIONS);
    for (const [table, rowId] of [
      ["accounts", accountId],
      ["api_keys", keyId],
      ["price_alerts", alert.data.id],
    ]) {
      const row = (await env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`)
        .bind(rowId)
        .first())!;
      const columns = Object.keys(row);
      await env.UNMIGRATED_DB.prepare(
        `INSERT INTO ${table} (${columns}) VALUES (${columns.map(() => "?")})`,
      )
        .bind(...Object.values(row))
        .run();
    }
    const id = (name: string) =>
      store === "steam"
        ? String(7_100_000 + name.charCodeAt(0))
        : `9NHOLD${String(name.charCodeAt(0)).padStart(6, "0")}`;
    const products = ["a", "b", "c", "e", "f", "g"].map(id);
    const posts: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return dns(url);
      const event = JSON.parse(String(init?.body)) as {
        alertId: string;
        productId: string;
        finalMinor: number;
      };
      if (event.alertId === alert.data.id) posts.push(`${event.productId}:${event.finalMinor}`);
      return new Response(null, { status: 204 });
    };
    const drain = async (now: number) => {
      await schedulePriceAlerts(isolated, now);
      await consumeAll(isolated, work, now, fetcher);
    };
    const run = async (statements: string[]) => {
      for (const statement of statements) await env.DB.prepare(statement).run();
    };
    const seq = async () =>
      (await env.DB.prepare("SELECT MAX(seq) AS seq FROM price_input_capture").first<number>(
        "seq",
      ))!;
    const held = async () =>
      (
        await env.DB.prepare(`SELECT product_id, final_minor, held FROM price_alert_drops
      WHERE store = ? AND product_id IN (SELECT value FROM json_each(?)) ORDER BY product_id, final_minor`)
          .bind(store, JSON.stringify(products))
          .all()
      ).results;
    // both databases read the same thing, the live one under the hold
    const both = async (product: string, finalMinor: number, at: number) => {
      await observe(isolated, id(product), finalMinor, at, true, adapter);
      await observe(replica, id(product), finalMinor, at, true, adapter);
    };

    const start = Date.now() + 1000;
    for (const product of ["a", "b", "c"]) await both(product, 2000, start);
    const after = await seq();
    await env.DB.prepare(holdStatement("recovery", { sha: "start", after })).run();
    await observe(isolated, id("a"), 1100, start + 10, true, adapter);
    await observe(isolated, id("b"), 2000, start + 10, true, adapter);
    await observe(isolated, id("c"), 1040, start + 10, true, adapter);
    const through = await seq();
    // the bad build's own drops: one for an unchanged price, one with a wrong price, one for a reading no capture holds
    const bad = env.DB
      .prepare(`INSERT INTO price_alert_drops (store, product_id, region, currency, game_id, previous_minor,
      final_minor, observed_at) VALUES (?, ?, 'us', 'USD', '', 2000, ?, ?)`);
    await env.DB.batch([
      bad.bind(store, id("b"), 900, start + 10),
      env.DB.prepare(
        "UPDATE price_alert_drops SET final_minor = 1150 WHERE store = ? AND product_id = ?",
      ).bind(store, id("c")),
      bad.bind(store, id("f"), 1000, start + 11),
    ]);
    expect(await held()).toEqual([
      { product_id: id("a"), final_minor: 1100, held: 1 },
      { product_id: id("b"), final_minor: 900, held: 1 },
      { product_id: id("c"), final_minor: 1150, held: 1 },
      { product_id: id("f"), final_minor: 1000, held: 1 },
    ]);
    await drain(start + 100);
    expect(posts).toEqual([]);

    const replay = await replayCapture({ ...replica, END: env.DB }, after, through);
    const replayed = replay.replayed.map(([s, region, at]) => [s, region, at] as const);
    expect(replay.movements.map((move) => [move.product_id, move.final_minor]).sort()).toEqual([
      [id("a"), 1100],
      [id("c"), 1040],
    ]);
    // a price fall the replay saw in a reading observed over a day ago is past its delivery day
    const old: [string, string, number] = [store, "us", start - 2 * DAY_MS];
    const pass = releaseStatements({
      replayed: [...replayed, old],
      movements: [
        ...replay.movements,
        { ...replay.movements[0], product_id: id("e"), observed_at: old[2] },
      ],
    });
    await run(pass.slice(0, 2)); // stopped partway
    for (const [index, statement] of pass.entries()) await run([statement, pass[index]]); // two passes overlapping
    await run(pass); // a rerun after a lost answer
    expect(await held()).toEqual([
      { product_id: id("a"), final_minor: 1100, held: 0 },
      { product_id: id("c"), final_minor: 1040, held: 0 },
      { product_id: id("f"), final_minor: 1000, held: 1 },
    ]);
    await drain(start + 200);
    expect(posts.sort()).toEqual([`${id("a")}:1100`, `${id("c")}:1040`]);
    await run(pass);
    expect(await held()).toEqual([{ product_id: id("f"), final_minor: 1000, held: 1 }]);
    await drain(start + 300);
    expect(posts).toHaveLength(2);

    // the last pass after the hold ends releases what was raised under it
    await observe(isolated, id("g"), 2000, start + 20, true, adapter);
    await observe(isolated, id("g"), 1100, start + 30, true, adapter);
    const last = await seq();
    await env.DB.prepare(LIFT_SQL).run();
    expect(
      await env.DB.prepare("SELECT lifted_through FROM price_alert_hold").first("lifted_through"),
    ).toBe(last);
    const { replayed: later, movements: raised } = await replayCapture(
      { ...replica, END: env.DB },
      through,
      last,
    );
    const tail = releaseStatements({
      replayed: later.map(([s, region, at]) => [s, region, at]),
      movements: raised,
    });
    await run(tail);
    await run(tail);
    await drain(start + 400);
    expect(posts.sort()).toEqual([`${id("a")}:1100`, `${id("c")}:1040`, `${id("g")}:1100`]);

    // a held drop no pass covered goes unsent once its day is over
    await drain(start + 11 + DAY_MS + 1);
    expect(await held()).toEqual([]);
    expect(posts).toHaveLength(3);
  },
);

it("lists the successes a build without the capture committed since an earlier listing", async () => {
  const { isolated } = lane();
  const at = Date.now() + 1000;
  const marks = async () => (await env.DB.prepare(MARKS_SQL).all()).results;
  const success = env.DB
    .prepare(`UPDATE price_check SET checked_at = MAX(checked_at, ?1), last_success_at = ?1,
    body_hash = 'old build' WHERE store = 'steam' AND region = 'us' AND check_key = ?2`);
  const mark = (product: string, time: number) => ({
    store: "steam",
    region: "us",
    check_key: `product:${product}`,
    at: time,
  });
  for (const product of ["631", "632"]) await observe(isolated, product, 2000, at);
  await success.bind(at + 1, "product:632").run();
  const earlier = await marks();
  expect(earlier).toContainEqual(mark("632", at + 1));
  expect(uncaptured(earlier, earlier)).toEqual([]);

  await observe(isolated, "632", 1900, at + 2);
  await success.bind(at + 3, "product:631").run();
  expect(uncaptured(earlier, await marks())).toEqual([mark("631", at + 3)]);
  await observe(isolated, "631", 1800, at + 4);
  expect(uncaptured(earlier, [{ results: await marks() }])).toEqual([mark("631", at + 3)]);
});

it.each([
  ["steam", steamAdapter, 1000],
  ["xbox", xboxAdapter, 600],
] as const)(
  "takes a whole %s capture with parts, a retry and a gap, and refuses one missing a part",
  async (store, adapter, extra) => {
    const { isolated } = lane();
    const at = Date.now() + 1000;
    const id = (index: number) =>
      store === "steam" ? String(7_300_000 + index) : `9NPART${String(index).padStart(6, "0")}`;
    const rawResponses = [{ url: "https://store.example/prices", body: `${store} bulk` }];
    const input = {
      region: "us",
      checkKey: `bulk:${store}`,
      unconfirmedIds: [],
      fetchedAt: at,
      rawResponses,
      bodyHash: await sha256Hex(JSON.stringify(rawResponses)),
      offers: Array.from({ length: extra + 1 }, (_, index) => ({
        productId: id(index),
        status: "priced" as const,
        currency: "USD",
        initialMinor: 2000,
        finalMinor: 1200,
        discountPercent: 40,
      })),
    };
    await applyOffers(isolated, adapter, input);
    await applyOffers(isolated, adapter, input); // a retry of the same reading
    await env.DB.prepare(
      "UPDATE sqlite_sequence SET seq = seq + 5 WHERE name = 'price_input_capture'",
    ).run();
    await observe(isolated, id(99_999), 2000, at + 1, true, adapter);
    // a hold whose starting export held no capture lists every row
    const empty = startOf("");
    await env.DB.prepare(holdStatement("whole capture", empty)).run();
    const listing = (
      await env.DB.prepare(SNAPSHOT_SQL).all<{
        seq: number;
        fetched_at: number;
        part: number;
        reading: string;
      }>()
    ).results;
    expect(
      listing
        .filter((row) => row.fetched_at === at)
        .map((row) => [row.part, JSON.parse(row.reading).parts]),
    ).toEqual(
      store === "steam"
        ? [
            [0, 3],
            [1, undefined],
            [2, undefined],
          ]
        : [
            [0, 2],
            [1, undefined],
          ],
    );
    expect(listing.some((row, index) => index > 0 && row.seq > listing[index - 1].seq + 1)).toBe(
      true,
    );
    expect(mismatched(listing, listing, empty).problems).toEqual([]);
    const tail = listing.find((row) => row.fetched_at === at && row.part === 1);
    const cut = listing.filter((row) => row !== tail);
    expect(mismatched(listing, cut, empty).problems).toEqual([
      `the ending export lacks seq ${tail!.seq}, which the snapshot holds`,
    ]);
    expect(mismatched(cut, cut, empty).problems).toEqual([
      expect.stringMatching(/has parts \[0(,2)?\] of/),
    ]);
    // the tail part's offers changed, same length
    const changed = listing.map((row) =>
      row === tail
        ? { ...row, reading: row.reading.replace('"finalMinor":1200', '"finalMinor":1100') }
        : row,
    );
    expect(changed.find((row) => row.seq === tail!.seq)!.reading).toHaveLength(
      tail!.reading.length,
    );
    expect(mismatched(listing, changed, empty).problems).toEqual([
      `seq ${tail!.seq} differs between the snapshot and the ending export`,
    ]);
    await env.DB.prepare(LIFT_SQL).run();
  },
);

it("refuses a hold at the cap, during a hold, or past production's capture, and replaces a lifted one", async () => {
  const db = env.UNMIGRATED_DB;
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect(RECOVERY_ROWS).toBe(CAPTURE_ROWS);
  const filler =
    db.prepare(`INSERT INTO price_input_capture (seq, store, region, check_key, fetched_at, body_hash, part, reading)
    VALUES (?1, 'steam', 'us', 'cap', ?1, 'cap', 0, '{"private":true}')`);
  await filler.bind(CAPTURE_ROWS - 1).run();
  const start = { sha: "start", after: CAPTURE_ROWS - 1 };
  const reasons = async () =>
    (await db.prepare("SELECT reason, held_after, lifted_through FROM price_alert_hold").all())
      .results;
  await expect(
    db
      .prepare(holdStatement("export past production", { sha: "start", after: CAPTURE_ROWS }))
      .run(),
  ).rejects.toThrow(/CHECK constraint failed/);
  await db.prepare(holdStatement("below the cap", start)).run();
  await expect(db.prepare(holdStatement("during a hold", start)).run()).rejects.toThrow(
    /CHECK constraint failed/,
  );
  await db.prepare(LIFT_SQL).run();
  await db.prepare(holdStatement("after a lift", start)).run();
  expect(await reasons()).toEqual([
    { reason: "after a lift", held_after: CAPTURE_ROWS - 1, lifted_through: null },
  ]);
  await db.prepare(LIFT_SQL).run();
  await filler.bind(CAPTURE_ROWS).run();
  await expect(db.prepare(holdStatement("at the cap", start)).run()).rejects.toThrow(
    /CHECK constraint failed/,
  );
  expect(await reasons()).toEqual([
    { reason: "after a lift", held_after: CAPTURE_ROWS - 1, lifted_through: CAPTURE_ROWS - 1 },
  ]);
});
