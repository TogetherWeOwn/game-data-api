import worker from "./index.js";

export * from "./index.js";

function allowed(queue, body, env) {
  if (queue.endsWith("-refresh")) {
    return (
      body?.kind === "bulk.export" ||
      (env.TEST_SITE_PRICE_ALERT_PROOF === "on" &&
        body?.kind === "price.refresh" &&
        body.store === "steam" &&
        body.region === "us" &&
        body.bucket === 0 &&
        Array.isArray(body.productIds) &&
        body.productIds.length === 1 &&
        typeof body.productIds[0] === "string" &&
        /^[1-9][0-9]{0,9}$/.test(body.productIds[0]))
    );
  }
  if (!queue.endsWith("-alerts") && !queue.endsWith("-altdlq")) return false;
  return (
    (env.TEST_SITE_PRICE_ALERT_PROOF === "on" &&
      (body?.kind === "price.alert.drain" || body?.kind === "price.alert.deliver")) ||
    (env.NEWS_WEBHOOKS === "on" &&
      (body?.kind === "news.webhook.drain" || body?.kind === "news.webhook.deliver"))
  );
}

// The price-alert shadow proof (TEST_SITE_ALERT_SHADOW=on, only with the price-alert proof switch) runs on synthetic
// data. Steam's appdetails, DNS over HTTPS and the customer's receiver are fakes kept in two site tables; every other
// outbound request fails. The proof drives the fakes, its own SQL and refresh messages through /__shadow/, which only
// answers the site's admin token.
const shadowOn = (env) =>
  env.TEST_SITE_PRICE_ALERT_PROOF === "on" && env.TEST_SITE_ALERT_SHADOW === "on";
const SHADOW_TABLES = [
  "CREATE TABLE IF NOT EXISTS test_site_shadow_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS test_site_shadow_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)",
];

async function state(env) {
  const { results } = await env.DB.prepare("SELECT k, v FROM test_site_shadow_state").all();
  return Object.fromEntries(results.map((r) => [r.k, r.v]));
}
const setState = (env, k, v) =>
  env.DB.prepare(
    "INSERT INTO test_site_shadow_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE v IS NOT excluded.v",
  )
    .bind(k, v)
    .run();
const log = (env, kind, data) =>
  env.DB.prepare("INSERT INTO test_site_shadow_log (at, kind, data) VALUES (?, ?, ?)")
    .bind(Date.now(), kind, JSON.stringify(data))
    .run();

function shadowFetch(env) {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.host === "cloudflare-dns.com" && url.pathname === "/dns-query") {
      const answer =
        url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.215.14" }] : [];
      return Response.json({ Status: 0, Answer: answer });
    }
    const fake = await state(env);
    if (url.host === "store.steampowered.com" && url.pathname === "/api/appdetails") {
      const price = Number(fake.price ?? 2000);
      const usd = (minor) => `$${(minor / 100).toFixed(2)}`;
      const overview = {
        currency: "USD",
        initial: 2000,
        final: price,
        discount_percent: Math.round((1 - price / 2000) * 100),
        initial_formatted: price === 2000 ? "" : usd(2000),
        final_formatted: usd(price),
      };
      const ids = (url.searchParams.get("appids") ?? "").split(",");
      return Response.json(
        Object.fromEntries(
          ids.map((id) => [id, { success: true, data: { price_overview: overview } }]),
        ),
      );
    }
    if (
      url.host === fake.hook &&
      request.method === "GET" &&
      url.pathname.startsWith("/.well-known/gda-price-alerts/")
    ) {
      const wrong = fake.wrongChallengeOnce === "1";
      if (wrong) await setState(env, "wrongChallengeOnce", "0");
      return new Response(null, {
        headers: { "X-GDA-Webhook-Challenge": wrong ? "wrong" : (fake.challenge ?? "") },
      });
    }
    if (url.host === fake.hook && request.method === "POST" && url.pathname === "/price-drop") {
      const fail = fake.failNextPost === "1";
      if (fail) await setState(env, "failNextPost", "0");
      const status = fail ? 503 : 204;
      await log(env, "post", {
        status,
        body: await request.text(),
        headers: Object.fromEntries(request.headers),
      });
      return new Response(null, { status });
    }
    await log(env, "refused", { method: request.method, host: url.host, path: url.pathname });
    return new Response("shadow proof: no such service", { status: 599 });
  };
}

