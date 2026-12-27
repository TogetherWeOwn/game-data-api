import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { importIgdbGames } from "../src/catalog/repository";
import { call, createAccount, migrate } from "./helpers";

let key;
let ids;

function post(path, body) {
  return call(path, {
    key,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "starter" })).key;

  const counts = [...Array(75).fill(40), 1];
  const games = counts.map((count, i) => ({
    external_id: String(900000 + i),
    name: `Unpriced game ${i}`,
    metadata: { first_release_date: null, genres: [], platforms: [] },
    external_ids: Array.from({ length: count }, (_, j) => ({
      provider: "steam",
      external_id: String(9000000 + i * 40 + j),
    })),
  }));
  await importIgdbGames(env.DB, games);

  const response = await post("/v1/games/mappings", {
    ids: games.map((game) => game.external_ids[0]),
  });
  expect(response.status).toBe(200);
  const { items } = await response.json();
  expect(items.map(({ mapping }) => mapping.external_ids.steam.length)).toEqual(counts);
  ids = items.map(({ mapping }) => mapping.id);
});

async function expectEmptyBatches(requested) {
  const prices = await post("/v1/games/prices", { ids: requested, region: "us" });
  const availability = await post("/v1/games/availability", { ids: requested, market: "us" });
  const priceBody = await prices.json();
  const availabilityBody = await availability.json();

  expect({
    prices: [prices.status, priceBody.error?.code],
    availability: [availability.status, availabilityBody.error?.code],
  }).toEqual({ prices: [200, undefined], availability: [200, undefined] });
  expect(priceBody).toMatchObject({
    region: "us",
    items: requested.map((id) => ({ id, prices: { id, offers: [], summary: [] } })),
  });
  expect(availabilityBody).toMatchObject({
    market: "us",
    items: requested.map((id) => ({ id, game_id: id, availability: [] })),
  });
}

it("returns empty prices and availability for 3,000 unobserved products and the last one separately", async () => {
  await expectEmptyBatches(ids.slice(0, 75));
  await expectEmptyBatches(ids.slice(75));
});

it("bug 9d59e3da: 3,001 unobserved products should return empty prices and availability", async () => {
  await expectEmptyBatches(ids);
});
