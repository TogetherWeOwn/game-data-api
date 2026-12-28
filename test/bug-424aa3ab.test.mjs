import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, call, createAccount, migrate } from "./helpers";

vi.mock("../scripts/public-host.mjs", () => ({ hostProblem: async () => null }));

const game = "23456789-1000-4000-8000-000000000001";
const path = `/v1/games/${game}/age-ratings`;
const title = "Cyberpunk 2077";
const pcWithoutTitle = {
  link: "https://usk.de/usktitle/48018/",
  platform: [673],
  rating: [735],
  descriptor: [],
  _embedded: {
    "wp:term": [
      [{ id: 673, slug: "pc", taxonomy: "platform" }],
      [{ id: 735, name: "ab 6 Jahren", taxonomy: "rating" }],
    ],
  },
};
const match = { ...pcWithoutTitle, title: { rendered: title } };
const verified = { status: "verified", rating: "USK 6", checked_at: "2026-01-01T00:00:00.000Z" };
let key;
let collectorKey;
let run = 0;

beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "starter" })).key;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, ?2, lower(?2), 'steam')",
    ).bind(game, title),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '1091500', ?)",
    ).bind(game),
  ]);
});

async function coverage() {
  const response = await call(path, { key });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  return data.coverage.find((entry) => entry.board === "USK");
}

async function collect(row) {
  let reads = 0;
  vi.stubGlobal("fetch", async (url, init) => {
    if (new URL(url).hostname === "usk.de") {
      reads++;
      return Response.json([row], { headers: { "X-WP-Total": "1" } });
    }
    const body = JSON.parse(init.body);
    if (body.type === "due" && body.board !== "USK") return Response.json({ job: null });
    const { method, headers, body: text } = init;
    return worker.fetch(
      new Request(url, { method, headers, body: text }),
      { ...env, INGEST_KEY_AGE_RATINGS: collectorKey },
      createExecutionContext(),
    );
  });
  // The collector runs once at module load, like a fresh scheduled invocation.
  await import(/* @vite-ignore */ `../scripts/collect-board-ratings.mjs?run=${++run}`);
  return reads;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-01-01");
  // With the same clock, reusing a key would replay the first test's signed requests.
  collectorKey = crypto.randomUUID();
  vi.stubEnv("GDA_INGEST_URL", BASE);
  vi.stubEnv("GDA_INGEST_KEY_AGE_RATINGS", collectorKey);
  await env.DB.prepare("DELETE FROM board_rating_jobs").run();
  expect((await call(path, { method: "POST", key })).status).toBe(200);
  expect(await collect(match)).toBe(1);
  expect(await coverage()).toMatchObject(verified);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function refresh(row) {
  vi.setSystemTime("2026-04-01");
  expect(await collect(row)).toBe(1);
  const afterRefresh = await coverage();
  vi.setSystemTime("2026-04-08");
  return { afterRefresh, retryReads: await collect(match) };
}

it("reports unknown and skips the weekly retry when USK lists only a different edition", async () => {
  const edition = { ...pcWithoutTitle, title: { rendered: `${title}: Ultimate Edition` } };
  expect(await refresh(edition)).toMatchObject({
    afterRefresh: { status: "unknown", checked_at: "2026-04-01T00:00:00.000Z" },
    retryReads: 0,
  });
});

it("bug 424aa3ab: keeps the verified rating and retries in seven days when a USK row lacks a title", async () => {
  expect(await refresh(pcWithoutTitle)).toMatchObject({ afterRefresh: verified, retryReads: 1 });
});
