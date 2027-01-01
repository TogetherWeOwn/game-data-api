import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { runMapDecisions, scheduleMapDecisions } from "../src/catalog/mapdecide";
import type { IgdbGame } from "../src/catalog/model";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { linkResellerProducts } from "../src/catalog/resellerlinks";
import { linkStoreProducts } from "../src/catalog/storelinks";
import { countD1Usage } from "../src/d1-usage";
import { resolveCatalogMatches } from "../src/stores/catalog-map";
import { migrate } from "./helpers";

const windows = "PC (Microsoft Windows)";
const game = (external_id: string, name: string, platform = windows): IgdbGame => ({
  external_id,
  name,
  metadata: { first_release_date: null, genres: [], platforms: [platform] },
  external_ids: [],
});
const claim = (row: IgdbGame, external_id: string): IgdbGame => ({
  ...row,
  external_ids: [{ provider: "steam", external_id }],
});
const startBackfill = () => env.DB.prepare("INSERT INTO pc_store_backfill VALUES (0)").run();
const finishBackfill = () => env.DB.prepare("DELETE FROM pc_store_backfill").run();
const review = (id: string) =>
  env.DB.prepare(
    "SELECT decision, decided_by, attempts FROM catalog_map_review WHERE provider='gmg' AND external_id=?",
  )
    .bind(id)
    .first();
const link = (id: string) => resolveExternalGameId(env.DB, "gmg", id);
const accept = () => ({ answers: { game: { choice: "g1", probabilities: { g1: 1 } } } });

beforeEach(async () => {
  await migrate();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM catalog_map_review"),
    env.DB.prepare("DELETE FROM pc_store_backfill"),
  ]);
});

function beforeBatchMatching(sqlFragment: string, change: () => Promise<void>) {
  const { db } = countD1Usage(env.DB);
  const batch = db.batch.bind(db);
  const prepare = db.prepare.bind(db);
  let matches = false;
  const intervened = vi.fn(change);
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    matches ||= sql.includes(sqlFragment);
    return prepare(sql);
  });
  vi.spyOn(db, "batch").mockImplementation(async (statements) => {
    if (matches && intervened.mock.calls.length === 0) await intervened();
    return batch(statements);
  });
  return { db, intervened };
}

it("holds PC namesakes until the full claims backfill is complete", async () => {
  const product = { productId: "amber", title: "Amber River" };
  const exact = { productId: "copper", title: "Copper Vale" };
  await importIgdbGames(env.DB, [
    claim(game("201", product.title, "Dreamcast"), "90201"),
    game("202", product.title, "Nintendo 64"),
    game("203", exact.title),
  ]);

  await startBackfill();
  await linkResellerProducts(env.DB, "gmg", [product, exact], 100);
  expect.soft(await link("amber")).toBeNull();
  expect.soft(await review("amber")).toEqual({ decision: null, decided_by: null, attempts: 0 });
  expect(await link("copper")).toBe(await resolveExternalGameId(env.DB, "igdb", "203"));

  await finishBackfill();
  await linkResellerProducts(env.DB, "gmg", [product, exact], 101);
  expect(await link("amber")).toBe(await resolveExternalGameId(env.DB, "igdb", "201"));
});

it("defers PC decisions while backfilling, including an answer already in flight", async () => {
  const product = { productId: "silver", title: "Silver River Song" };
  await importIgdbGames(env.DB, [
    game("211", "Silver: River Song"),
    game("212", "Silver River: Song"),
  ]);
  await linkResellerProducts(env.DB, "gmg", [product], 100);

  const run = vi.fn(async () => {
    await startBackfill();
    return accept();
  });
  const send = vi.fn();
  const worker = {
    ...env,
    AI: { run } as unknown as Ai,
    REFRESH_QUEUE: { send } as unknown as Queue,
  };
  expect.soft(await runMapDecisions(worker, 101)).toMatchObject({ decided: 0, applied: 0 });
  expect.soft(await link("silver")).toBeNull();
  expect.soft(await review("silver")).toEqual({ decision: null, decided_by: null, attempts: 0 });

  run.mockClear().mockResolvedValue(accept());
  await scheduleMapDecisions(worker);
  expect.soft(send).not.toHaveBeenCalled();
  expect.soft(await runMapDecisions(worker, 102)).toMatchObject({ decided: 0, applied: 0 });
  expect.soft(run).not.toHaveBeenCalled();

  await finishBackfill();
  await scheduleMapDecisions(worker);
  expect(send).toHaveBeenCalledWith({ kind: "catalog.map_decide" }, { contentType: "json" });
  expect.soft(await runMapDecisions(worker, 103)).toMatchObject({ decided: 1, applied: 1 });
  expect(await link("silver")).toBeTruthy();
});

