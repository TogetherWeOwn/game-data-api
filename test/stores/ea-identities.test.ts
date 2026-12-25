import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishCatalogLinks } from "../../src/catalog/listing-links";
import { runMapDecisions } from "../../src/catalog/mapdecide";
import { importIgdbGames, resolveExternalGameId } from "../../src/catalog/repository";
import { countD1Usage } from "../../src/d1-usage";
import type { WorkerEnv } from "../../src/env";
import { linkResellerPage } from "../../src/prices/slugs";
import {
  eaAdapter,
  eaDetailRequest,
  eaListingPage,
  parseEaGameDetail,
  parseEaListing,
} from "../../src/stores/ea";
import { ubisoftAdapter } from "../../src/stores/ubisoft";
import { migrate } from "../helpers";

const US = { code: "us", currency: "USD" };
const PRICE = {
  displayTotal: "$19.99",
  displayTotalWithDiscount: "$4.99",
  discountPercentage: 75,
  currency: "USD",
};
const PRODUCT = "nettle/nettle";
const t0 = Date.parse("2026-12-03T12:00:00Z");
const game = async (igdbId: string) => (await resolveExternalGameId(env.DB, "igdb", igdbId))!;

interface Item {
  slug?: string;
  title?: string;
  isFreeToPlay?: boolean;
  price: unknown;
}

/** The offers of one EA listing page with these rows, of one product unless they have a slug. */
function offersOf(...rows: Item[]) {
  const items = rows.map((row) => ({
    slug: "nettle",
    franchiseSlug: row.slug ?? "nettle",
    title: "Nettle",
    isFreeToPlay: false,
    ...row,
  }));
  const page = JSON.stringify({ totalItems: items.length, items });
  const { offers } = parseEaListing(page, US, eaListingPage(US, 0));
  expect(offers).toHaveLength(rows.length);
  return offers;
}

const list = (at: number, ...rows: Item[]) =>
  linkResellerPage(env, eaAdapter, offersOf(...rows), at);

const setLink = (provider: string, productId: string, gameId: string) =>
  env.DB.prepare(
    "INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id) VALUES (?, ?, ?, NULL)",
  )
    .bind(provider, productId, gameId)
    .run();

const linkOf = (provider: string, productId: string) =>
  env.DB.prepare("SELECT game_id FROM game_external_ids WHERE provider = ? AND external_id = ?")
    .bind(provider, productId)
    .first<string>("game_id");

const reviewOf = (productId: string) =>
  env.DB.prepare(
    "SELECT candidates, decision FROM catalog_map_review WHERE provider = 'ea' AND external_id = ?",
  )
    .bind(productId)
    .first<{ candidates: string; decision: string | null }>();

/** Runs the review with a model that is sure of the first game it is shown. */
const decide = (at: number) => {
  const answer = { answers: { game: { choice: "g1", probabilities: { g1: 1 } } } };
  const AI = { run: async () => answer } as unknown as Ai;
  return runMapDecisions({ ...(env as unknown as WorkerEnv), AI }, at);
};

beforeAll(async () => {
  await migrate();
  const row = (external_id: string, name: string, platforms: string[]) => ({
    external_id,
    name,
    metadata: { first_release_date: Date.UTC(2007, 5) / 1000, genres: [], platforms },
    external_ids: [],
  });
  await importIgdbGames(env.DB, [
    row("2027", "Nettle", ["Wii", "PlayStation 2"]),
    row("2028", "Nettle for Wii", ["Wii"]),
    row("1045", "Quarry", ["Nintendo DS"]),
    row("3001", "Thistle", ["PlayStation 3"]),
    row("3002", "Thistle", ["Xbox 360"]),
    row("3003", "Sorrel", ["Xbox 360"]),
    row("3004", "Saffron", ["PC (Microsoft Windows)"]),
  ]);
});

beforeEach(async () => {
  await env.DB.batch(
    [
      "DELETE FROM game_external_ids WHERE provider IN ('ea', 'ubisoft')",
      "DELETE FROM reseller_link_judged",
      "DELETE FROM reseller_link_confirmed",
      "DELETE FROM catalog_map_review",
    ].map((sql) => env.DB.prepare(sql)),
  );
});

