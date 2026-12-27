import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { importStoreGames } from "../src/catalog/repository";
import worker from "../src/index";
import { adapterFor } from "../src/prices/engine";
import { dueListingMessages } from "../src/prices/listing";
import { call, createAccount, migrate } from "./helpers";

const planetPlay = adapterFor("planetplay");
const blankId = "a".repeat(24);
const suffixId = "b".repeat(24);
let key;
let blankListing;
let suffixListing;

async function sweep(at, blankTitle, suffixTitle, discountedPrice) {
  const { messages } = await dueListingMessages(env, planetPlay, at);
  const body = messages.find((job) => job.kind === "price.listing" && job.region === "us");
  const batch = createMessageBatch("refresh", [
    { id: String(at), timestamp: at, attempts: 1, body },
  ]);
  const asset = (id, title) => ({
    id,
    title,
    assetType: "game",
    currency: "USD",
    price: 10,
    discountedPrice,
  });
  // Eight valid neighbors keep the page at the 80% threshold even with both rows rejected.
  const assets = [
    asset(blankId, blankTitle),
    asset(suffixId, suffixTitle),
    ...Array.from({ length: 8 }, (_, i) => asset(String(i).repeat(24), `Orbit ${i}`)),
  ];
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  const store = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ assets }));
  try {
    await worker.queue(batch, { ...env, REFRESH_QUEUE: { sendBatch: async () => {} } });
  } finally {
    store.mockRestore();
    clock.mockRestore();
  }
  const result = await getQueueResult(batch, createExecutionContext());
  expect(result.explicitAcks).toEqual([String(at)]);
}

async function read(path) {
  // Use a fresh origin so the read cache cannot replay the first sweep.
  const response = await call(path, { key, origin: `https://${crypto.randomUUID()}.test` });
  expect(response.status).toBe(200);
  return response.json();
}

async function price(id) {
  const { prices } = await read(`/v1/prices/planetplay/${id}?region=us`);
  return prices[0].price.finalMinor;
}

async function listing(steamId, id) {
  const { data } = await read(`/v1/games/external/steam/${steamId}`);
  return { planetplay: data.external_ids.planetplay ?? [], finalMinor: await price(id) };
}

beforeAll(async () => {
  await migrate();
  ({ key } = await createAccount({ plan: "starter" }));
  await importStoreGames(env.DB, "steam", [
    { external_id: "101", name: "Aurora" },
    { external_id: "102", name: "Nova" },
  ]);
  const now = Date.now();
  const first = now - planetPlay.sweepEveryMs;
  await env.DB.prepare(
    `INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
     VALUES ('planetplay', ?1, ?1, 6, 6, ?1)`,
  )
    .bind(first)
    .run();

  await sweep(first, "Aurora (Steam)", "Nova (Steam)", 10);
  expect(await listing("101", blankId)).toEqual({ planetplay: [blankId], finalMinor: 1000 });
  expect(await listing("102", suffixId)).toEqual({ planetplay: [suffixId], finalMinor: 1000 });

  await sweep(now, "   ", " (Steam) ", 9);
  expect(await price("0".repeat(24))).toBe(900);
  blankListing = await listing("101", blankId);
  suffixListing = await listing("102", suffixId);
});

it("keeps the catalog link and last price when a PlanetPlay title is blank", () => {
  expect(blankListing).toEqual({ planetplay: [blankId], finalMinor: 1000 });
});

it("bug 6458076b: a PlanetPlay title with only a platform tag keeps the catalog link and last price", () => {
  expect(suffixListing).toEqual({ planetplay: [suffixId], finalMinor: 1000 });
});
