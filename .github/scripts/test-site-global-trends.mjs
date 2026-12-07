import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { issueKey, newAccountId } from "../../src/keys.ts";

const game = "12345678-1000-4000-8000-000000000001";
const firstApp = 900001;
const secondApp = 900002;
const latest = "unixepoch() * 1000";
const hour = "(unixepoch() / 3600) * 3600000";
const day = 86_400_000;

async function seed(sqlPath, keysPath) {
  const keys = {};
  const accounts = [];
  for (const plan of ["free", "starter"]) {
    const key = await issueKey("test");
    const account = newAccountId();
    keys[plan] = key.plaintext;
    accounts.push(`
      INSERT INTO accounts (id, name, plan, created_at, updated_at)
      VALUES ('${account}', 'Global fixture', '${plan}', datetime('now'), datetime('now'));
      INSERT INTO api_keys (id, account_id, key_hash, last4, status, created_at, expires_at)
      VALUES ('${key.id}', '${account}', '${key.hash}', '${key.last4}', 'active', datetime('now'), datetime('now', '+2 hours'));
    `);
  }
  // This SQL is added only to the disposable test-site bundle.
  await writeFile(
    sqlPath,
    `
    ${accounts.join("\n")}
    INSERT INTO games (id, slug, display_name, search_name, display_source)
    VALUES ('${game}', 'global-fixture', 'Global fixture', 'global fixture', 'steam');
    INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '${firstApp}', '${game}');
    INSERT INTO global_app (appid, players, sampled_at, recent, peak_24h, day, day_peak)
    VALUES
      (${firstApp}, 80, ${latest}, json_array(json_array(unixepoch() / 60 - 90, 100),
        json_array(unixepoch() / 60, 80)), 100, date('now'), 100),
      (${secondApp}, 100, ${latest}, json_array(json_array(unixepoch() / 60, 100)), 100, date('now'), 100);
    INSERT INTO global_app_day (appid, day, peak) VALUES
      (${firstApp}, date('now', '-1 day'), 40), (${firstApp}, date('now', '-3 day'), 50),
      (${firstApp}, date('now', '-6 day'), 60), (${secondApp}, date('now', '-1 day'), 125);
    INSERT INTO global_rank_day (appid, day, rank) VALUES
      (${firstApp}, date('now', '-1 day'), 2), (${firstApp}, date('now', '-7 day'), 1);
    INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score, rank_24h, score_24h, rank_7d, score_7d)
    VALUES
      (${hour}, 1, 'game:${game}', '${game}', ${firstApp}, 55, 2, 45, 1, 50),
      (${hour}, 2, 'steam:${secondApp}', NULL, ${secondApp}, 55, 1, 45, NULL, 50),
      (${hour}, 3, 'game:igdb-only-fixture', NULL, NULL, 25, NULL, NULL, NULL, NULL);
    INSERT INTO global_blend_meta (at, at_24h, at_7d)
    VALUES (${hour}, ${hour} - ${day}, ${hour} - ${7 * day});
  `,
    { flag: "wx" },
  );
  await writeFile(keysPath, JSON.stringify(keys), { flag: "wx", mode: 0o600 });
}

async function verify(origin, sha, keysPath) {
  assert.match(origin, /^https:\/\/ts-game-data-api-[a-z0-9]+-api\.[a-z0-9-]+\.workers\.dev$/);
  const keys = JSON.parse(await readFile(keysPath, "utf8"));
  async function get(path, key, status = 200) {
    const response = await fetch(origin + path, {
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        "User-Agent": "game-data-api-test-site-smoke/1.0",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, status, path);
    return response.json();
  }
  function derivedOnly(data) {
    assert.doesNotMatch(JSON.stringify(data), /"(?:display|players|peak_24h|day_peak|recent)"/);
  }
  const health = await get("/v1/health");
  assert.equal(health.commit, sha);
  assert.equal(health.d1Reachable, true);
  await get("/v1/ranks", null, 401);
  await get("/v1/ranks?view=display", keys.starter, 403);
  const free = await get("/v1/ranks", keys.free);
  const paid = await get("/v1/ranks", keys.starter);
  assert.deepEqual(
    paid.data.map(({ rank, steam_appid }) => [rank, steam_appid]),
    [
      [1, firstApp],
      [2, secondApp],
    ],
  );
  const [first, second] = paid.data;
  assert.deepEqual([first.rank_change_1d, first.rank_change_7d], [1, 0]);
  assert.deepEqual(
    [second.rank_change_1d, second.rank_change_7d, second.trend],
    [null, null, null],
  );
  const { sampled_at } = first.steam_trend;
  assert.ok(Math.abs(Date.now() - Date.parse(sampled_at)) < day);
  assert.deepEqual(first.steam_trend, {
    sampled_at,
    direction: "rising",
    sample_count_24h: 2,
    observed_days_7d: 3,
  });
  assert.deepEqual(second.steam_trend, {
    sampled_at,
    direction: null,
    sample_count_24h: 1,
    observed_days_7d: 1,
  });
  assert.deepEqual(
    free.data,
    paid.data.map(({ steam_trend, ...rank }) => {
      assert.ok(steam_trend);
      return rank;
    }),
  );
  const gameRank = await get(`/v1/games/${game}/rank`, keys.starter);
  assert.deepEqual(gameRank.data.ranking.steam_trend, first.steam_trend);
  assert.deepEqual(gameRank.data.global.steam_trend, first.steam_trend);
  const top = await get("/v1/charts/global-top", keys.starter);
  assert.deepEqual(
    top.data.entries.map((entry) => entry.steam_trend),
    [first.steam_trend, second.steam_trend, null],
  );
  for (const window of ["24h", "7d"]) {
    const trend = await get(`/v1/charts/global-trending?window=${window}`, keys.starter);
    assert.deepEqual(
      trend.data.entries.map((entry) => entry.steam_trend),
      [first.steam_trend, second.steam_trend],
    );
    assert.deepEqual(
      trend.data.entries.map((entry) => entry[`rank_change_${window}`]),
      window === "24h" ? [1, -1] : [0, null],
    );
    derivedOnly(trend.data);
  }
  for (const response of [free, paid, gameRank, top]) derivedOnly(response.data);
  const spec = await get("/v1/openapi.json");
  assert.match(JSON.stringify(spec.paths["/v1/ranks"]), /sample_count_24h/);
  console.log(
    `Global trends passed on ${origin} at ${sha}: ties, gaps, both movement windows, coverage, freshness and plan gates.`,
  );
}

const [action, ...args] = process.argv.slice(2);
if (action === "seed") await seed(...args);
else if (action === "verify") await verify(...args);
else throw new Error("Expected seed or verify");
