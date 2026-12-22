import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { importIgdbGames, importStoreGames } from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { linkStoreProducts } from "../../src/catalog/storelinks";
import identities from "../fixtures/catalog/identities.jsonl?raw";
import { migrate } from "../helpers";

interface Game {
  id: string;
  name: string;
  released: number | null;
  platforms: string[];
  steam?: string;
}

interface Listing {
  kind: string;
  title?: string;
  edition?: string;
  slug?: string;
  parentSlug?: string;
  steamAppId?: string;
  igdbId?: string;
  exactTitle?: boolean;
}

interface Case {
  id: string;
  store: string;
  listing: Listing[];
  /** The release on sale. Empty when the catalog lacks it. */
  means: string[];
  /** Whether the listing says enough to find it. */
  known: boolean;
}

const rows = identities
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const games: Game[] = rows.filter((row) => row.set === "game");
/** Steam apps, with the name Steam has for them. */
const stores: { id: string; name: string }[] = rows.filter((row) => row.set === "store");
/** From the #387 report. */
const cases: Case[] = rows.filter((row) => row.set === "case");
const controls: Case[] = rows.filter((row) => row.set === "control");

const products = (wanted: string) =>
  [...cases, ...controls]
    .filter((one) => one.store === wanted)
    .flatMap((one) =>
      one.listing.map(({ kind, ...listing }) =>
        kind === "game" || kind === "edition"
          ? { productId: one.id, ...listing }
          : { productId: one.id },
      ),
    );

const linked = new Map<string, string[]>();

beforeAll(async () => {
  await migrate();
  const storeName = new Map(stores.map((row) => [row.id, row.name]));
  const own = games.flatMap((game) =>
    game.steam ? [{ external_id: game.steam, name: storeName.get(game.steam) ?? game.name }] : [],
  );
  const known = new Set(own.map((row) => row.external_id));
  await importStoreGames(env.DB, "steam", [
    ...own,
    ...stores.flatMap((row) =>
      known.has(row.id) ? [] : [{ external_id: row.id, name: row.name }],
    ),
  ]);
  await importIgdbGames(
    env.DB,
    games.map((game) => ({
      external_id: game.id,
      name: game.name,
      metadata: {
        first_release_date: game.released === null ? null : Date.UTC(game.released, 5) / 1000,
        genres: [],
        platforms: game.platforms,
      },
      external_ids: game.steam ? [{ provider: "steam" as const, external_id: game.steam }] : [],
    })),
  );
  await linkResellerProducts(env.DB, "gmg", products("pc"), 1);
  await linkStoreProducts(env.DB, "macgamestore", products("mac"), 1);
  await linkStoreProducts(env.DB, "fanatical", products("fanatical"), 1);
  const { results } = await env.DB.prepare(
    `SELECT link.external_id AS id, ref.provider || ':' || ref.external_id AS ref
     FROM game_external_ids AS link
     JOIN games ON games.id = link.game_id
     JOIN game_external_ids AS ref ON ref.game_id = coalesce(games.merged_into, games.id)
     WHERE link.provider IN ('gmg', 'macgamestore', 'fanatical') AND ref.provider IN ('igdb', 'steam')`,
  ).all<{ id: string; ref: string }>();
  for (const { id, ref } of results) linked.set(id, [...(linked.get(id) ?? []), ref]);
});

/** Cases with the wrong game, or with none although the listing says enough. */
const wrong = (group: Case[]) =>
  Object.fromEntries(
    group.flatMap(({ id, means, known }) => {
      const game = linked.get(id);
      if (game === undefined) return means.length > 0 && known ? [[id, "missed"]] : [];
      return means.some((ref) => game.includes(ref)) ? [] : [[id, game.join(" ")]];
    }),
  );

it("links a listing to the release it sells, or to nothing when it does not say which", () => {
  // The title of this new game is all a store gives, and it is also the title of a 1994 PC game.
  expect(wrong(cases)).toEqual({ "lantern-keep-new": "igdb:1007" });
});

it("keeps close names apart", () => {
  // The catalog writes "Dust: Origins", and any word could be the end of a series name.
  expect(wrong(controls)).toEqual({ "dust-origins-plain": "missed" });
});

it("leaves a listing open for review when several games fit, or only one on retired consoles", async () => {
  const { results } = await env.DB.prepare(
    "SELECT external_id AS id, json_array_length(candidates) AS games FROM catalog_map_review",
  ).all<{ id: string; games: number }>();
  expect(Object.fromEntries(results.map((row) => [row.id, row.games]))).toEqual({
    "ashfall-2016": 1,
    "harbor-deluxe": 2,
    "harbor-eu": 2,
    "harbor-new": 2,
    "marrow-undated": 2,
    "mirefall-remake": 2,
    nettle: 1,
    nightrail: 2,
    "quarry-deluxe": 1,
    "quarry-mac": 1,
    "quarry-new": 1,
    "quarry-store": 1,
  });
});