describe("console games that EA lists without a price", () => {
  it.each<[string, unknown]>([
    ["Nettle", null],
    ["Nettle", {}],
    ["Nettle™", null],
  ])("keeps the link of %s with price %j through review and later reads", async (title, price) => {
    const nettle = await game("2027");
    await setLink("ea", PRODUCT, nettle);
    await list(t0, { title, price });
    expect(await linkOf("ea", PRODUCT)).toBe(nettle);
    expect(await decide(t0 + 1)).toMatchObject({ decided: 0 });
    await list(t0 + 2, { title, price });
    expect(await linkOf("ea", PRODUCT)).toBe(nettle);
    expect(await reviewOf(PRODUCT)).toBeNull();
  });

  it("does not link a new listing, before or after its review", async () => {
    const nettle = await game("2027");
    await list(t0, { price: null });
    expect(await linkOf("ea", PRODUCT)).toBeNull();
    expect(await decide(t0 + 1)).toMatchObject({ decided: 1, applied: 0 });
    await list(t0 + 2, { price: null });
    expect(await linkOf("ea", PRODUCT)).toBeNull();
    expect(await reviewOf(PRODUCT)).toEqual({
      candidates: JSON.stringify([nettle]),
      decision: "review",
    });
  });

  it("drops the link once EA sells the title for PC, and keeps it off when the price goes away", async () => {
    const nettle = await game("2027");
    await setLink("ea", PRODUCT, nettle);
    await list(t0, { price: null });
    expect(await linkOf("ea", PRODUCT)).toBe(nettle);
    await list(t0 + 2, { price: PRICE });
    expect(await linkOf("ea", PRODUCT)).toBeNull();
    await list(t0 + 1, { price: null });
    expect(await linkOf("ea", PRODUCT)).toBeNull();
    await list(t0 + 3, { price: null });
    expect(await linkOf("ea", PRODUCT)).toBeNull();
    expect(await reviewOf(PRODUCT)).toMatchObject({ candidates: JSON.stringify([nettle]) });
  });

  it("keeps the link when a page with a price comes after a newer page without one", async () => {
    const nettle = await game("2027");
    await setLink("ea", PRODUCT, nettle);
    await list(t0, { price: null });
    await list(t0 + 2, { price: null });
    await list(t0 + 1, { price: PRICE });
    expect(await linkOf("ea", PRODUCT)).toBe(nettle);
    expect(await reviewOf(PRODUCT)).toBeNull();
    await list(t0 + 3, { price: PRICE });
    expect(await linkOf("ea", PRODUCT)).toBeNull();
  });

  it("does not bring back a link that a page with a price removed during matching", async () => {
    await setLink("ea", PRODUCT, await game("2027"));
    const DB = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        await list(t0 + 1, { price: PRICE });
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    await linkResellerPage({ ...env, DB }, eaAdapter, offersOf({ price: null }), t0 + 2);
    expect(await linkOf("ea", PRODUCT)).toBeNull();
  });

  it("moves the link to the game its old game was merged into", async () => {
    const [nettle, merged] = [await game("2027"), await game("2028")];
    await env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?")
      .bind(nettle, merged)
      .run();
    await setLink("ea", PRODUCT, merged);
    await list(t0, { price: null });
    expect(await linkOf("ea", PRODUCT)).toBe(nettle);
  });

  it.each<[string, Item[]]>([
    ["priced", [{ price: PRICE }]],
    ["priced in its first row", [{ price: PRICE }, { price: null }]],
    ["priced in its last row", [{ price: null }, { price: PRICE }]],
    ["free", [{ price: null, isFreeToPlay: true }]],
    ["now an edition", [{ price: null, title: "Nettle Deluxe Edition" }]],
    ["now for PC by its title", [{ price: null, title: "Nettle (PC)" }]],
    ["now a pack", [{ price: null, title: "Nettle + Quarry" }]],
    ["now another game", [{ price: null, title: "Quarry" }]],
  ])("drops the link of a listing that is %s", async (_, rows) => {
    await setLink("ea", PRODUCT, await game("2027"));
    await list(t0, ...rows);
    expect(await linkOf("ea", PRODUCT)).toBeNull();
  });

  it.each(["3001", "3002"])(
    "drops a link to %s, one of two games with the same name",
    async (id) => {
      await setLink("ea", PRODUCT, await game(id));
      await list(t0, { price: null, title: "Thistle" });
      expect(await linkOf("ea", PRODUCT)).toBeNull();
    },
  );

  it("drops a link that a review turned down", async () => {
    const nettle = await game("2027");
    await setLink("ea", PRODUCT, nettle);
    await env.DB.prepare(
      `INSERT INTO catalog_map_review (provider, external_id, title, candidates, observed_at, decision)
       VALUES ('ea', ?, 'Nettle', ?, ?, 'review')`,
    )
      .bind(PRODUCT, JSON.stringify([nettle]), t0)
      .run();
    await list(t0 + 1, { price: null });
    expect(await linkOf("ea", PRODUCT)).toBeNull();
  });

  it("decides each product of a mixed page on its own", async () => {
    const [nettle, quarry, saffron] = [await game("2027"), await game("1045"), await game("3004")];
    await setLink("ea", "nettle/nettle", nettle);
    await setLink("ea", "quarry/quarry", quarry);
    await setLink("ea", "pack/pack", saffron);
    for (const at of [t0, t0 + 2]) {
      await list(
        at,
        { slug: "nettle", title: "Nettle", price: null },
        { slug: "quarry", title: "Quarry", price: PRICE },
        { slug: "pack", title: "Saffron + Nettle", price: null },
        { slug: "sorrel", title: "Sorrel", price: null },
        { slug: "saffron", title: "Saffron", price: PRICE },
      );
      expect({
        nettle: await linkOf("ea", "nettle/nettle"),
        quarry: await linkOf("ea", "quarry/quarry"),
        pack: await linkOf("ea", "pack/pack"),
        sorrel: await linkOf("ea", "sorrel/sorrel"),
        saffron: await linkOf("ea", "saffron/saffron"),
      }).toEqual({ nettle, quarry: null, pack: null, sorrel: null, saffron });
      expect(await decide(at + 1)).toMatchObject({ applied: 0 });
    }
  });

  it("drops the link of an edition in the EA app", async () => {
    const productId = `${PRODUCT}:standard`;
    await setLink("ea", productId, await game("2027"));
    const page = JSON.stringify({
      slug: "nettle",
      name: "Nettle",
      isFreeToPlay: false,
      platformDetails: [{ slug: "EA-APP", editions: [{ slug: "standard", price: null }] }],
    });
    const { offers } = parseEaGameDetail(page, US, eaDetailRequest(PRODUCT, US));
    expect(offers).toMatchObject([{ productId, status: "unavailable", meta: { title: "Nettle" } }]);
    await linkResellerPage(env, eaAdapter, offers, t0);
    expect(await linkOf("ea", productId)).toBeNull();
  });
});

it("reads no more for a page without such a game", async () => {
  const saffron = await game("3004");
  const ids = Array.from({ length: 100 }, (_, n) => `saffron/saffron-${n}`);
  await env.DB.batch(
    ids.map((id) =>
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('ea', ?, ?)",
      ).bind(id, saffron),
    ),
  );
  const mapped = new Map(ids.map((id) => [id, { gameId: saffron, method: "title" as const }]));
  const { db, usage } = countD1Usage(env.DB);
  await publishCatalogLinks(db, "ea", ids, { mapped, ambiguous: new Map() }, () => t0);
  // Twelve rows for each link, and two to confirm it. An insert that also reads its own table copies each row first.
  expect(usage().d1_rows_read).toBeLessThan(14.5 * ids.length);
});

it("drops the link of an unavailable game in a store that only sells for PC", async () => {
  const productId = "0123456789abcdef01234567";
  await setLink("ubisoft", productId, await game("2027"));
  const meta = { kind: "game" as const, title: "Nettle" };
  await linkResellerPage(env, ubisoftAdapter, [{ productId, status: "unavailable", meta }], t0);
  expect(await linkOf("ubisoft", productId)).toBeNull();
});
