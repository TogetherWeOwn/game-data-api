import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { ATTRIBUTION, BOARDS, boardLookupUrl } from "../src/age-ratings/boards";
import { claimRating, ratingTarget, ratingView, requestRatings, saveRating } from "../src/age-ratings/repository";
import { handleIngest, signIngest } from "../src/ingest";
import { call, createAccount, migrate } from "./helpers";

const game = "23456789-1000-4000-8000-000000000001";
const edition = "23456789-1000-4000-8000-000000000002";
const unrequested = "23456789-1000-4000-8000-000000000003";
const title = "Cyberpunk 2077";
const ratingPath = (id: string) => `/v1/games/${id}/age-ratings`;
const day = 86_400_000;
let starter: string;
let free: string;

const esrb = {
  rating: "Mature 17+",
  descriptors: ["Blood and Gore", "Use of Drugs and Alcohol"],
  source_url: "https://www.esrb.org/ratings/36949/cyberpunk-2077/",
};
const pegi = { rating: "PEGI 18", descriptors: ["Violence"], source_url: boardLookupUrl("PEGI", title) };
const usk = { rating: "USK 18", descriptors: [], rating_date: "2020-12-01", source_url: "https://usk.de/usktitle/48018/" };

beforeAll(async () => {
  await migrate();
  starter = (await createAccount({ name: "Rating customer", plan: "starter" })).key;
  free = (await createAccount({ name: "Free customer", plan: "free" })).key;
  await env.DB.batch([
    ...[[game, title], [edition, "Cyberpunk 2077: Ultimate Edition"], [unrequested, "The Witcher 3: Wild Hunt"]]
      .map(([id, name]) => env.DB.prepare(
        "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, ?2, lower(?2), 'steam')",
      ).bind(id, name)),
    env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '1091500', ?), ('steam', '292030', ?)")
      .bind(game, unrequested),
  ]);
});

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM board_rating_jobs").run();
});

it("registers interest only from entitled requests for the exact catalog identity", async () => {
  expect((await call(ratingPath(game), { method: "POST", key: free })).status).toBe(403);
  expect((await call(ratingPath(game))).status).toBe(401);
  expect((await call(ratingPath("bad-id"), { key: starter })).status).toBe(400);
  expect((await call(ratingPath("aaaaaaaa-1000-4000-8000-000000000001"), { key: starter })).status).toBe(404);
  for (const id of [game, edition, unrequested]) {
    const response = await call(ratingPath(id), { key: starter });
    expect(await response.json()).toMatchObject({
      data: { game_id: id, attribution: ATTRIBUTION, coverage: BOARDS.map((board) => ({ board, status: "unknown" })) },
    });
  }
  await call(ratingPath(edition), { method: "POST", key: starter });
  expect(await claimRating(env.DB, "ESRB", Date.now())).toBeNull();
  const pending = await call(ratingPath(game), { method: "POST", key: starter });
  expect(await pending.json()).toMatchObject({ data: { coverage: BOARDS.map((board) => ({ board, status: "pending" })) } });
  expect(await env.DB.prepare("SELECT count(*) AS total FROM board_rating_jobs").first("total")).toBe(3);
});

it("paces a single per-board lease and serves only permitted facts after signed collection", async () => {
  const target = await ratingTarget(env.DB, game);
  if (!target) throw new Error("Missing test target");
  const now = Date.now();
  await requestRatings(env.DB, game, target, now);
  const collector = "fictional-age-rating-collector-key";
  const collectorEnv = {
    ...env,
    INGEST_KEY_AGE_RATINGS: collector,
    STAGING_PRICE_SAMPLE: { everyHours: 12, regions: ["us"], products: {} },
  };
  let timestamp = now;
  async function send(body: unknown, key = collector, active = true, signedAt = ++timestamp) {
    const text = JSON.stringify(body);
    const signature = await signIngest(key, signedAt, "age-ratings", text);
    return handleIngest(new Request("https://game-data-api.test/v1/ingest/age-ratings", {
      method: "POST", body: text,
      headers: { "X-GDA-Timestamp": String(signedAt), "X-GDA-Signature": signature },
    }), active ? collectorEnv : env, "age-ratings", now);
  }
  expect((await send({ type: "due", board: "USK" }, "wrong")).status).toBe(401);
  expect((await send({ type: "due", board: "USK" }, collector, false)).status).toBe(503);
  expect((await send({ type: "due", board: "other" })).status).toBe(400);
  expect((await send({ type: "due", board: "other" }, collector, true, timestamp)).status).toBe(409);
  expect((await send({ type: "due", board: "USK", prose: "x".repeat(3000) })).status).toBe(413);
  for (const [board, facts] of [[BOARDS[0], esrb], [BOARDS[1], pegi], [BOARDS[2], usk]] as const) {
    const response = await send({ type: "due", board });
    const { job } = await response.json<{ job: { lease: string } }>();
    expect(job).toMatchObject({ board, game_id: game, reason: "initial", url: boardLookupUrl(board, title) });
    expect(await (await send({ type: "due", board })).json()).toEqual({ job: null });
    const submit = (result: unknown) => send({ type: "result", lease: job.lease, facts: result });
    expect((await submit({ ...facts, summary: "Synthetic prose, outside the schema" })).status).toBe(400);
    expect((await submit({ ...facts, descriptors: ["Sentence outside official labels"] })).status).toBe(400);
    expect((await submit({ ...facts, source_url: "https://example.com/" })).status).toBe(400);
    expect((await submit(facts)).status).toBe(200);
    expect((await submit(facts)).status).toBe(409);
  }
  const response = await call(ratingPath(game), { key: starter });
  expect(await response.json()).toMatchObject({ data: {
    attribution: ATTRIBUTION,
    platform: "Windows PC",
    coverage: [esrb, pegi, usk].map((facts, i) => ({
      ...facts, board: BOARDS[i], status: "verified", checked_at: new Date(now).toISOString(),
    })),
  } });
  expect(await (await call("/v1/openapi.json")).text()).toContain(ATTRIBUTION);
  expect(await (await call("/docs")).text()).toContain(ATTRIBUTION);
});

