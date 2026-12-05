import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { bucketOf, DAY_MS, HOUR_MS } from "../src/prices/engine";
import { dueSteamHeatMessages, HOT_PRODUCTS, WATCHED_PER_HOUR } from "../src/prices/heat";
import { applyOffers } from "../src/prices/refresh";
import { dueBucketMessages } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import { createAccount, migrate } from "./helpers";
import { seedWatched } from "./steam-watched";

beforeAll(migrate);

const t0 = Date.parse("2026-12-04T00:07:00Z");
const productIds = Array.from({ length: 12_000 }, (_, index) => String(2_000_000 + index));
const manifest = { store: "steam", generatedAt: t0, firstGeneratedAt: t0, productIds, sources: [] };
const warm = (n: number) => productIds[HOT_PRODUCTS + n];
const hours = (id: string, interval: number) => Array.from({ length: 24 / interval }, (_, i) => bucketOf(id) % interval + i * interval);

/** Hours of the day at which each `region:id` is refreshed, from the daily and the heat planners. */
async function schedule(regions: string[], offset = 0): Promise<Map<string, number[]>> {
  const scheduled = new Map<string, number[]>();
  for (let hour = 0; hour < 24; hour += 1) {
    const now = t0 + offset + hour * HOUR_MS;
    const { messages } = await dueSteamHeatMessages(env.DB, productIds, regions, now);
    const seen = new Set<string>();
    for (const message of [...dueBucketMessages(manifest, regions, now), ...messages]) {
      for (const id of message.productIds) {
        const key = `${message.region}:${id}`;
        if (seen.has(key)) throw new Error(`Duplicate refresh for ${key} at hour ${hour}`);
        seen.add(key);
        scheduled.set(key, [...(scheduled.get(key) ?? []), hour]);
      }
    }
  }
  return scheduled;
}

async function account(plan: string) {
  return createAccount({ plan, name: `Watched ${plan}` });
}

