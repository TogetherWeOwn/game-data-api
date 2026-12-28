import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { BASE, call, createAccount, migrate } from "./helpers";

const game = "23456789-1000-4000-8000-000000000001";
const path = `/v1/games/${game}/age-ratings`;
const day = 86_400_000;
const start = Date.UTC(2026, 0, 1);
const originalExpiry = start + 120 * day;
let control;
let earlyRenewal;

async function collectAfterRenewal(renewAfter) {
  await env.DB.prepare("DELETE FROM board_rating_jobs").run();
  vi.setSystemTime(start);
  const { key } = await createAccount({ plan: "starter" });
  const collectorKey = crypto.randomUUID();

  async function collect(input) {
    const body = JSON.stringify(input);
    const now = Date.now();
    const signature = await signIngest(collectorKey, now, "age-ratings", body);
    const request = new Request(`${BASE}/v1/ingest/age-ratings`, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "X-GDA-Timestamp": String(now),
        "X-GDA-Signature": signature,
      },
    });
    return worker.fetch(
      request,
      { ...env, INGEST_KEY_AGE_RATINGS: collectorKey },
      createExecutionContext(),
    );
  }

  async function coverage(method) {
    const response = await call(path, { key, method });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    return data.coverage.find(({ board }) => board === "PEGI").status;
  }

  expect(await coverage("POST")).toBe("pending");
  vi.setSystemTime(start + renewAfter);
  expect(await coverage("POST")).toBe("pending");

  vi.setSystemTime(originalExpiry - 60_000);
  const due = await collect({ type: "due", board: "PEGI" });
  expect(due.status).toBe(200);
  const { job } = await due.json();
  expect(job).toMatchObject({ game_id: game, board: "PEGI", lease: expect.any(String) });

  vi.setSystemTime(originalExpiry + 1);
  const result = await collect({
    type: "result",
    lease: job.lease,
    facts: { rating: "PEGI 18", descriptors: ["Violence"], source_url: job.url },
  });
  const body = await result.json();
  if (!result.ok) {
    expect(result.status).toBe(409);
    expect(body.error.code).toBe("bad_ticket");
  }
  return { status: result.status, coverage: await coverage("GET") };
}

beforeAll(async () => {
  await migrate();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES (?, 'rating-fixture', 'Cyberpunk 2077', 'cyberpunk 2077', 'steam')`).bind(game),
    env.DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('steam', '1091500', ?)`).bind(game),
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    control = await collectAfterRenewal(day);
    earlyRenewal = await collectAfterRenewal(day - 1);
  } finally {
    vi.useRealTimers();
  }
});

it("accepts a rating after the original expiry when renewed exactly 24 hours later", () => {
  expect(control).toEqual({ status: 200, coverage: "verified" });
});

it("bug 3d73e356: renewing just under 24 hours later keeps ratings active past the original expiry", () => {
  expect(earlyRenewal).toEqual({ status: 200, coverage: "verified" });
});