async function isAdmin(request, env) {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token || !env.ADMIN_TOKEN_SHA256) return false;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
  return (
    [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") === env.ADMIN_TOKEN_SHA256
  );
}

async function shadowApi(request, env, path) {
  if (!(await isAdmin(request, env))) return new Response(null, { status: 404 });
  const body = request.method === "POST" ? await request.json() : null;
  if (path === "setup") {
    const results = await env.DB.batch(SHADOW_TABLES.map((sql) => env.DB.prepare(sql)));
    return Response.json({ rowsWritten: results.reduce((n, r) => n + r.meta.rows_written, 0) });
  }
  if (path === "state") {
    for (const [k, v] of Object.entries(body)) await setState(env, k, String(v));
    return Response.json(await state(env));
  }
  if (path === "log") {
    const { results } = await env.DB.prepare(
      "SELECT seq, at, kind, data FROM test_site_shadow_log ORDER BY seq",
    ).all();
    return Response.json(results.map((r) => ({ ...r, data: JSON.parse(r.data) })));
  }
  if (path === "sql") {
    const results = await env.DB.batch(
      body.statements.map(([sql, ...params]) => env.DB.prepare(sql).bind(...params)),
    );
    return Response.json(
      results.map((r) => ({ results: r.results, rowsWritten: r.meta.rows_written })),
    );
  }
  if (path === "drain") {
    // the alert drain's own wake, as a reading's drop or the cron sends it (test sites run no cron); the queue logs
    // "drained" with its proof once the alert consumer has run and acknowledged it
    const proof = crypto.randomUUID();
    await (env.PRICE_ALERT_QUEUE ?? env.REFRESH_QUEUE).send({ kind: "price.alert.drain", proof });
    return Response.json({ sent: Date.now(), proof });
  }
  if (path === "refresh") {
    if (typeof body.productId !== "string" || !/^[1-9][0-9]{0,9}$/.test(body.productId))
      return new Response(null, { status: 400 });
    const message = {
      kind: "price.refresh",
      store: "steam",
      region: "us",
      bucket: 0,
      productIds: [body.productId],
      scheduledAt: Date.now(),
    };
    await env.REFRESH_QUEUE.send(message);
    return Response.json({ sent: message.scheduledAt });
  }
  return new Response(null, { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    if (!shadowOn(env)) return worker.fetch(request, env, ctx);
    globalThis.fetch = shadowFetch(env);
    const path = /^\/__shadow\/([a-z]+)$/.exec(new URL(request.url).pathname)?.[1];
    return path ? shadowApi(request, env, path) : worker.fetch(request, env, ctx);
  },
  async queue(batch, env, ctx) {
    if (shadowOn(env)) globalThis.fetch = shadowFetch(env);
    const drained = [];
    const messages = batch.messages
      .filter((message) => {
        if (allowed(batch.queue, message.body, env)) return true;
        message.ack();
        return false;
      })
      .map((message) =>
        shadowOn(env) && batch.queue.endsWith("-alerts") && typeof message.body?.proof === "string"
          ? {
              id: message.id,
              timestamp: message.timestamp,
              body: message.body,
              attempts: message.attempts,
              ack: () => {
                drained.push(message.body.proof);
                message.ack();
              },
              retry: (options) => message.retry(options),
            }
          : message,
      );
    if (messages.length) await worker.queue({ queue: batch.queue, messages }, env, ctx);
    for (const proof of drained) await log(env, "drained", { proof });
  },
};