it("checks at release, refreshes at 90 days and stops after interest expires", async () => {
  const now = Date.now() + 10 * day;
  const releaseAt = now + 5 * day;
  const target = await ratingTarget(env.DB, unrequested);
  if (!target) throw new Error("Missing test target");
  await requestRatings(env.DB, unrequested, { ...target, releaseAt }, now);
  const first = await claimRating(env.DB, "PEGI", now);
  expect(first).toMatchObject({ game_id: unrequested, reason: "initial" });
  expect(await saveRating(env.DB, first!.lease, null, now)).toBe("saved");
  expect(await claimRating(env.DB, "PEGI", releaseAt - 1)).toBeNull();
  const release = await claimRating(env.DB, "PEGI", releaseAt);
  expect(release).toMatchObject({ game_id: unrequested, reason: "release" });
  expect(await saveRating(env.DB, release!.lease, null, releaseAt)).toBe("saved");
  const refreshAt = releaseAt + 90 * day;
  expect(await claimRating(env.DB, "PEGI", refreshAt - 1)).toBeNull();
  const refresh = await claimRating(env.DB, "PEGI", refreshAt);
  expect(refresh).toMatchObject({ game_id: unrequested, reason: "refresh" });
  expect(await claimRating(env.DB, "PEGI", now + 120 * day)).toBeNull();
  expect(await env.DB.prepare("SELECT count(*) AS total FROM board_rating_jobs").first("total")).toBe(0);
});

it("spaces concurrent claims across different requested games for one board", async () => {
  const first = await ratingTarget(env.DB, game);
  const second = await ratingTarget(env.DB, unrequested);
  if (!first || !second) throw new Error("Missing test targets");
  const now = Date.now();
  await requestRatings(env.DB, game, first, now - 1);
  await requestRatings(env.DB, unrequested, second, now);
  const simultaneous = await Promise.all([claimRating(env.DB, "ESRB", now), claimRating(env.DB, "ESRB", now)]);
  expect(simultaneous.filter(Boolean)).toEqual([expect.objectContaining({ game_id: game })]);
  expect(await claimRating(env.DB, "ESRB", now + 119_999)).toBeNull();
  expect(await claimRating(env.DB, "ESRB", now + 120_000)).toMatchObject({ game_id: unrequested });
  expect(await claimRating(env.DB, "PEGI", now)).toMatchObject({ game_id: game });
});

it("keeps the refresh date when a request renews expired interest", async () => {
  const target = await ratingTarget(env.DB, game);
  if (!target) throw new Error("Missing test target");
  const now = Date.now();
  await requestRatings(env.DB, game, target, now);
  const initial = await claimRating(env.DB, "PEGI", now);
  expect(await saveRating(env.DB, initial!.lease, pegi, now)).toBe("saved");

  const checkedAt = now + 90 * day;
  const refresh = await claimRating(env.DB, "PEGI", checkedAt);
  expect(await saveRating(env.DB, refresh!.lease, pegi, checkedAt)).toBe("saved");
  const renewedAt = now + 121 * day;
  expect(await claimRating(env.DB, "PEGI", renewedAt)).toBeNull();
  await requestRatings(env.DB, game, target, renewedAt);
  expect(await claimRating(env.DB, "PEGI", renewedAt)).toBeNull();
  expect(await claimRating(env.DB, "PEGI", checkedAt + 90 * day)).toMatchObject({ reason: "refresh" });
});

it("preserves verified facts when a refresh fails and retries after a week", async () => {
  const target = await ratingTarget(env.DB, game);
  if (!target) throw new Error("Missing test target");
  const now = Date.now();
  await requestRatings(env.DB, game, target, now);
  const initial = await claimRating(env.DB, "PEGI", now);
  expect(await saveRating(env.DB, initial!.lease, pegi, now)).toBe("saved");

  const refreshAt = now + 90 * day;
  expect(await claimRating(env.DB, "PEGI", refreshAt)).toMatchObject({ reason: "refresh" });
  const retryAt = refreshAt + 7 * day;
  expect(await claimRating(env.DB, "PEGI", retryAt - 1)).toBeNull();
  expect((await ratingView(env.DB, game, target, retryAt)).data.coverage).toContainEqual(
    expect.objectContaining({ ...pegi, status: "verified", checked_at: new Date(now).toISOString() }),
  );
  expect(await claimRating(env.DB, "PEGI", retryAt)).toMatchObject({ reason: "refresh" });
});
