import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { importIgdbGames, resolveExternalGameId } from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { migrate } from "../helpers";
import { onWrites } from "./write-batches";

const game = (external_id: string, name: string) => ({
  external_id,
  name,
  metadata: { first_release_date: null, genres: [], platforms: ["PC (Microsoft Windows)"] },
  external_ids: [],
});

it.each([
  ["tagged", "516", "517", "Flint: Heath", "Flint Heath", "Flint Heath (PC)"],
  [
    "tagged-edition",
    "518",
    "519",
    "Quartz: Heath Gold Edition",
    "Quartz Heath Gold Edition",
    "Quartz Heath Gold Edition (Steam)",
  ],
  [
    "tagged-base",
    "520",
    "521",
    "Marble Heath",
    "Marble Heath Gold Edition",
    "Marble Heath Gold Edition (Steam)",
  ],
])(
  "retries %s when a higher priority title arrives",
  async (scenario, initialId, arrivingId, initial, arriving, title) => {
    await migrate();
    const { DB: db } = env;
    await importIgdbGames(db, [game(initialId, initial)]);
    const listing = { productId: scenario, title };
    let attempts = 0;
    const racing = onWrites(async (batch) => {
      if (++attempts === 1) await importIgdbGames(db, [game(arrivingId, arriving)]);
      return db.batch(batch);
    });
    const result = await linkResellerProducts(racing, "gmg", [listing], 1);
    expect(attempts).toBe(2);
    expect(result.written).toBe(1);
    const winner = await resolveExternalGameId(db, "igdb", arrivingId);
    expect(winner).toBeTruthy();
    expect(await resolveExternalGameId(db, "gmg", scenario)).toBe(winner);
  },
);
