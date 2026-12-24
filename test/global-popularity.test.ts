import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { it } from "vitest";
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