it("processes a Mac review while Windows reviews are deferred", async () => {
  await importIgdbGames(env.DB, [
    game("214", "Indigo: River Song"),
    game("215", "Indigo River: Song"),
    game("216", "Briar Oak", "Mac"),
    game("217", "Briar Oak", "Mac"),
  ]);
  await linkResellerProducts(
    env.DB,
    "gmg",
    [{ productId: "indigo", title: "Indigo River Song" }],
    100,
  );
  await linkStoreProducts(
    env.DB,
    "macgamestore",
    [{ productId: "briar", title: "Briar Oak" }],
    101,
  );
  await startBackfill();

  const run = vi.fn(async () => accept());
  const result = await runMapDecisions({ ...env, AI: { run } as unknown as Ai }, 102);
  await finishBackfill();
  expect(result).toMatchObject({
    decided: 1,
    applied: 1,
  });
  expect(run).toHaveBeenCalledOnce();
  expect(await link("indigo")).toBeNull();
  expect(await resolveExternalGameId(env.DB, "macgamestore", "briar")).toBeTruthy();
});

it("skips model calls for PC reviews with a dispute already in D1", async () => {
  const product = { productId: "blue", title: "Blue River Song" };
  const candidate = claim(game("221", "Blue: River Song"), "90221");
  await importIgdbGames(env.DB, [candidate, game("222", "Blue River: Song")]);
  await linkResellerProducts(env.DB, "gmg", [product], 100);
  await importIgdbGames(env.DB, [claim(game("223", "Blue Lake"), "90221")]);

  const run = vi.fn(async () => accept());
  const worker = { ...env, AI: { run } as unknown as Ai };
  expect(await runMapDecisions(worker, 101)).toMatchObject({ applied: 0 });
  console.log("known-dispute model calls", run.mock.calls.length);
  expect(run).not.toHaveBeenCalled();
  expect(await link("blue")).toBeNull();
  expect(await review("blue")).toEqual({
    decision: "review",
    decided_by: "disputed_pc_id",
    attempts: 0,
  });
});

it("rechecks a subtitle when a competing PC claim arrives before the listing writes", async () => {
  const product = { productId: "green", title: "Green River Song" };
  await importIgdbGames(env.DB, [claim(game("231", "Green: River Song", "Dreamcast"), "90231")]);
  const { db, intervened } = beforeBatchMatching("INSERT INTO reseller_link_judged", async () => {
    await importIgdbGames(env.DB, [claim(game("232", "Green Lake"), "90231")]);
  });

  await linkResellerProducts(db, "gmg", [product], 100);
  expect(intervened).toHaveBeenCalledOnce();
  expect.soft(await link("green")).toBeNull();
  expect.soft(await review("green")).toEqual({
    decision: "review",
    decided_by: "disputed_pc_id",
    attempts: 0,
  });
  expect(await resolveExternalGameId(env.DB, "steam", "90231")).toBe(
    await resolveExternalGameId(env.DB, "igdb", "231"),
  );
});

it("skips PC store evidence for an over-limit subtitle with no edition base", async () => {
  await importIgdbGames(
    env.DB,
    Array.from({ length: 60 }, (_, i) =>
      claim(game(String(300 + i), "Copper: River Song"), String(90300 + i)),
    ),
  );
  const { db, usage } = countD1Usage(env.DB);
  const sql = vi.spyOn(db, "prepare");
  const matches = await resolveCatalogMatches(db, [
    { productId: "copper", title: "Copper River Song", exactTitle: true },
  ]);
  expect(matches.mapped.size + matches.ambiguous.size).toBe(0);
  const checks = sql.mock.calls.filter(([statement]) => statement.includes("pc_store_conflicts"));
  console.log("over-limit subtitle", {
    statements: sql.mock.calls.length,
    storeChecks: checks.length,
    ...usage(),
  });
  expect(checks).toHaveLength(0);
  expect(usage().d1_rows_read).toBeLessThan(3 * 60);
});

it("restarts a subtitle lookup when the last backfill page introduces a namesake", async () => {
  const product = { productId: "white", title: "White River Song" };
  await importIgdbGames(env.DB, [game("241", "White: River Song")]);
  await startBackfill();
  const { db, intervened } = beforeBatchMatching("pc_store_conflicts", async () => {
    await importIgdbGames(env.DB, [game("242", "White River: Song")], {
      progress: [env.DB.prepare("DELETE FROM pc_store_backfill")],
    });
  });

  await linkResellerProducts(db, "gmg", [product], 100);
  expect(intervened).toHaveBeenCalledOnce();
  expect.soft(await link("white")).toBeNull();
  const candidates = await env.DB.prepare(
    "SELECT candidates FROM catalog_map_review WHERE provider='gmg' AND external_id='white'",
  ).first<string>("candidates");
  expect(candidates === null ? null : JSON.parse(candidates)).toEqual(
    (
      await Promise.all(["241", "242"].map((id) => resolveExternalGameId(env.DB, "igdb", id)))
    ).sort(),
  );
});