it("checks apps with a current verified rule every four hours in the rule's region only", async () => {
  const { keyId } = await account("pro");
  const [watched, , merged, anyStore, unverified, deleted, epic, wildcard, unmapped, canonical] =
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(warm);
  await seedWatched(keyId, [
    { appId: watched, createdAt: t0 },
    { appId: productIds[3], createdAt: t0 },
    { appId: anyStore, createdAt: t0, store: "" },
    { appId: unverified, createdAt: t0, verified: false },
    { appId: deleted, createdAt: t0 },
    { appId: epic, createdAt: t0, store: "epic" },
  ]);
  // A game merged into another keeps its Steam id; a rule on the canonical game covers it.
  await env.DB.batch([
    env.DB.prepare("INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES ('canon', 'canon', 'Canon', 'canon', 'igdb')"),
    env.DB.prepare("INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into) VALUES ('old', 'old', 'Old', 'old', 'steam', 'canon')"),
    env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?1, 'old')").bind(merged),
    env.DB.prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
        drop_percent, created_at, verified_at) VALUES ('merged-rule', ?1, 'https://example.com/h', 's', 'c', 'canon', 'steam', 'us', 'USD', 30, ?2, ?2)`)
      .bind(keyId, t0),
    // A store-wide Steam rule and a game with no Steam id promote nothing.
    env.DB.prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
        drop_percent, created_at, verified_at) VALUES ('store-wide', ?1, 'https://example.com/h', 's', 'c', '', 'steam', 'us', 'USD', 30, ?2, ?2)`)
      .bind(keyId, t0),
    env.DB.prepare("INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES ('no-steam', 'no-steam', 'N', 'n', 'igdb')"),
    env.DB.prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
        drop_percent, created_at, verified_at) VALUES ('unmapped-rule', ?1, 'https://example.com/h', 's', 'c', 'no-steam', 'steam', 'us', 'USD', 30, ?2, ?2)`)
      .bind(keyId, t0),
    env.DB.prepare("DELETE FROM price_alerts WHERE id LIKE ?1").bind(`alert-${deleted}-%`),
  ]);
  const base = await schedule(["us", "gb"]);
  for (const id of [watched, merged, anyStore]) {
    expect(base.get(`us:${id}`), `us:${id}`).toEqual(hours(id, 4));
    expect(base.get(`gb:${id}`), `gb:${id}`).toEqual(hours(id, 12));
  }
  // A top-500 app is already HOT: no second read, no change.
  expect(base.get(`us:${productIds[3]}`)).toEqual(hours(productIds[3], 4));
  expect(base.get(`gb:${productIds[3]}`)).toEqual(hours(productIds[3], 4));
  for (const id of [unverified, deleted, epic, wildcard, unmapped, canonical]) {
    expect(base.get(`us:${id}`), `us:${id}`).toEqual(hours(id, 12));
  }

  // A key that expired, was revoked, or sits on a free account no longer promotes its apps.
  const lapsed = await account("pro");
  const free = await account("free");
  const revoked = await account("pro");
  const [a, b, c] = [20, 21, 22].map(warm);
  await seedWatched(lapsed.keyId, [{ appId: a, createdAt: t0 }]);
  await seedWatched(free.keyId, [{ appId: b, createdAt: t0 }]);
  await seedWatched(revoked.keyId, [{ appId: c, createdAt: t0 }]);
  await env.DB.batch([
    env.DB.prepare("UPDATE api_keys SET expires_at = '2026-12-01T00:00:00.000Z' WHERE id = ?1").bind(lapsed.keyId),
    env.DB.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?1").bind(revoked.keyId),
  ]);
  const gated = await schedule(["us"]);
  for (const id of [a, b, c]) expect(gated.get(`us:${id}`), id).toEqual(hours(id, 12));

  // The rule is deleted: the app leaves the set.
  await env.DB.prepare("DELETE FROM price_alerts WHERE id LIKE ?1").bind(`alert-${watched}-%`).run();
  expect((await schedule(["us"])).get(`us:${watched}`)).toEqual(hours(watched, 12));
});

it("is the same on a duplicate cron delivery", async () => {
  const hour = t0 + 8 * HOUR_MS;
  const first = await dueSteamHeatMessages(env.DB, productIds, ["us", "gb"], hour);
  const second = await dueSteamHeatMessages(env.DB, productIds, ["us", "gb"], hour);
  expect(second.messages).toEqual(first.messages);
  expect(second).toMatchObject({ hotDue: first.hotDue, watchedDue: first.watchedDue });
});

it("caps watched apps per region and hour and drops the oldest rules first", async () => {
  await env.DB.batch(["price_alerts", "game_external_ids", "games"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  const { keyId } = await account("pro");
  // Apps from one hash class share their due hours, so one hour sees all of them.
  const cohort = productIds.slice(HOT_PRODUCTS).filter((id) => bucketOf(id) % 24 === 0).slice(0, WATCHED_PER_HOUR + 40);
  expect(cohort.length).toBe(WATCHED_PER_HOUR + 40);
  await seedWatched(keyId, cohort.map((appId, index) => ({ appId, createdAt: t0 + index })));
  const hour = t0 + 4 * HOUR_MS - 7 * 60_000;
  const due = await dueSteamHeatMessages(env.DB, productIds, ["us", "gb"], hour);
  const ids = (region: string) => due.messages.filter((m) => m.region === region).flatMap((m) => m.productIds);
  const members = new Set(cohort);
  expect(ids("gb").filter((id) => members.has(id))).toEqual([]);
  expect(due.watchedDue).toBe(WATCHED_PER_HOUR);
  expect(due.watchedSkipped).toBe(40);
  // The newest rules (the last ones created) are kept; the 40 oldest are not.
  expect(new Set(ids("us").filter((id) => members.has(id)))).toEqual(new Set(cohort.slice(40)));
  // Two shard jobs per region and hour, as before: watched apps add calls, never messages.
  expect(due.messages.length).toBeLessThanOrEqual(2 * 2);
});

it("produces one alert outbox row for a seeded drop on a watched app, however often it is read", async () => {
  await env.DB.batch(["price_alerts", "game_external_ids", "games", "price_alert_drops", "price_current"]
    .map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  const { keyId } = await account("pro");
  const app = warm(77);
  await seedWatched(keyId, [{ appId: app, createdAt: t0 - DAY_MS }]);
  const read = (fetchedAt: number, finalMinor: number) => applyOffers(env, steamAdapter, {
    region: "us", checkKey: "fixture", unconfirmedIds: [], fetchedAt, bodyHash: `fixture-${fetchedAt}`, rawResponses: [],
    offers: [{ productId: app, status: "priced", currency: "USD", initialMinor: 2000, finalMinor, discountPercent: finalMinor === 2000 ? 0 : 50 }],
  });
  await read(t0, 2000);
  await read(t0 + 4 * HOUR_MS, 1000);
  await read(t0 + 4 * HOUR_MS + 1, 1000);
  await read(t0 + 8 * HOUR_MS, 1000);
  const drops = await env.DB.prepare("SELECT product_id, game_id, previous_minor, final_minor FROM price_alert_drops").all();
  expect(drops.results).toEqual([{ product_id: app, game_id: `game-${app}`, previous_minor: 2000, final_minor: 1000 }]);
});

it("ignores a rule in another currency than its region's and survives a failed rule read", async () => {
  await env.DB.batch(["price_alerts", "game_external_ids", "games"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  const { keyId } = await account("pro");
  const [mismatch, ok] = [30, 31].map(warm);
  await seedWatched(keyId, [{ appId: mismatch, createdAt: t0 }, { appId: ok, createdAt: t0 }]);
  // The game-only rule was saved as US in euros: Steam US prices are USD, so it can never fire.
  await env.DB.prepare("UPDATE price_alerts SET currency = 'EUR' WHERE game_id = ?1").bind(`game-${mismatch}`).run();
  const planned = await schedule(["us"]);
  expect(planned.get(`us:${ok}`)).toEqual(hours(ok, 4));
  expect(planned.get(`us:${mismatch}`)).toEqual(hours(mismatch, 12));

  // A failing rule read costs only the watched apps; HOT and WARM reads are still planned.
  const failing = new Proxy(env.DB, {
    get: (target, property) => property === "prepare"
      ? (sql: string) => { if (sql.includes("price_alerts")) throw new Error("rule read failed"); return target.prepare(sql); }
      : Reflect.get(target, property).bind(target),
  });
  const hour = t0 + 4 * HOUR_MS - 7 * 60_000;
  const healthy = await dueSteamHeatMessages(env.DB, productIds, ["us"], hour);
  const degraded = await dueSteamHeatMessages(failing, productIds, ["us"], hour);
  expect(degraded.hotDue).toBe(healthy.hotDue);
  expect(degraded.messages.flatMap((m) => m.productIds)).not.toContain(ok);
  expect(degraded.messages.flatMap((m) => m.productIds).length).toBeGreaterThan(100);
});
