import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { readIgdbGame } from "../src/catalog/igdb";
import { importIgdbGames } from "../src/catalog/repository";
import { call, createAccount, migrate } from "./helpers";

let key;

beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "internal" })).key;
  const storeId = "ABCDEF000001";
  await importIgdbGames(env.DB, [
    {
      ...readIgdbGame({ id: 101, name: "Game Pass fixture" }),
      external_ids: [{ provider: "xbox", external_id: storeId }],
    },
  ]);
  await env.DB.prepare(`
    INSERT INTO subscription_memberships
      (service, region, platform, plan, provider, store_id, source_url, first_seen, last_verified, slot)
    VALUES
      ('game-pass', 'US', 'pc', 'pc', 'xbox', ?1, 'https://example.test/game', 1, 1, 1),
      ('game-pass', 'US', 'xbox-one', 'ultimate', 'xbox', ?1, 'https://example.test/game', 1, 1, 1)
  `)
    .bind(storeId)
    .run();
});

async function listGames(query) {
  const response = await call(`/v1/subscriptions/game-pass/games${query}`, { key });
  const body = await response.json();
  if (body.error) return { status: response.status, code: body.error.code };
  return { status: response.status, platforms: body.data.map((row) => row.platform) };
}

it("lists all Game Pass platforms when the platform filter is omitted", async () => {
  expect(await listGames("")).toEqual({ status: 200, platforms: ["pc", "xbox-one"] });
});

it("bug 58686ab4: rejects a blank Game Pass platform filter with invalid_platform", async () => {
  expect(await listGames("?platform=")).toEqual({ status: 400, code: "invalid_platform" });
});
