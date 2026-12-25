import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { DAY_MS } from "../src/prices/engine";
import { BLOCK_BACKOFF_MS, getStoreHealth } from "../src/prices/health";
import { refreshBucket, type Fetcher } from "../src/prices/refresh";
import { resumeStalledSeed, SEED_STALL_MS, seedSteamTopList } from "../src/prices/seed";
import { steamAdapter } from "../src/prices/steam";
import type { PriceSeedMessage } from "../src/prices/types";
import { xboxAdapter } from "../src/stores/xbox/adapter";
import { seedXboxFromSitemaps } from "../src/stores/xbox/seed";
import { migrate } from "./helpers";

const run = Date.parse("2026-12-09T12:00:00Z");
const outage: Fetcher = async () => new Response("", { status: 503 });

function blockPriceRead(store: "steam" | "xbox", at: number) {
  const steam = store === "steam";
  return refreshBucket(
    env,
    steam ? steamAdapter : xboxAdapter,
    {
      kind: "price.refresh",
      store,
      region: "us",
      bucket: 960,
      productIds: [steam ? "730" : "9NBLGGH4R315"],
      scheduledAt: at,
    },
    outage,
    () => at,
  );
}

beforeAll(migrate);

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM store_health"),
    env.DB.prepare("DELETE FROM seed_state"),
  ]);
});

it("counts an outage a Steam seed shares with a price read once, and a failed resume again", async () => {
  const sent: PriceSeedMessage[] = [];
  const queue = {
    send: async (body: PriceSeedMessage) => void sent.push(body),
  } as unknown as Queue;
  const seedEnv = { ...env, REFRESH_QUEUE: queue };
  const shared = await seedSteamTopList(
    seedEnv,
    { kind: "price.seed", store: "steam", scheduledAt: run },
    async (url) => {
      expect((await blockPriceRead("steam", run)).result).toBe("blocked");
      return outage(url);
    },
    () => run + 1_000,
    0,
  );
  expect(shared).toEqual({ result: "failed", signal: "http_503" });
  expect(await getStoreHealth(env.DB, "steam")).toMatchObject({
    consecutive_blocks: 1,
    blocked_until: run + BLOCK_BACKOFF_MS[0],
    last_signal: "http_503",
  });

  const resumedAt = run + SEED_STALL_MS + 60_000;
  expect(await resumeStalledSeed(seedEnv, resumedAt)).toBe(true);
  expect(await seedSteamTopList(seedEnv, sent[0], outage, () => resumedAt, 0)).toEqual({
    result: "failed",
    signal: "http_503",
  });
  expect(await getStoreHealth(env.DB, "steam")).toMatchObject({
    consecutive_blocks: 2,
    blocked_until: resumedAt + BLOCK_BACKOFF_MS[1],
    last_signal: "seed_http_503",
  });
});

it("counts an outage the Xbox seed shares with a price read once, and a later failure again", async () => {
  const shared = await seedXboxFromSitemaps(
    env,
    async (url) => {
      expect((await blockPriceRead("xbox", run)).result).toBe("blocked");
      return outage(url);
    },
    () => run + 1_000,
  );
  expect(shared).toMatchObject({ result: "failed", signal: "http_503" });
  expect(await getStoreHealth(env.DB, "xbox")).toMatchObject({
    consecutive_blocks: 1,
    blocked_until: run + BLOCK_BACKOFF_MS[0],
    last_signal: "http_503",
  });

  const next = run + DAY_MS;
  await seedXboxFromSitemaps(env, outage, () => next);
  expect(await getStoreHealth(env.DB, "xbox")).toMatchObject({
    consecutive_blocks: 2,
    blocked_until: next + BLOCK_BACKOFF_MS[1],
    last_signal: "seed_http_503",
  });
});
