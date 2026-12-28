import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { TARGETS } from "../src/age-ratings/targets";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { BASE, call, createAccount, migrate } from "./helpers";

const game = "23456789-1000-4000-8000-000000000001";
const steamId = "1091500";
const { title, releaseAt } = TARGETS[steamId];
const due = { type: "due", board: "PEGI" };
const releaseJob = { game_id: game, board: "PEGI", reason: "release" };
let earlyPoll;
let latePoll;

async function nextPoll(key, receivedAt) {
  const collectorKey = crypto.randomUUID();
  async function post(payload, signedAt, arrival = signedAt) {
    const body = JSON.stringify(payload);
    const signature = await signIngest(collectorKey, signedAt, "age-ratings", body);
    vi.setSystemTime(arrival);
    const response = await worker.fetch(
      new Request(BASE + "/v1/ingest/age-ratings", {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          "X-GDA-Timestamp": String(signedAt),
          "X-GDA-Signature": signature,
        },
      }),
      { ...env, INGEST_KEY_AGE_RATINGS: collectorKey },
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  vi.setSystemTime(releaseAt - 120_000);
  const request = await call(`/v1/games/${game}/age-ratings`, { method: "POST", key });
  expect(request.status).toBe(200);
  const claimedAt = releaseAt - 60_000;
  const { job } = await post(due, claimedAt);
  expect(job).toMatchObject({ game_id: game, board: "PEGI", reason: "initial" });
  const facts = { rating: "PEGI 18", descriptors: ["Violence"], source_url: job.url };
  const result = await post(
    { type: "result", lease: job.lease, facts },
    releaseAt - 100,
    receivedAt,
  );
  expect(result).toEqual({ recorded: true });
  return post(due, claimedAt + 15 * 60_000);
}

beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "starter" });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, ?2, lower(?2), 'steam')",
    ).bind(game, title),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(steamId, game),
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    // Keep setup and HTTP checks outside the expected failure.
    earlyPoll = await nextPoll(key, releaseAt - 1);
    await env.DB.prepare("DELETE FROM board_rating_jobs WHERE game_id = ?").bind(game).run();
    latePoll = await nextPoll(key, releaseAt + 1);
  } finally {
    vi.useRealTimers();
  }
});

it("offers the release check when the initial result arrives just before release", () => {
  expect(earlyPoll).toMatchObject({ job: releaseJob });
});

it("bug f80c6d1f: the next poll still offers the release check when a pre-release result arrives just after release", () => {
  expect(latePoll).toMatchObject({ job: releaseJob });
});
