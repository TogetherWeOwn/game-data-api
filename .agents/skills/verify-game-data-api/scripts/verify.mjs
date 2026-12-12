#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const feature = process.argv[2] ?? "all";
assert.ok(
  ["doctor", "all", "availability", "catalog", "prices", "ranks"].includes(feature),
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
const server = createTestHarness({
  root: work,
  workers: [{ configPath: "wrangler.jsonc", vars: { BUILD_COMMIT: commit } }],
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
    "\nUPDATE api_keys SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', expires_at);\n",
  );
  const keys = JSON.parse(await readFile(`${work}/keys.json`, "utf8"));
  const { url } = await server.listen();
  assert.equal(url.hostname, "127.0.0.1");
  await server.getWorker().applyD1Migrations("DB");

  async function get(path, plan, expected = 200) {
    const response = await fetch(url.origin + path, {
      headers: plan ? { Authorization: `Bearer ${keys[plan]}` } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    const { status } = response;
    const requestId = response.headers.get("x-request-id");
    const body = await response.json();
    await appendFile(proof, JSON.stringify({ plan, path, status, requestId, body }) + "\n");
    console.log(`GET ${path} (${plan ?? "public"}) ${status}`);
    assert.equal(status, expected, path);
    return body;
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
} finally {
  try {
    await server.close();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
console.log(`Passed: ${feature}`);
