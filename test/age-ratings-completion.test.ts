import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { claimRating, saveRating } from "../src/age-ratings/repository";
import { TARGETS } from "../src/age-ratings/targets";
import { call, createAccount, migrate } from "./helpers";

it("reports lookup completion when a pre-release claim finishes after release", async () => {
  await migrate();
  const { key } = await createAccount({ plan: "starter" });
  const game = crypto.randomUUID();
  const path = `/v1/games/${game}/age-ratings`;
  const steamId = "1091500";
  const { title, releaseAt } = TARGETS[steamId];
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
    vi.setSystemTime(releaseAt - 60_000);
    expect((await call(path, { method: "POST", key })).status).toBe(200);
    const job = await claimRating(env.DB, "PEGI", Date.now());
    expect(job).toMatchObject({ reason: "initial" });

    const completedAt = releaseAt + 1;
    vi.setSystemTime(completedAt);
    const facts = { rating: "PEGI 18", descriptors: ["Violence"], source_url: job!.url };
    expect(await saveRating(env.DB, job!.lease, facts, completedAt)).toBe("saved");
    const response = await call(path, { key });
    expect(response.status).toBe(200);
    const { data } = await response.json<{ data: { coverage: { board: string }[] } }>();
    expect(data.coverage.find(({ board }) => board === "PEGI")).toMatchObject({
      status: "verified",
      checked_at: new Date(completedAt).toISOString(),
    });
  } finally {
    vi.useRealTimers();
  }
});
