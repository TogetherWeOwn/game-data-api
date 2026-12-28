import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { scheduleGlobal } from "../src/global/schedule";
import worker from "../src/index";
import { HOUR_MS } from "../src/prices/engine";
import { call, createAccount } from "./helpers";

const scheduled = Date.parse("2026-12-03T10:07:00Z");
const corrected = { id: "101", game_id: "1", viewer_count: 0 };

async function hourlyMessage(at) {
  const sent = [];
  const sendBatch = async (batch) => sent.push(...batch);
  await scheduleGlobal({ REFRESH_QUEUE: { sendBatch } }, at);
  return sent.find(({ body }) => body.kind === "global.hourly").body;
}

async function deliver(body, attempts, gameId, key) {
  const actions = [];
  const message = {
    body,
    attempts,
    ack: () => actions.push("ack"),
    retry: () => actions.push("retry"),
  };
  await worker.queue(
    { queue: "refresh", messages: [message] },
    { ...env, IGDB_CLIENT_ID: "fixture", IGDB_CLIENT_SECRET: "fixture" },
  );
  const response = await call(`/v1/games/${gameId}/rank?view=display`, { key });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  return { actions, twitch: data.display_popularity.twitch };
}

beforeEach(async (context) => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const { key } = await createAccount({ plan: "internal" });
  await importIgdbGames(env.DB, [
    {
      external_id: "77",
      name: "Fixture Game",
      metadata: { first_release_date: null, genres: [], platforms: [] },
      external_ids: [],
    },
  ]);
  const gameId = await resolveExternalGameId(env.DB, "igdb", "77");
  const prior = scheduled - HOUR_MS;
  let now = prior;
  let stream = { ...corrected, viewer_count: 9 };
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input);
    // Simulate enough latency for the client's one-request-per-second pacing.
    if (url.host === "api.igdb.com" || url.host === "api.twitch.tv") now += 2_000;
    if (url.host === "api.steampowered.com") {
      const date = scheduled / 1000;
      return Response.json({
        response: { rollup_date: date, start_date: date, ranks: [{ rank: 1, appid: 42 }] },
      });
    }
    if (url.host === "id.twitch.tv")
      return Response.json({ access_token: "fixture", token_type: "bearer", expires_in: 86400 });
    if (url.host === "api.igdb.com") return Response.json([]);
    if (url.pathname === "/helix/games/top")
      return Response.json({ data: [{ id: "1", igdb_id: "77" }] });
    if (url.pathname === "/helix/streams") return Response.json({ data: [stream] });
    throw new Error(`Unexpected request ${url}`);
  });

  const previous = await deliver(await hourlyMessage(prior), 1, gameId, key);
  expect(previous).toMatchObject({
    actions: ["ack"],
    twitch: { live_viewers: 9, live_channels: 1 },
  });

  now = scheduled;
  stream = { id: "101", viewer_count: 0 };
  const failedMessage = await hourlyMessage(scheduled);
  expect(await deliver(failedMessage, 1, gameId, key)).toEqual({
    actions: ["retry"],
    twitch: previous.twitch,
  });

  context.failedMessage = failedMessage;
  context.recover = (body, at, attempts) => {
    now = at;
    stream = corrected;
    return deliver(body, attempts, gameId, key);
  };
});

afterEach(() => vi.restoreAllMocks());

it("displays zero viewers on one live channel when Twitch recovers the next hour", async ({
  recover,
}) => {
  const next = scheduled + HOUR_MS;
  expect(await recover(await hourlyMessage(next), next, 1)).toMatchObject({
    actions: ["ack"],
    twitch: { live_viewers: 0, live_channels: 1, updated_at: new Date(next).toISOString() },
  });
});

it("bug 85b041c3: a same-hour retry refreshes the displayed viewers after Twitch restores the game ID", async ({
  recover,
  failedMessage,
}) => {
  const retryAt = scheduled + 3 * 60_000;
  expect(await recover(failedMessage, retryAt, 2)).toMatchObject({
    actions: ["ack"],
    twitch: { live_viewers: 0, live_channels: 1, updated_at: new Date(retryAt).toISOString() },
  });
});
