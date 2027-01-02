import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { IgdbGame } from "../src/catalog/model";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { linkResellerProducts } from "../src/catalog/resellerlinks";
import { migrate } from "./helpers";
import { onWrites } from "./stores/write-batches";

it("retries a Steam tie-break when an exact namesake gains Windows support", async () => {
  await migrate();
  const { DB: db } = env;
  const listing = { productId: "flint", title: "Flint Heath" };
  const other: IgdbGame = {
    external_id: "517",
    name: listing.title,
    metadata: { first_release_date: null, genres: [], platforms: ["Dreamcast"] },
    external_ids: [],
  };
  const windows = {
    ...other,
    metadata: { ...other.metadata, platforms: ["Dreamcast", "PC (Microsoft Windows)"] },
  };
  const owner = {
    ...other,
    external_id: "516",
    external_ids: [{ provider: "steam" as const, external_id: "901516" }],
  };
  await importIgdbGames(db, [owner, other]);
  const winner = await resolveExternalGameId(db, "steam", "901516");
  expect(winner).toBeTruthy();
  const stored = () => resolveExternalGameId(db, "gmg", listing.productId);
  let attempts = 0;
  const racing = onWrites(async (batch) => {
    if (++attempts === 1) {
      await importIgdbGames(db, [windows], {}, { metadataOnly: true });
    }
    return db.batch(batch);
  });
  const result = await linkResellerProducts(racing, "gmg", [listing], 1);
  expect
    .soft({ attempts, ...result })
    .toMatchObject({ attempts: 2, written: 0, linked: 0, unmatched: 1 });
  expect.soft(await stored()).toBeNull();
  await linkResellerProducts(db, "gmg", [listing], 2);
  expect(await stored()).toBeNull();

  await importIgdbGames(db, [other], {}, { metadataOnly: true });
  await linkResellerProducts(db, "gmg", [listing], 3);
  expect(await stored()).toBe(winner);
});
