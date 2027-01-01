#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const feature = process.argv[2] ?? "all";
assert.ok(
  ["doctor", "all", "availability", "catalog", "offers", "prices", "ranks"].includes(feature),
  feature,
);
const head = await run("git", ["rev-parse", "HEAD"]);
const changes = await run("git", ["--no-optional-locks", "status", "--porcelain"]);
const commit = head.stdout.trim() + (changes.stdout ? "-dirty" : "");
await mkdir(".logs", { recursive: true });
const dir = await mkdtemp(".logs/verify-game-data-api-");
const proof = `${dir}/requests.jsonl`;
const work = resolve(dir, "work");
console.log(`Proof: ${proof}`);
Object.assign(process.env, {
  HOME: work,
  TMPDIR: work,
  RUNNER_TEMP: work,
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_WRITE_LOGS: "false",
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
});
const { createTestHarness } = await import("wrangler");
const collectorKey = randomUUID();
const server = createTestHarness({
  root: work,
  workers: [
    {
      configPath: "wrangler.jsonc",
      vars: { BUILD_COMMIT: commit },
      secrets: {
        INGEST_TICKET_SECRET: randomUUID(),
        INGEST_KEY_GAMERSGATE: collectorKey,
        INGEST_KEY_ZAPAGAMES: collectorKey,
      },
    },
  ],
});
try {
  await mkdir(work);
  await copyFile("wrangler.jsonc", `${work}/wrangler.jsonc`);
  await symlink(resolve("src"), `${work}/src`);
  await cp("migrations", `${work}/migrations`, { recursive: true });
  await copyFile(
    "test/fixtures/catalog/release-availability.sql",
    `${work}/migrations/9998_availability.sql`,
  );
  const seed = `${work}/migrations/9999_global.sql`;
  await run(process.execPath, [
    ".github/scripts/test-site-global-trends.mjs",
    "seed",
    seed,
    `${work}/keys.json`,
  ]);
  await appendFile(
    seed,
    `
    UPDATE api_keys SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', expires_at);
    INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gamersgate', 0, 0), ('zapagames', 0, 0);
    INSERT INTO price_alerts
      (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, created_at, verified_at)
    SELECT 'offers-fixture', k.id, 'https://alerts.invalid/', '', '', '', 'gamersgate', 'us', 'USD', 1, 0, 0
    FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE a.plan = 'starter';
    `,
  );
  const keys = JSON.parse(await readFile(`${work}/keys.json`, "utf8"));
  const { url } = await server.listen();
  assert.equal(url.hostname, "127.0.0.1");
  await server.getWorker().applyD1Migrations("DB");

  async function send(method, path, { plan, ...init }, expected) {
    const response = await fetch(url.origin + path, {
      method,
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    const { status } = response;
    const requestId = response.headers.get("x-request-id");
    const body = await response.json();
    const row = { plan, method, path, status, requestId, body };
    const redact = (key, value) => (key === "ticket" ? undefined : value);
    await appendFile(proof, JSON.stringify(row, redact) + "\n");
    console.log(`${method} ${path} (${plan ?? "public"}) ${status}`);
    assert.equal(status, expected, path);
    return body;
  }

  function get(path, plan, expected = 200) {
    const headers = plan ? { Authorization: `Bearer ${keys[plan]}` } : {};
    return send("GET", path, { plan, headers }, expected);
  }

  function collect(store, request) {
    const body = JSON.stringify(request);
    const timestamp = Date.now();
    const signature = createHmac("sha256", collectorKey)
      .update(`${timestamp}.${store}.${body}`)
      .digest("hex");
    const headers = { "X-GDA-Timestamp": `${timestamp}`, "X-GDA-Signature": signature };
    return send("POST", `/v1/ingest/${store}`, { headers, body }, 200);
  }

  async function usage(plan) {
    const result = await get("/v1/usage", plan);
    assert.equal(result.plan, plan);
    return result.quota.used + result.quota.reserved;
  }

  const health = await get("/v1/health");
  assert.equal(health.billing.mode, "off");
  const smoke = await run("bash", [".github/scripts/test-site-smoke.sh", url.origin, commit]);
  console.log(smoke.stdout.trim());
  assert.equal(await usage("free"), 0);
  assert.equal(await usage("starter"), 0);
  console.log(`Ready: Game Data API ${health.version} at ${url.origin}`);

  const game = "b8a60000-1000-4000-8000-000000000001";
  if (feature === "all" || feature === "availability") {
    const path = `/v1/games/${game}/availability?store=steam&market=us&platform=windows`;
    assert.equal((await get(path, "free", 403)).error.code, "entitlement_required");
    assert.equal(await usage("free"), 0);
    const { data } = await get(path, "starter");
    assert.equal(data.coverage, "observed");
    assert.deepEqual(
      data.availability.map((row) => [row.product.id, row.status, row.purchase.status]),
      [["409810001", "available", "available"]],
    );
    assert.equal(await usage("starter"), 1);
  }
  if (feature === "all" || feature === "catalog") {
    const { data } = await get("/v1/games/external/steam/409810001", "free");
    assert.equal(data.id, game);
    assert.deepEqual(data.external_ids.steam, ["409810001"]);
    assert.deepEqual(data.external_ids.xbox, ["ABC123456789"]);
    const xbox = await get(`/v1/games/external/xbox/${data.external_ids.xbox[0]}`, "free");
    assert.equal(xbox.data.id, data.id);
    assert.deepEqual((await get(`/v1/games/${data.id}`, "free")).data, data);
  }
  if (feature === "all" || feature === "prices") {
    for (const [region, status, expected] of [
      ["gb", "priced", { currency: "GBP", finalMinor: 500 }],
      ["us", "priced", { currency: "USD", finalMinor: 0 }],
      ["jp", "stale", null],
      ["de", "unavailable", null],
    ]) {
      const { prices } = await get(`/v1/prices/steam/409810001?region=${region}`, "free");
      assert.equal(prices.length, 1);
      assert.partialDeepStrictEqual(prices[0], { region, status, price: expected });
    }
  }
  if (feature === "all" || feature === "ranks") {
    const free = await get("/v1/ranks", "free");
    const starter = await get("/v1/ranks", "starter");
    for (const { data } of [free, starter]) {
      assert.deepEqual(
        data.map((row) => row.steam_appid),
        [900001, 900002],
      );
    }
    assert.ok(free.data.every((row) => !("steam_trend" in row)));
    const [first, second] = starter.data;
    assert.equal(first.steam_trend.direction, "rising");
    assert.equal(second.steam_trend.direction, null);
    const rankedGameId = "12345678-1000-4000-8000-000000000001";
    const { data } = await get(`/v1/games/${rankedGameId}/rank`, "starter");
    assert.equal(first.game_id, rankedGameId);
    assert.equal(data.game_id, rankedGameId);
    assert.deepEqual(data.ranking.steam_trend, first.steam_trend);
    assert.deepEqual(data.global.steam_trend, first.steam_trend);
  }
  if (feature === "all" || feature === "offers") {
    const relay = (store, { ticket }, body) =>
      collect(store, { type: "page", ticket, status: 200, body });
    const finals = async (store) => {
      const { items } = await get(`/v1/prices/${store}?region=us`, "free");
      return Object.fromEntries(items.map((item) => [item.productId, item.price?.finalMinor]));
    };

    const saved = JSON.parse(await readFile("test/fixtures/gamersgate/games_p1.json", "utf8"));
    const regular = Object.fromEntries(
      saved.catalog.map((offer) => [offer.id, Number(offer.raw_price.replace(".", ""))]),
    );
    const edits = {
      24852700: ["0.00", 0],
      17089236: ["0.00", 100],
      23872536: ["0.00", JSON.rawJSON("99.99999999999999999")],
      15188810: ["4.99", 50],
    };
    const edited = saved.catalog.map((offer) => {
      const [price, discount] = edits[offer.id] ?? [offer.raw_price, offer.discount_percent];
      return { ...offer, raw_price: price, price: `$ ${price}`, discount_percent: discount };
    });
    const { pages } = await collect("gamersgate", { type: "due" });
    const page = (sweep) => pages.find(({ entry }) => entry.key === `gamersgate:us:${sweep}:p1`);
    const full = await relay("gamersgate", page("full"), JSON.stringify(saved));
    const hot = await relay(
      "gamersgate",
      page("hot"),
      JSON.stringify({ ...saved, catalog: edited }),
    );
    const counts = ({ result, changes, rejected }) => [result, changes, rejected];
    const replies = { saved: counts(full), edited: counts(hot) };

    const origin = "https://zapagames.com";
    const card = (id) =>
      `<div class="product-thumb"><a onclick="wishlist.add(event,'${id}')"></a>
      <h4><a href="${origin}/fixture-${id}">Fixture ${id}</a></h4><p class="price">$19.99</p></div>`;
    const product = (id, price) =>
      `<html><script type="application/ld+json">{"@type":"Product","name":"Fixture ${id}",
      "url":"${origin}/fixture-${id}","offers":{"priceCurrency":"USD"}}</script>
      <input name="product_id" value="${id}"><div class="product__stock">In Stock</div>
      This version of the product can be activated in <strong>United States</strong>
      <div class="product-price">${price}</div></html>`;
    const [list] = (await collect("zapagames", { type: "due" })).pages;
    const listing = await relay(
      "zapagames",
      list,
      `<html><link rel="canonical" href="${list.entry.url}">"currency":"USD"${card(1)}${card(2)}</html>`,
    );
    replies.list = counts(listing);
    for (const detail of listing.next) {
      const id = detail.entry.key.split(":").at(-1);
      const price = { 1: "$1,234.50", 2: "$1234,567.00" }[id];
      const reply = await relay("zapagames", detail, product(id, price));
      replies[id] = counts(reply);
    }

    const { DB } = await server.getWorker().getEnv();
    const drops = DB.prepare("SELECT COUNT(*) AS waiting FROM price_alert_drops");
    for (let tries = 0; (await drops.first("waiting")) > 0; tries += 1) {
      assert.ok(tries < 60, "Price drops still wait for the alert queue after 30 seconds");
      await sleep(500);
    }
    const { data } = await get("/v1/price-alerts/deliveries", "starter");
    const alerts = data.map(({ event }) => [
      event.productId,
      event.previousMinor,
      event.finalMinor,
    ]);
    assert.deepEqual(
      {
        replies,
        gamersgate: await finals("gamersgate"),
        zapagames: await finals("zapagames"),
        alerts: alerts.sort(),
      },
      {
        replies: {
          saved: ["written", 11, 0],
          edited: ["written", 2, 2],
          list: ["unchanged", 0, 0],
          1: ["written", 1, 0],
          2: ["unchanged", 0, 1],
        },
        gamersgate: { ...regular, 17089236: 0, 15188810: 499 },
        zapagames: { 1: 123450 },
        alerts: [
          ["15188810", 999, 499],
          ["17089236", 4999, 0],
        ],
      },
    );
  }
} finally {
  try {
    await server.close();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
console.log(`Passed: ${feature}`);
