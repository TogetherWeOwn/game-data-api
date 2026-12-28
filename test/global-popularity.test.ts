import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { rankRows } from "../src/exports/data";
import { blendOfGame, snapshotBlend, snapshots } from "../src/global/blend";
import { globalStatus } from "../src/global/read";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { replayPopularity } from "./fixtures/popularity-replay";

it("preserves internal projections and derived ranks while refreshing a full type in one D1 write", async () => {
  const migration = "0031_global_popularity_freshness.sql";
  // Both sides write their snapshots with today's code, which needs the later column.
  const legacy = env.TEST_MIGRATIONS.filter(
    ({ name }) => name < migration || name === "0058_global_blend_ranks.sql",
  );
  await Promise.all([
    applyD1Migrations(env.DB, legacy),
    applyD1Migrations(env.UNMIGRATED_DB, legacy),
  ]);
  const metrics = await replayPopularity(env.DB, env.UNMIGRATED_DB, () =>
    applyD1Migrations(
      env.UNMIGRATED_DB,
      env.TEST_MIGRATIONS.filter(({ name }) => name === migration),
    ),
  );
  console.log("Popularity replay D1 row counts", JSON.stringify(metrics));
});

it("uses completed empty hours for current rankings and historical comparisons", async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const writeEmpty = (at: number) => snapshotBlend(env.DB, () => at, at, {});
  expect(await rankRows(env.DB, 0)).toBeNull();
  await writeEmpty(0);
  expect(await rankRows(env.DB, 0)).toEqual({ asOf: 0, rows: [] });

  await env.DB.prepare(
    "INSERT INTO global_blend (at, rank, subject, game_id, score) VALUES (?, 1, 'game:one', 'one', 50)",
  )
    .bind(HOUR_MS)
    .run();
  expect(await blendOfGame(env.DB, HOUR_MS, "one")).toMatchObject({ rank: 1 });

  const at = 2 * HOUR_MS;
  await writeEmpty(at);
  expect(await rankRows(env.DB, at)).toEqual({ asOf: at, rows: [] });
  expect(await blendOfGame(env.DB, at, "one")).toBeNull();
  expect((await globalStatus(env.DB)).blend).toEqual({ at, entries: 0 });
  expect(await snapshots(env.DB, at + 3 * HOUR_MS + 1)).toBeNull();

  await writeEmpty(at + DAY_MS);
  expect(await snapshots(env.DB, at + DAY_MS)).toMatchObject({ at_24h: at });
  await writeEmpty(at + 7 * DAY_MS);
  expect(await snapshots(env.DB, at + 7 * DAY_MS)).toMatchObject({ at_7d: at });
});
