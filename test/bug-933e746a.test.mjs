import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { hourOf, snapshotBlend } from "../src/global/blend";
import { call, createAccount, migrate } from "./helpers";

let entries;

beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "free" });
  const hour = hourOf(Date.now());
  await env.DB.prepare(`
    WITH RECURSIVE apps(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM apps WHERE id < 509)
    INSERT INTO global_app (appid, players, peak_24h, sampled_at)
    SELECT id, 510 - id, 510 - id, ? FROM apps
  `)
    .bind(hour)
    .run();
  await snapshotBlend(env.DB, () => hour, hour, {});

  const response = await call("/v1/charts/global-top?limit=2&offset=507", { key });
  expect(response.status).toBe(200);
  entries = (await response.json()).data.entries;
  expect(entries).toMatchObject([
    { rank: 508, steam_appid: 508, score: expect.any(Number) },
    { rank: 509, steam_appid: 509, score: expect.any(Number) },
  ]);
});

// With only Steam, 55 * (1 - ln(rank) / ln(2001)) gives 9.9193077 and 9.9050786.
it("rounds the Global Top score for Steam rank 508 to 9.92", () => {
  expect(entries[0].score).toBe(9.92);
});

it("bug 933e746a: Global Top rounds the score for Steam rank 509 up to 9.91", () => {
  expect(entries[1].score).toBe(9.91);
});
