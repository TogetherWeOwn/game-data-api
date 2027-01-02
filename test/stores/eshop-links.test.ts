import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pairs from "../../docs/nintendo-update-evidence/products.tsv?raw";
import { ALERT_DRAIN } from "../../src/alerts/outbox";
import { handleAlertMessage } from "../../src/alerts/queue";
import { linkEshopProducts, prepareEshopLinkStatements } from "../../src/catalog/eshoplinks";
import { IgdbClient, readIgdbGame } from "../../src/catalog/igdb";
import { runMapDecisions } from "../../src/catalog/mapdecide";
import type { IgdbGame } from "../../src/catalog/model";
import { runCatalogRefresh } from "../../src/catalog/refresh";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../../src/catalog/repository";
import { countD1Usage } from "../../src/d1-usage";
import { planUsEshopConfirmations } from "../../src/prices/eshop-confirmations";
import { priceHandlers } from "../../src/prices/read";
import { handleQueue } from "../../src/queue";
import { applyOffers } from "../../src/prices/refresh";
import { refreshListingEntry } from "../../src/prices/listing";
import type { Offer, OfferMeta, PriceListingMessage } from "../../src/prices/types";
import { eshopAdapter } from "../../src/stores/eshop/adapter";
import {
  algoliaRequests,
  ESHOP_REGIONS,
  sliceFilters,
  type Slice,
} from "../../src/stores/eshop/plan";
import { call, createAccount, migrate } from "../helpers";

const SWITCH = "Nintendo Switch";
const SWITCH2 = "Nintendo Switch 2";
const PC = "PC (Microsoft Windows)";
const HOUR = 3_600_000;
let t0 = Date.parse("2026-06-01T12:00:00Z");

/** A base game has an NSUID that starts with 7001. */
const nsuid = (n: number) => `7001990000${String(n).padStart(4, "0")}`;
const offer = (productId: string, title: string, kind: OfferMeta["kind"] = "game"): Offer => ({
  productId,
  status: "no_price",
  meta: { title, kind },
});
const igdb = (
  external_id: string,
  name: string,
  platforms: string[],
  eshop: string[] = [],
  genres: string[] = [],
): IgdbGame => ({
  external_id,
  name,
  external_ids: eshop.map((id) => ({ provider: "eshop" as const, external_id: id })),
  metadata: { first_release_date: null, genres, platforms },
});
const game = async (id: string) => (await resolveExternalGameId(env.DB, "igdb", id))!;
const eshopLinks = async () => {
  const { results } = await env.DB.prepare(
    `SELECT link.external_id AS id, igdb.external_id AS game FROM game_external_ids AS link
     LEFT JOIN game_external_ids AS igdb ON igdb.provider = 'igdb' AND igdb.game_id = link.game_id
     WHERE link.provider = 'eshop' ORDER BY link.external_id`,
  ).all<{ id: string; game: string | null }>();
  return Object.fromEntries(results.map((row) => [row.id, row.game]));
};
/** What a sweep changed in the tables that keep eShop links. */
const stored = async () => {
  const read = (sql: string) => env.DB.prepare(sql).all();
  const tables = await Promise.all([
    read("SELECT * FROM game_external_ids WHERE provider = 'eshop' ORDER BY external_id"),
    read("SELECT * FROM reseller_link_judged WHERE provider = 'eshop' ORDER BY external_id"),
    read("SELECT * FROM catalog_map_review WHERE provider = 'eshop' ORDER BY external_id"),
  ]);
  return tables.map(({ results }) => results);
};

beforeAll(migrate);
beforeEach(async () => {
  // A test starts later than every read of the one before it.
  t0 += 48 * HOUR;
  await env.DB.batch(
    [
      "DELETE FROM game_external_ids",
      "DELETE FROM game_slugs",
      "DELETE FROM reseller_link_judged",
      "DELETE FROM reseller_link_confirmed",
      "DELETE FROM catalog_map_review",
      "DELETE FROM catalog_page_hashes",
      "DELETE FROM price_current",
      "DELETE FROM price_check",
      "UPDATE games SET merged_into = NULL",
      "DELETE FROM games",
    ].map((sql) => env.DB.prepare(sql)),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("which game an eShop title means", () => {
  const link = async (offers: Offer[]) => {
    await linkEshopProducts(env.DB, offers, t0);
    return eshopLinks();
  };

  it("links the one game of that name on a Switch, whatever marks and punctuation the store adds", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Inkfall 3", [SWITCH]),
      igdb("2", "Lantern House: Three Keys", [SWITCH]),
      igdb("3", "Marrow's Crafted Island", [SWITCH, SWITCH2]),
      igdb("4", "Marrow's Crafted Island", ["Wii U"]),
      igdb("5", "Quillon Deluxe", [SWITCH]),
      igdb("6", "Quillon", [SWITCH]),
      igdb("7", "Quillon GP 2", [SWITCH]),
    ]);
    // Only Steam's entry has the title as the store writes it, and it became part of game 7.
    await importStoreGames(env.DB, "steam", [{ external_id: "900", name: "Quillon GP™2" }]);
    await env.DB.prepare("UPDATE games SET merged_into = ? WHERE display_source = 'steam'")
      .bind(await game("7"))
      .run();
    expect(
      await link([
        offer(nsuid(1), "Inkfall™ 3"),
        offer(nsuid(2), "LANTERN HOUSE - Three Keys"),
        offer(nsuid(3), "Marrow’s Crafted Island™"),
        offer(nsuid(5), "Quillon® Deluxe"),
        offer(nsuid(7), "Quillon GP™2"),
      ]),
    ).toEqual({
      [nsuid(1)]: "1",
      [nsuid(2)]: "2",
      [nsuid(3)]: "3",
      [nsuid(5)]: "5",
      [nsuid(7)]: "7",
    });
  });

  it("links each of the recorded Nintendo products to its recorded game", async () => {
    const recorded = pairs
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.split("\t"));
    expect(recorded).toHaveLength(12);
    await importIgdbGames(
      env.DB,
      recorded.flatMap(([, name, id, , platform]) => [
        igdb(id, name, [platform]),
        igdb(`9${id}`, name, ["Wii U"]),
        igdb(`8${id}`, `${name} Deluxe Edition`, [platform]),
      ]),
    );
    expect(
      await link(recorded.map(([, name, id]) => offer(id, name.replace(/(?= \d|$)/, "™")))),
    ).toEqual(Object.fromEntries(recorded.map(([, , id]) => [id, id])));
  });

  it("links nothing that could be another game, an edition, an add-on or a bundle", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Fern Hollow", [PC]),
      igdb("2", "Pine Moss", []),
      igdb("3", "Tide", [SWITCH]),
      igdb("4", "Tide", [SWITCH2]),
      igdb("5", "Ember Vale", [SWITCH]),
      igdb("6", "Ember Vale", []),
      igdb("7", "Moss", [SWITCH]),
      igdb("8", "Star Cove", [SWITCH]),
      igdb("9", "Star Cove", [SWITCH2]),
    ]);
    // Steam writes the name with a mark, and only one of the two IGDB games has that entry.
    await importStoreGames(env.DB, "steam", [{ external_id: "900", name: "Star Cove™" }]);
    await env.DB.prepare("UPDATE games SET merged_into = ? WHERE display_source = 'steam'")
      .bind(await game("9"))
      .run();
    expect(
      await link([
        offer(nsuid(1), "Fern Hollow"),
        offer(nsuid(2), "Pine Moss"),
        offer(nsuid(3), "Tide"),
        offer(nsuid(5), "Ember Vale"),
        offer(nsuid(7), "Moss+"),
        offer(nsuid(8), "Moss Deluxe Edition"),
        offer(nsuid(9), "Moss – Nintendo Switch 2 Edition"),
        offer(nsuid(10), "Moss Demo"),
        offer(nsuid(11), "Moss", "dlc"),
        offer(nsuid(12), "Moss", "bundle"),
        offer("70050000000001", "Moss"),
        offer("70070000000001", "Moss"),
        offer(nsuid(13), "Star Cove™"),
        offer(nsuid(14), "Unknown Game"),
        { productId: nsuid(15), status: "no_price" },
      ]),
    ).toEqual({});
    expect(await stored()).toEqual([[], [], []]);
  });

  it("does not follow a former name to a game that has another name now", async () => {
    await importIgdbGames(env.DB, [igdb("1", "Card Table", [SWITCH])]);
    await importStoreGames(env.DB, "steam", [{ external_id: "900", name: "Card Table 2" }]);
    await env.DB.prepare("UPDATE games SET merged_into = ? WHERE display_source = 'steam'")
      .bind(await game("1"))
      .run();
    expect(await link([offer(nsuid(1), "Card Table 2")])).toEqual({});
  });
});

describe("more products of one name than consoles", () => {
  beforeEach(() =>
    importIgdbGames(env.DB, [
      igdb("1", "Minefield", [SWITCH, PC]),
      igdb("2", "Gecko Garden", [SWITCH, SWITCH2]),
    ]),
  );
  const [one, two, three] = [nsuid(1), nsuid(2), nsuid(3)];
  const pair = [offer(one, "Minefield"), offer(two, "Minefield")];
  const refused = async () => (await stored())[2].map((row) => row.external_id);

  it("refuses both products when two pages arrive concurrently", async () => {
    await Promise.all(pair.map((product, i) => linkEshopProducts(env.DB, [product], t0 + i)));
    expect(await eshopLinks()).toEqual({});
    expect(await refused()).toEqual([one, two]);
  });

  it("refuses the newer product too when the earlier page finishes last", async () => {
    await linkEshopProducts(env.DB, [pair[1]], t0 + 1);
    await linkEshopProducts(env.DB, [pair[0]], t0);
    expect(await eshopLinks()).toEqual({});
    expect(await refused()).toEqual([one, two]);
  });

  it("keeps both refusals through missing platform data and a delisting", async () => {
    await linkEshopProducts(env.DB, pair, t0);
    await importIgdbGames(env.DB, [igdb("1", "Minefield", [])]);
    await linkEshopProducts(env.DB, pair, t0 + 1);
    expect(await refused()).toEqual([one, two]);
    await importIgdbGames(env.DB, [igdb("1", "Minefield", [SWITCH])]);
    await linkEshopProducts(env.DB, [pair[0]], t0 + 2);
    expect(await eshopLinks()).toEqual({});
  });

  it("keeps a twin refused after IGDB claims and withdraws the delisted product", async () => {
    await linkEshopProducts(env.DB, pair, t0);
    await importIgdbGames(env.DB, [igdb("1", "Minefield", [SWITCH], [two])]);
    expect(await eshopLinks()).toEqual({ [two]: "1" });
    await importIgdbGames(env.DB, [igdb("1", "Minefield", [SWITCH])]);
    await linkEshopProducts(env.DB, [pair[0]], t0 + 1);
    expect(await eshopLinks()).toEqual({});
    expect(await refused()).toEqual([one, two]);
  });

  it("links a renamed product and its replacement on the same page", async () => {
    await linkEshopProducts(env.DB, [pair[0]], t0);
    await linkEshopProducts(env.DB, [offer(one, "Gecko Garden"), pair[1]], t0 + 1);
    expect(await eshopLinks()).toEqual({ [one]: "2", [two]: "1" });
    expect(await refused()).toEqual([]);
  });

  it("links one product per console, and none when there are more", async () => {
    await linkEshopProducts(
      env.DB,
      [
        offer(one, "Minefield"),
        offer(two, "MINEFIELD"),
        offer(nsuid(4), "Gecko Garden"),
        offer(nsuid(5), "Gecko Garden"),
      ],
      t0,
    );
    expect(await eshopLinks()).toEqual({ [nsuid(4)]: "2", [nsuid(5)]: "2" });
  });

  it.each([
    [one, two],
    [two, one],
  ])("finds them on different pages in any order, and stays there", async (first, second) => {
    await linkEshopProducts(env.DB, [offer(first, "Minefield")], t0);
    expect(await eshopLinks()).toEqual({ [first]: "1" });
    await linkEshopProducts(env.DB, [offer(second, "MINEFIELD")], t0 + 1);
    expect(await eshopLinks()).toEqual({});

    const settled = await stored();
    expect(settled[2]).toHaveLength(2);
    await linkEshopProducts(env.DB, [offer(first, "Minefield")], t0 + HOUR);
    await linkEshopProducts(env.DB, [offer(second, "MINEFIELD")], t0 + HOUR + 1);
    expect(await stored()).toEqual(settled);
  });

  it("links both when IGDB adds the second console, and the rest when one gets another name", async () => {
    await linkEshopProducts(env.DB, pair, t0);
    expect(await eshopLinks()).toEqual({});
    await linkEshopProducts(env.DB, [offer(two, "Minefield Origins")], t0 + 1);
    await linkEshopProducts(env.DB, [offer(one, "Minefield")], t0 + 2);
    expect(await eshopLinks()).toEqual({ [one]: "1" });

    await linkEshopProducts(env.DB, pair, t0 + 3);
    expect(await eshopLinks()).toEqual({});
    await importIgdbGames(env.DB, [igdb("1", "Minefield", [SWITCH, SWITCH2, PC])]);
    await linkEshopProducts(env.DB, pair, t0 + 4);
    expect(await eshopLinks()).toEqual({ [one]: "1", [two]: "1" });
    expect((await stored())[2]).toEqual([]);
  });

  it("keeps the product that IGDB names and leaves out the other", async () => {
    await importIgdbGames(env.DB, [igdb("1", "Minefield", [SWITCH, PC], [three])]);
    await linkEshopProducts(env.DB, [offer(one, "Minefield"), offer(three, "Minefield")], t0);
    expect(await eshopLinks()).toEqual({ [three]: "1" });
  });

  it("does not count an IGDB link from another region against a US product", async () => {
    const gb = "70010000033557";
    const us = "70010000033556";
    const imported = readIgdbGame({
      id: 770001,
      name: "Harbor Glass",
      platforms: [{ name: SWITCH }],
      websites: [{ url: `https://ec.nintendo.com/GB/en/titles/${gb}` }],
    });
    expect(imported.external_ids).toEqual([{ provider: "eshop", external_id: gb }]);
    await importIgdbGames(env.DB, [imported]);
    await env.DB.prepare(
      `INSERT INTO price_current (
        store, product_id, region, status, currency, initial_minor, final_minor,
        discount_percent, state_key, changed_at, source_route, fetch_step,
        api_sellable, source_ref, first_seen_at
      ) VALUES ('eshop', ?, 'gb', 'priced', 'GBP', 999, 999, 0, 'gb', ?, 'store_api', 'direct', 1, 'r2://gb', ?)`,
    )
      .bind(gb, t0, t0)
      .run();

    await linkEshopProducts(env.DB, [offer(us, "Harbor Glass")], t0);
    expect(await eshopLinks()).toEqual({ [gb]: "770001", [us]: "770001" });
    expect(await refused()).toEqual([]);

    // Re-importing the GB link after the US link exists still keeps the US link on the next sweep.
    await importIgdbGames(env.DB, [imported]);
    await linkEshopProducts(env.DB, [offer(us, "Harbor Glass")], t0 + HOUR);
    expect(await eshopLinks()).toEqual({ [gb]: "770001", [us]: "770001" });
    expect(await refused()).toEqual([]);
  });

  it("counts an IGDB link from the US listing against a second US product on another page", async () => {
    await importIgdbGames(env.DB, [igdb("1", "Minefield", [SWITCH, PC], [three])]);
    await env.DB.prepare(
      `INSERT INTO price_current (
        store, product_id, region, status, currency, initial_minor, final_minor,
        discount_percent, state_key, changed_at, source_route, fetch_step,
        api_sellable, source_ref, first_seen_at
      ) VALUES ('eshop', ?, 'us', 'priced', 'USD', 999, 999, 0, 'us', ?, 'store_api', 'direct', 1, 'r2://us', ?)`,
    )
      .bind(three, t0, t0)
      .run();

    await linkEshopProducts(env.DB, [offer(one, "Minefield")], t0 + 1);
    expect(await eshopLinks()).toEqual({ [three]: "1" });
    expect(await refused()).toEqual([one]);
  });

  it("keeps a confirmed link against a delayed older read, yet refuses it when an older read reveals a twin", async () => {
    await linkEshopProducts(env.DB, [pair[0]], t0);
    expect(await eshopLinks()).toEqual({ [one]: "1" });
    // An unchanged later sweep confirms the link in reseller_link_confirmed.
    await linkEshopProducts(env.DB, [pair[0]], t0 + 6 * HOUR);
    // A delayed read without a checkKey cannot unlink the confirmed product.
    await linkEshopProducts(env.DB, [offer(one, "Another Name")], t0 + HOUR);
    expect(await eshopLinks()).toEqual({ [one]: "1" });
    // An earlier-timestamp page revealing a second product of the same name still refuses both.
    await linkEshopProducts(env.DB, [pair[1]], t0 + HOUR);
    expect(await eshopLinks()).toEqual({});
    expect(await refused()).toEqual([one, two]);
  });

  it("keeps existing links and refusals when an offer has no usable title", async () => {
    await importIgdbGames(env.DB, [igdb("3", "Lantern Keep", [SWITCH])]);
    await linkEshopProducts(env.DB, [offer(three, "Lantern Keep"), ...pair], t0);
    expect(await eshopLinks()).toEqual({ [three]: "3" });
    expect(await refused()).toEqual([one, two]);

    await linkEshopProducts(
      env.DB,
      [
        offer(three, ""),
        { productId: one, status: "no_price", meta: { kind: "game" } },
        offer(two, "Minefield"),
      ],
      t0 + HOUR,
    );
    expect(await eshopLinks()).toEqual({ [three]: "3" });
    expect(await refused()).toEqual([one, two]);

    await linkEshopProducts(env.DB, [offer(three, "   ")], t0 + 2 * HOUR);
    await linkEshopProducts(env.DB, [offer(three, "™")], t0 + 2 * HOUR + 1);
    expect(await eshopLinks()).toEqual({ [three]: "3" });

    // Reclassifying a product as a non-game still unlinks it.
    await linkEshopProducts(env.DB, [offer(three, "Lantern Keep", "dlc")], t0 + 3 * HOUR);
    expect(await eshopLinks()).toEqual({});
  });

  it("asks no model about the products it left out", async () => {
    await linkEshopProducts(env.DB, [offer(one, "Minefield"), offer(two, "Minefield")], t0);
    const run = vi.fn();
    const decided = await runMapDecisions({ ...env, AI: { run } as unknown as Ai }, t0 + 1);
    expect(decided).toMatchObject({ decided: 2, applied: 0 });
    expect(run).not.toHaveBeenCalled();
    const before = await stored();
    await linkEshopProducts(env.DB, [offer(one, "Minefield"), offer(two, "Minefield")], t0 + HOUR);
    expect(await stored()).toEqual(before);
    expect(before[0]).toEqual([]);
  });
});

describe("eShop links and IGDB", () => {
  const [titled, listed] = [nsuid(1), nsuid(2)];
  const title = [offer(titled, "Lantern Keep"), offer(listed, "Fern Hollow")];

  it("keeps a link from a title through an import, and removes one that IGDB withdraws", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Lantern Keep", [SWITCH]),
      igdb("2", "Fern Hollow", [SWITCH], [listed]),
    ]);
    await linkEshopProducts(env.DB, title, t0);
    expect(await eshopLinks()).toEqual({ [titled]: "1", [listed]: "2" });
    await importIgdbGames(env.DB, [
      igdb("1", "Lantern Keep", [SWITCH], [], ["Puzzle"]),
      igdb("2", "Fern Hollow", [SWITCH], [], ["Puzzle"]),
    ]);
    expect(await eshopLinks()).toEqual({ [titled]: "1" });
  });

  it("lets IGDB's game replace the one from the title, and never the other way", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Lantern Keep", [SWITCH]),
      igdb("2", "Lantern Keep Remastered", [SWITCH]),
      igdb("3", "Lantern Keep Stories", [SWITCH]),
    ]);
    await linkEshopProducts(env.DB, title, t0);
    expect(await eshopLinks()).toEqual({ [titled]: "1" });

    const conflicts: boolean[] = [];
    const storeHash = (conflict: boolean) => {
      conflicts.push(conflict);
      return env.DB.prepare("SELECT 1");
    };
    await importIgdbGames(
      env.DB,
      [
        igdb("2", "Lantern Keep Remastered", [SWITCH], [titled]),
        igdb("3", "Lantern Keep Stories", [SWITCH], [titled]),
      ],
      { storeHash },
    );
    // Two IGDB games with one product are still a conflict, and the first of them keeps it.
    expect(conflicts).toEqual([true]);
    expect(await eshopLinks()).toEqual({ [titled]: "2" });
    await linkEshopProducts(env.DB, title, t0 + HOUR);
    expect(await eshopLinks()).toEqual({ [titled]: "2" });

    await importIgdbGames(env.DB, [igdb("2", "Lantern Keep Remastered", [SWITCH])]);
    expect(await eshopLinks()).toEqual({});
  });

  it("removes a link that both had once IGDB withdraws it, until the title is seen again", async () => {
    await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
    await linkEshopProducts(env.DB, title, t0);
    await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH], [titled])]);
    await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
    expect(await eshopLinks()).toEqual({});
    await linkEshopProducts(env.DB, title, t0 + HOUR);
    expect(await eshopLinks()).toEqual({ [titled]: "1" });
  });

  it("drops a link from a title that no longer names its game", async () => {
    await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
    await linkEshopProducts(env.DB, title, t0);
    expect(await linkEshopProducts(env.DB, [offer(titled, "Another Name")], t0 + 1)).toEqual({
      linked: 0,
      written: 0,
      unmatched: 1,
      unlinked: 1,
    });
    expect(await eshopLinks()).toEqual({});
  });

  it("writes each link once and only a confirmation when a sweep changes nothing", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Lantern Keep", [SWITCH]),
      igdb("2", "Fern Hollow", [SWITCH], [listed]),
      igdb("3", "Minefield", [SWITCH]),
    ]);
    const all = [...title, offer(nsuid(3), "Minefield"), offer(nsuid(4), "Minefield")];
    const none = [offer(nsuid(5), "Unknown Game"), offer(nsuid(6), "Lantern Keep", "dlc")];
    const batch = vi.spyOn(env.DB, "batch");
    const written = async (at: number) => {
      batch.mockClear();
      await linkEshopProducts(env.DB, [...all, ...none], at);
      const results = await Promise.all(batch.mock.results.map(({ value }) => value));
      return (results as D1Result[][]).flat().reduce((sum, { meta }) => sum + meta.changes, 0);
    };
    // One link, a judgement for it and for both refused products, and a review for each of these.
    expect(await written(t0)).toBe(1 + 3 + 2);
    const first = await stored();
    expect(await written(t0 + 6 * HOUR)).toBe(1);
    expect(await written(t0 + 6 * HOUR)).toBe(0);
    expect(await stored()).toEqual(first);
  });
});

describe("eShop links through catalog refreshes", () => {
  const P = {
    listedByIgdb: nsuid(1),
    title: nsuid(2),
    titleDeluxe: nsuid(3),
    switch2: nsuid(4),
    sameName: nsuid(5),
  };
  let genre: string;
  let conflict: boolean;
  const website = (id: string) => ({ url: `https://ec.nintendo.com/US/en/titles/${id}` });
  const fetcher: typeof fetch = async (input) => {
    const { hostname, pathname } = new URL(String(input));
    if (hostname === "id.twitch.tv")
      return Response.json({ access_token: "t", expires_in: 3600, token_type: "bearer" });
    if (hostname !== "api.igdb.com") throw new Error(`unexpected ${hostname}`);
    if (pathname !== "/v4/games") return Response.json([]);
    const row = (id: number, name: string, platforms: string[], websites: unknown[] = []) => ({
      id,
      name,
      genres: [{ name: genre }],
      platforms: platforms.map((platform) => ({ name: platform })),
      websites,
    });
    return Response.json([
      row(990001, "Fern Hollow", [SWITCH], [website(P.listedByIgdb)]),
      row(990002, "Lantern Keep", [SWITCH, SWITCH2]),
      row(990003, "Lantern Keep Deluxe Edition", [SWITCH]),
      row(990004, "Lantern Keep", [PC]),
      row(990005, "Pine Moss", [SWITCH]),
      row(990006, "Pine Moss", [PC], conflict ? [website(P.listedByIgdb)] : []),
    ]);
  };
  const refresh = async () => {
    await env.DB.prepare(
      "UPDATE catalog_refresh SET cursor = 0, failures = 0, next_at = CASE source WHEN 'igdb' THEN 0 ELSE 9999999999999 END",
    ).run();
    await runCatalogRefresh(
      {
        DB: env.DB,
        REFRESH_QUEUE: { send: vi.fn() } as unknown as Queue,
        IGDB_CLIENT_ID: "test",
        IGDB_CLIENT_SECRET: "test",
      },
      fetcher,
    );
    const failed = "SELECT last_error FROM catalog_refresh WHERE source = 'igdb'";
    expect(await env.DB.prepare(failed).first("last_error")).toBeNull();
  };

  const hit = (
    id: string,
    title: string,
    regularPrice: number,
    discountPrice: number | null = null,
  ) => ({
    nsuid: id,
    title,
    dlcType: null,
    eshopDetails: { isPurchasable: true, regularPrice, discountPrice, currency: "USD" },
  });
  const hits = [
    hit(P.listedByIgdb, "Fern Hollow", 9.99),
    hit(P.title, "Lantern Keep", 19.99),
    hit(P.titleDeluxe, "Lantern Keep™ Deluxe Edition", 29.99),
    hit(P.switch2, "Lantern Keep", 24.99),
    hit(P.sameName, "Pine Moss", 7.99),
  ];
  const alertQueue = { send: vi.fn(), sendBatch: vi.fn() };
  const refreshQueue = { send: vi.fn(), sendBatch: vi.fn() };
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM game_price_snapshot WHERE store = 'eshop' AND product_id = ?")
      .bind(P.title)
      .run();
    alertQueue.send.mockClear();
    alertQueue.sendBatch.mockClear();
    refreshQueue.send.mockClear();
    refreshQueue.sendBatch.mockClear();
  });
  const listingEnv = {
    ...env,
    REFRESH_QUEUE: refreshQueue as unknown as Queue,
    PRICE_ALERT_QUEUE: alertQueue as unknown as Queue,
  };
  const sweepRaw = async (
    code: string,
    sweepAt: number,
    full = true,
    products = hits,
    db: D1Database = env.DB,
    lo = 700,
  ) => {
    const region = ESHOP_REGIONS.find((own) => own.code === code)!;
    const slice: Slice = { scope: full ? "all" : "deals", lo, hi: 5000, facets: [] };
    const [entry] = algoliaRequests(region, [slice]);
    const params = new URLSearchParams({ filters: sliceFilters(slice) }).toString();
    const listed = products.map((hit) => ({
      ...hit,
      eshopDetails: { ...hit.eshopDetails, currency: region.currency },
    }));
    const message: PriceListingMessage = {
      kind: "price.listing",
      store: "eshop",
      region: code,
      entry,
      sweep: full ? "full" : "hot",
      sweepAt,
      first: true,
    };
    const body = JSON.stringify({ results: [{ hits: listed, nbHits: listed.length, params }] });
    return refreshListingEntry(
      { ...listingEnv, DB: db },
      eshopAdapter,
      message,
      async () => new Response(body, { status: 200 }),
      () => sweepAt,
    );
  };
  const sweep = async (code: string, sweepAt: number, full = true, products = hits) => {
    const outcome = await sweepRaw(code, sweepAt, full, products);
    expect(outcome).toMatchObject({ rejected: 0, productsChecked: products.length });
  };

  const freshOffers = async (gameId: string, key: string, step: string) => {
    const response = await call(`/v1/games/${gameId}/prices?region=us`, {
      key,
      origin: `https://${step}.test`,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Read-Cache")).toBe("miss");
    const { data } = await response.json<{ data: { offers: unknown[] } }>();
    return data.offers;
  };
  const history = async (key: string, step: string) => {
    const response = await call(`/v1/prices/eshop/${P.title}/history?region=us`, {
      key,
      origin: `https://${step}.test`,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Read-Cache")).toBe("miss");
    const { changes } = await response.json<{ changes: { price: { finalMinor: number } }[] }>();
    return changes.map(({ price }) => price.finalMinor);
  };
  const watchPrice = (keyId: string, gameId: string, at: number) =>
    env.DB.prepare(
      `INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id,
        store, region, currency, drop_percent, created_at, verified_at)
       VALUES (?1, ?1, 'https://receiver.test/hook', 'test-secret', 'test-challenge', ?2,
        'eshop', 'us', 'USD', 10, ?3, ?3)`,
    )
      .bind(keyId, gameId, at)
      .run();

  const interleaveSweep = (beforeBatch: () => Promise<void>) => {
    let injected = false;
    return {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async (statements: D1PreparedStatement[]) => {
        if (!injected) {
          injected = true;
          await beforeBatch();
        }
        return env.DB.batch(statements);
      },
    } as D1Database;
  };

  it("never shows a changed offer's new price on its old game when linking fails before replay", async () => {
    vi.spyOn(IgdbClient.prototype, "waitForNextRequest").mockResolvedValue();
    const now = Date.now();
    genre = "Adventure";
    conflict = false;
    await refresh();
    const baseId = await game("990002");
    const deluxeId = await game("990003");
    const { key } = await createAccount({ plan: "pro" });
    const readOffers = async (gameId: string, origin: string, region = "us") => {
      const response = await call(`/v1/games/${gameId}/prices?region=${region}`, { key, origin });
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Read-Cache")).toBe("miss");
      const { data } = await response.json<{
        data: { offers: { store: string; productId: string; price: { finalMinor: number } }[] };
      }>();
      return data.offers;
    };

    const initial = [hits[0], hits[1]];
    await sweep("us", now, true, initial);
    expect(await readOffers(baseId, "https://sweep1.test")).toMatchObject([
      { store: "eshop", productId: P.title, price: { finalMinor: 1999 } },
    ]);

    const corrected = [
      hits[0],
      {
        ...hits[1],
        title: "Lantern Keep™ Deluxe Edition",
        eshopDetails: { ...hits[1].eshopDetails, regularPrice: 29.99 },
      },
    ];
    let failedOnce = false;
    const failingDb = {
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        if (sql.includes("reseller_link_judged") && sql.includes("catalog_map_review")) {
          const bind = statement.bind.bind(statement);
          statement.bind = (...values: unknown[]) => {
            const bound = bind(...values);
            const all = bound.all.bind(bound);
            bound.all = async <T = Record<string, unknown>>() => {
              if (!failedOnce) {
                failedOnce = true;
                throw new Error("simulated linker D1 read failure");
              }
              return all<T>();
            };
            return bound;
          };
        }
        return statement;
      },
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
    } as D1Database;

    await expect(sweepRaw("us", now + HOUR, true, corrected, failingDb)).rejects.toThrow(
      "simulated linker D1 read failure",
    );
    expect(failedOnce).toBe(true);
    expect(await readOffers(baseId, "https://before-replay.test")).toMatchObject([
      { store: "eshop", productId: P.title, price: { finalMinor: 1999 } },
    ]);
    expect(await readOffers(deluxeId, "https://before-replay.test")).toEqual([]);
    expect((await eshopLinks())[P.listedByIgdb]).toBe("990001");

    await sweep("us", now + HOUR, true, corrected);
    expect(await readOffers(baseId, "https://after-replay.test")).toEqual([]);
    expect(await readOffers(deluxeId, "https://after-replay.test")).toMatchObject([
      { store: "eshop", productId: P.title, price: { finalMinor: 2999 } },
    ]);
    expect((await eshopLinks())[P.listedByIgdb]).toBe("990001");
  });

  it("rolls back a price drop and title change together if the batch commit fails", async () => {
    vi.spyOn(IgdbClient.prototype, "waitForNextRequest").mockResolvedValue();
    const now = Date.now();
    genre = "Adventure";
    conflict = false;
    await refresh();
    const deluxeId = await game("990003");
    const mossId = await game("990005");
    const { key, keyId } = await createAccount({ plan: "pro" });
    await watchPrice(keyId, mossId, now);

    const initial = [
      hits[0],
      {
        ...hits[1],
        title: "Lantern Keep™ Deluxe Edition",
        eshopDetails: { ...hits[1].eshopDetails, regularPrice: 29.99 },
      },
    ];
    await sweep("us", now, true, initial);
    expect(await freshOffers(deluxeId, key, "drop-initial")).toMatchObject([
      { store: "eshop", productId: P.title, price: { finalMinor: 2999 } },
    ]);

    const changed = [
      hits[0],
      {
        ...hits[1],
        title: "Pine Moss",
        eshopDetails: { ...hits[1].eshopDetails, regularPrice: 7.99 },
      },
    ];
    let failedCommit = false;
    const commitSql = new WeakMap<D1PreparedStatement, string>();
    const failingCommitDb = {
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          commitSql.set(bound, sql);
          return bound;
        };
        return statement;
      },
      batch: async (statements: D1PreparedStatement[]) => {
        if (
          !failedCommit &&
          statements.some((s) => (commitSql.get(s) ?? "").includes("INTO game_price_snapshot"))
        ) {
          failedCommit = true;
          throw new Error("simulated batch commit failure");
        }
        return env.DB.batch(statements);
      },
    } as D1Database;

    await expect(sweepRaw("us", now + HOUR, true, changed, failingCommitDb)).rejects.toThrow(
      "simulated batch commit failure",
    );
    expect(failedCommit).toBe(true);
    expect(await freshOffers(deluxeId, key, "drop-before-replay")).toMatchObject([
      { store: "eshop", productId: P.title, price: { finalMinor: 2999 } },
    ]);
    expect(await freshOffers(mossId, key, "drop-before-replay")).toEqual([]);
    expect(await history(key, "drop-before-replay")).toEqual([2999]);
    expect(alertQueue.send).not.toHaveBeenCalled();

    await sweep("us", now + HOUR, true, changed);
    expect(await freshOffers(deluxeId, key, "drop-after-replay")).toEqual([]);
    expect(await freshOffers(mossId, key, "drop-after-replay")).toMatchObject([
      { store: "eshop", productId: P.title, price: { finalMinor: 799 } },
    ]);
    expect(await history(key, "drop-after-replay")).toEqual([799, 2999]);
    expect(alertQueue.send.mock.calls).toEqual([[{ kind: ALERT_DRAIN }]]);
    const ack = vi.fn();
    const message = { body: { kind: ALERT_DRAIN }, ack, retry: vi.fn(), attempts: 1 };
    await handleAlertMessage(
      listingEnv,
      "test-alerts",
      message as unknown as Message<unknown>,
      now + HOUR,
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
    expect(alertQueue.sendBatch.mock.calls).toEqual([
      [
        [
          {
            body: {
              kind: "price.alert.deliver",
              id: expect.any(String),
              dispatchAt: expect.any(Number),
            },
          },
        ],
      ],
    ]);
    const delivery = await env.DB.prepare(
      "SELECT payload FROM price_alert_deliveries WHERE key_id = ?",
    )
      .bind(keyId)
      .first<string>("payload");
    expect(JSON.parse(delivery!)).toMatchObject({
      gameId: mossId,
      productId: P.title,
      previousMinor: 2999,
      finalMinor: 799,
    });

    alertQueue.send.mockClear();
    await sweep("us", now + HOUR, true, changed);
    expect(await history(key, "drop-after-repeat")).toEqual([799, 2999]);
    expect(alertQueue.send).not.toHaveBeenCalled();
    expect(alertQueue.sendBatch).toHaveBeenCalledTimes(1);
  });

  it("retries once with full link statements when a concurrent judgement changes before commit", async () => {
    vi.spyOn(IgdbClient.prototype, "waitForNextRequest").mockResolvedValue();
    const now = Date.now();
    genre = "Adventure";
    conflict = false;
    await refresh();

    // Seed Lantern Keep (Switch + Switch 2) linked to P.title.
    await sweep("us", now, true, [hits[0], hits[1]]);
    expect(await eshopLinks()).toEqual({
      [P.listedByIgdb]: "990001",
      [P.title]: "990002",
    });

    // Inject a concurrent sweep that adds two twins before the fast-path batch executes,
    // causing ESHOP_STALE_SQL to abort the first batch and trigger fallback().
    let injected = false;
    let sawStaleError = false;
    const batchSql = new WeakMap<D1PreparedStatement, string>();
    const racingDb = {
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          batchSql.set(bound, sql);
          return bound;
        };
        return statement;
      },
      batch: async (statements: D1PreparedStatement[]) => {
        if (
          !injected &&
          statements.some((s) => (batchSql.get(s) ?? "").includes("eshop_links_stale"))
        ) {
          injected = true;
          await linkEshopProducts(
            env.DB,
            [offer(P.switch2, "Lantern Keep"), offer(P.sameName, "Lantern Keep")],
            now + 1,
          );
        }
        try {
          return await env.DB.batch(statements);
        } catch (error) {
          if (String(error).includes("eshop_links_stale")) sawStaleError = true;
          throw error;
        }
      },
    } as D1Database;

    const outcome = await sweepRaw("us", now + HOUR, true, [hits[0], hits[1]], racingDb);
    expect(outcome).toMatchObject({ rejected: 0, productsChecked: 2 });
    expect(injected).toBe(true);
    expect(sawStaleError).toBe(true);
    // All three products for a 2-console game stay refused, and IGDB link remains intact.
    expect(await eshopLinks()).toEqual({ [P.listedByIgdb]: "990001" });
    expect((await stored())[2].map((row) => row.external_id)).toEqual([
      P.title,
      P.switch2,
      P.sameName,
    ]);
  });

  const beforePriceCommit = (inject: () => Promise<void>) => {
    let injected = false;
    const batchSql = new WeakMap<D1PreparedStatement, string>();
    return {
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          batchSql.set(bound, sql);
          return bound;
        };
        return statement;
      },
      batch: async (statements: D1PreparedStatement[]) => {
        if (
          !injected &&
          statements.some((statement) =>
            (batchSql.get(statement) ?? "").includes("INSERT INTO game_price_snapshot"),
          )
        ) {
          injected = true;
          await inject();
        }
        return env.DB.batch(statements);
      },
    } as D1Database;
  };

  it("reconciles a rename across a queued hot confirmation before the next hot drop", async () => {
    const id = nsuid(980);
    const now = Date.now();
    await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
    const { keyId } = await createAccount({ plan: "pro" });
    await env.DB.prepare(`INSERT INTO price_alerts
      (id,key_id,endpoint,signing_secret,challenge,game_id,store,region,currency,target_minor,created_at,verified_at)
      VALUES (?,?,'https://sink.test/price','test','test',?,'eshop','us','USD',2000,?4,?4)`)
      .bind(id, keyId, await game("1"), now - HOUR)
      .run();
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('eshop', ?1, ?1)",
    )
      .bind(now - HOUR)
      .run();
    await sweep("us", now - HOUR, true, [hit(id, "Lantern Keep", 29.99)]);
    expect(await eshopLinks()).toEqual({ [id]: "1" });

    const slice: Slice = { scope: "deals", lo: 700, hi: 3000, facets: [] };
    const [entry] = algoliaRequests(ESHOP_REGIONS[0], [slice]);
    const params = new URLSearchParams({ filters: sliceFilters(slice) }).toString();
    const send = vi.fn();
    const hot = async (sweepAt: number, price: number) => {
      const body: PriceListingMessage = {
        kind: "price.listing",
        store: "eshop",
        region: "us",
        sweep: "hot",
        sweepAt,
        entry,
        first: true,
      };
      const ack = vi.fn();
      const retry = vi.fn();
      const hits = [hit(id, "Unknown", price)];
      await handleQueue(
        {
          queue: "test-refresh",
          messages: [{ id, body, attempts: 1, ack, retry }],
        } as unknown as MessageBatch<unknown>,
        { ...env, PRICE_ALERT_QUEUE: { send } as unknown as Queue },
        {
          now: () => sweepAt,
          fetcher: vi.fn(),
          fetchEntry: async () => Response.json({ results: [{ params, hits, nbHits: 1 }] }),
        },
      );
      expect(retry).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledOnce();
    };
    const confirm = vi.fn(async () => {
      await hot(now, 29.99);
      expect(await eshopLinks()).toEqual({ [id]: "1" });
      expect(
        await env.DB.prepare(
          "SELECT json_extract(confirmed, ?) AS at FROM price_check WHERE check_key = ?",
        )
          .bind(`$."${id}"`, entry.key)
          .first("at"),
      ).toBe(now);
    });
    const late = await sweepRaw(
      "us",
      now - 1,
      true,
      [hit(id, "Unknown", 9.99)],
      beforePriceCommit(confirm),
    );
    expect(confirm).toHaveBeenCalledOnce();
    expect(late.changes).toBe(0);
    const links = await eshopLinks();
    await hot(now + 3 * HOUR, 19.99);
    const history = await env.DB.prepare(
      "SELECT final_minor FROM game_price_snapshot WHERE product_id = ? ORDER BY observed_at",
    )
      .bind(id)
      .all();
    const drops = await env.DB.prepare(
      "SELECT previous_minor, final_minor FROM price_alert_drops WHERE product_id = ?",
    )
      .bind(id)
      .all();
    expect({
      links,
      history: history.results,
      drops: drops.results,
      wakes: send.mock.calls.length,
    }).toEqual({
      links: {},
      history: [{ final_minor: 2999 }, { final_minor: 1999 }],
      drops: [],
      wakes: 0,
    });
  });

  it("holds a delayed title link change behind a newer hot price change until a fresher full sweep", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Lantern Keep", [SWITCH]),
      igdb("2", "Pine Moss", [SWITCH]),
    ]);
    const id = nsuid(984);
    const original = [hit(id, "Lantern Keep", 29.99)];
    await sweep("us", t0, true, original);
    await sweep("us", t0 + 3, false, [hit(id, "Unknown", 19.99)]);
    expect(await eshopLinks()).toEqual({ [id]: "1" });
    await sweepRaw("us", t0 + 2, true, [hit(id, "Pine Moss", 9.99)], env.DB, 701);
    await sweep("us", t0 + 1, true, original);
    expect(await eshopLinks()).toEqual({ [id]: "1" });
    expect(
      await env.DB.prepare("SELECT final_minor FROM price_current WHERE product_id = ?")
        .bind(id)
        .first("final_minor"),
    ).toBe(1999);
    await sweepRaw("us", t0 + 4, true, [hit(id, "Pine Moss", 19.99)], env.DB, 701);
    expect(await eshopLinks()).toEqual({ [id]: "2" });
  });

  describe("displaced US confirmations", () => {
    const a = nsuid(950);
    const b = nsuid(951);
    const unmatched = [hit(a, "Unknown A", 29.99), hit(b, "Unknown B", 24.99)];
    const older = [hit(a, "Lantern Keep", 9.99), hit(b, "Pine Moss", 7.99)];
    let at = Date.now() - 15 * HOUR;
    let reads = 0;
    let key: string;
    const full = (offset: number, products: typeof hits) =>
      sweepRaw("us", at + offset, true, products, env.DB, 701);
    const shopper = async () => {
      const options = { key, origin: `https://displaced-${++reads}.test` };
      const product = await call(`/v1/prices/eshop/${a}?region=us`, options);
      const gamePrices = await call(`/v1/games/${await game("1")}/prices?region=us`, options);
      expect([product.status, gamePrices.status]).toEqual([200, 200]);
      const { prices } = await product.json<{
        prices: { price: { finalMinor: number }; checkedAt: string }[];
      }>();
      const { data } = await gamePrices.json<{ data: { offers: { productId: string }[] } }>();
      return {
        links: await eshopLinks(),
        offers: data.offers.map(({ productId }) => productId),
        price: prices[0].price.finalMinor,
        checked: Date.parse(prices[0].checkedAt) - at,
      };
    };

    beforeEach(async () => {
      at += HOUR;
      key = (await createAccount({ plan: "pro" })).key;
      await importIgdbGames(env.DB, [
        igdb("1", "Lantern Keep", [SWITCH]),
        igdb("2", "Pine Moss", [SWITCH]),
      ]);
    });

    it.each([
      { first: "full", initial: 19.99, hotOffset: -1, winner: "full" },
      { first: "full", initial: 19.99, hotOffset: 0, winner: "full" },
      { first: "full", initial: 19.99, hotOffset: 1, winner: "hot" },
      { first: "hot", initial: 19.99, hotOffset: -1, winner: "full" },
      { first: "hot", initial: 19.99, hotOffset: 0, winner: "hot" },
      { first: "hot", initial: 19.99, hotOffset: 1, winner: "hot" },
      // Also reverse which sweep reconfirms A without writing a snapshot.
      { first: "hot", initial: 9.99, hotOffset: -1, winner: "full" },
      { first: "hot", initial: 9.99, hotOffset: 0, winner: "hot" },
      { first: "hot", initial: 9.99, hotOffset: 1, winner: "hot" },
    ])(
      "orders displaced prices with $first first, A at $initial and hot at $hotOffset ms",
      async ({ first, initial, hotOffset, winner }) => {
        const titles = [hit(a, "Lantern Keep", 19.99), hit(b, "Pine Moss", 15.99)];
        const deals = [hit(a, "Unknown A", 9.99), hit(b, "Unknown B", 8.99)];
        const fullFirst = first === "full";
        const firstOffset = fullFirst ? 0 : hotOffset;
        const firstProducts = fullFirst ? titles : deals;
        const reconfirmed = firstProducts[0].eshopDetails.regularPrice === initial;
        await full(-1000, [hit(a, "Unknown A", initial), unmatched[1]]);
        const hot = (offset: number, products: typeof hits) =>
          sweepRaw("us", at + offset, false, products);
        const firstPage = fullFirst ? full : hot;
        expect(await firstPage(firstOffset, firstProducts)).toMatchObject({
          changes: reconfirmed ? 1 : 2,
        });
        await firstPage(1000, []);

        const checkedAt = new Date(at + Math.max(0, hotOffset)).toISOString();
        const unchanged = reconfirmed && winner === first;
        const expected = (winner === "full" ? [1999, 1599] : [999, 899]).map((finalMinor, i) => ({
          productId: [a, b][i],
          price: { finalMinor },
          checkedAt,
          changedAt: i === 0 && unchanged ? new Date(at - 1000).toISOString() : checkedAt,
        }));
        const linked = fullFirst || hotOffset < 0;
        for (const replay of [false, true]) {
          const result = await (fullFirst ? hot(hotOffset, deals) : full(0, titles));
          const options = { key, origin: `https://displaced-${++reads}.test` };
          for (const [i, { productId, ...price }] of expected.entries()) {
            const product = await call(`/v1/prices/eshop/${productId}?region=us`, options);
            const id = await game(String(i + 1));
            const offers = await call(`/v1/games/${id}/prices?region=us`, options);
            expect([product.status, offers.status]).toEqual([200, 200]);
            expect.soft(await product.json()).toMatchObject({ prices: [price] });
            expect.soft(await offers.json()).toMatchObject({
              data: { offers: linked ? [expected[i]] : [] },
            });
          }
          const listing = await call("/v1/prices/eshop?region=us", options);
          expect(listing.status).toBe(200);
          expect.soft(await listing.json()).toMatchObject({ items: expected });
          if (replay || first === winner) {
            expect.soft(result).toMatchObject({ changes: 0, priceRowsWritten: 0 });
          } else {
            expect.soft(result.changes).toBe(2);
          }
        }
        const observed = at + firstOffset;
        const retained = await env.DB.prepare(
          "SELECT products FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND confirmed_at = ?",
        )
          .bind(observed)
          .first<string>("products");
        expect(JSON.parse(retained!)).toEqual({ [a]: observed, [b]: observed });
      },
    );

    it("keeps an unmatched full observation across a hot drop and page replacement", async () => {
      await full(1000, [unmatched[0]]);
      await sweep("us", at + 2000, false, [hit(a, "Unknown A", 19.99)]);
      await full(3000, [unmatched[1]]);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await sweepRaw("us", at, true, [older[0]])).toMatchObject({ changes: 0 });
        expect.soft(await shopper()).toEqual({ links: {}, offers: [], price: 1999, checked: 2000 });
      }
      // This title is still older than the hot price at +2000, so it cannot attach the newer hot price.
      expect(await sweepRaw("us", at + 1500, true, [older[0]])).toMatchObject({ changes: 0 });
      expect(await shopper()).toEqual({
        links: {},
        offers: [],
        price: 1999,
        checked: 2000,
      });
      expect(await full(4000, [older[0]])).toMatchObject({ changes: 1 });
      expect(await shopper()).toEqual({
        links: { [a]: "1" },
        offers: [a],
        price: 999,
        checked: 4000,
      });
    });

    it.each(["before planning", "before commit"])(
      "keeps both products when the page advances twice %s",
      async (order) => {
        await full(-1000, unmatched);
        const advance = vi.fn(async () => {
          expect(await full(1000, [unmatched[0]])).toMatchObject({ changes: 0 });
          expect(await full(2000, [unmatched[1]])).toMatchObject({ changes: 0 });
        });
        if (order === "before planning") await advance();
        const db = order === "before commit" ? beforePriceCommit(advance) : env.DB;
        const late = await sweepRaw("us", at, true, older, db);
        expect(advance).toHaveBeenCalledOnce();
        const expected = { links: {}, offers: [], price: 2999, checked: 1000 };
        expect.soft(await shopper()).toEqual(expected);
        const retry = await sweepRaw("us", at, true, [hit(a, "Pine Moss", 8.99), older[1]]);
        expect(await shopper()).toEqual(expected);
        for (const result of [late, retry])
          expect(result).toMatchObject({ changes: 0, priceRowsWritten: 0, storeCalls: 1 });
        const listing = await call("/v1/prices/eshop?region=us", {
          key,
          origin: `https://list-${at}.test`,
        });
        expect(listing.status).toBe(200);
        expect(await listing.json()).toMatchObject({
          items: [
            {
              productId: a,
              price: { finalMinor: 2999 },
              checkedAt: new Date(at + 1000).toISOString(),
            },
            {
              productId: b,
              price: { finalMinor: 2499 },
              checkedAt: new Date(at + 2000).toISOString(),
            },
          ],
        });
      },
    );

    it("keeps a displaced hot confirmation across omission and expires the batch", async () => {
      await full(-1000, unmatched);
      await sweep("us", at + 1000, false, [unmatched[0]]);
      await sweep("us", at + 2000, false, [unmatched[1]]);
      expect(await sweepRaw("us", at, true, [older[0]])).toMatchObject({ changes: 0 });
      expect(await shopper()).toEqual({
        links: {},
        offers: [],
        price: 2999,
        checked: 1000,
      });
      // A full sweep newer than the displaced hot confirmation (+1000) links without re-confirming at +2000.
      expect(await sweepRaw("us", at + 1500, true, [hit(a, "Lantern Keep", 29.99)])).toMatchObject({
        changes: 0,
      });
      expect(await shopper()).toEqual({
        links: { [a]: "1" },
        offers: [a],
        price: 2999,
        checked: 1500,
      });
      const batches = () =>
        env.DB.prepare(
          "SELECT count(*) FROM reseller_link_confirmed WHERE provider = 'eshop:us'",
        ).first<number>("count(*)");
      expect(await batches()).toBe(1);
      await full(72 * HOUR + 1001, unmatched);
      expect(await batches()).toBe(0);
    });
  });

  it("ignores nonnumeric US confirmations for both titles and prices", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Lantern Keep", [SWITCH]),
      igdb("2", "Pine Moss", [SWITCH]),
    ]);
    const ids = [nsuid(981), nsuid(982), nsuid(983)];
    await sweep(
      "us",
      t0,
      true,
      ids.map((id) => hit(id, "Unknown", 29.99)),
    );
    await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed)
      VALUES ('eshop', 'us', 'eshop:all:us:701-3000', ?1, ?1, ?2)`)
      .bind(
        t0 + 2,
        JSON.stringify({
          [ids[0]]: String(t0 + 2),
          [ids[1]]: {},
          [ids[2]]: t0 + 2,
          [nsuid(985)]: {},
        }),
      )
      .run();
    const late = await sweepRaw("us", t0 + 1, true, [
      hit(ids[0], "Lantern Keep", 9.99),
      hit(ids[1], "Pine Moss", 9.99),
      hit(ids[2], "Lantern Keep", 9.99),
    ]);
    expect({ links: await eshopLinks(), changes: late.changes }).toEqual({
      links: { [ids[0]]: "1", [ids[1]]: "2" },
      changes: 2,
    });
    const hot = await sweepRaw("us", t0 + 1, false, [
      hit(ids[2], "Unknown", 9.99),
      hit(nsuid(985), "Unknown", 9.99),
    ]);
    expect(hot.changes).toBe(1);
    expect(
      await env.DB.prepare("SELECT final_minor FROM price_current WHERE product_id = ?")
        .bind(ids[2])
        .first("final_minor"),
    ).toBe(2999);
  });

  it.each([4, 1000])("skips %i link confirmations for an empty eShop plan", async (size) => {
    await importIgdbGames(env.DB, [igdb("1", "Harbor", [SWITCH])]);
    const initial = await sweepRaw("us", t0 - 2, true, [hit(nsuid(size), "Unknown", 19.99)]);
    expect(initial.changes).toBe(1);
    await linkEshopProducts(env.DB, [offer(nsuid(1), "Harbor")], t0 - 1);
    await env.DB.prepare(`INSERT INTO price_check
      (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
      VALUES ('eshop', 'us', 'eshop:all:us:701-3000', ?1, ?1, ?2, 1)`)
      .bind(t0 + 1, JSON.stringify({ [nsuid(0)]: t0 + 1 }))
      .run();

    // Neither offer has title evidence. Only the second may publish a price.
    const offers: Offer[] = [nsuid(0), nsuid(size)].map((productId) => ({
      productId,
      status: "priced",
      currency: "USD",
      initialMinor: 999,
      finalMinor: 999,
      discountPercent: 0,
    }));
    const baseline = countD1Usage(env.DB);
    await prepareEshopLinkStatements(baseline.db, offers, t0);
    const confirmed = Object.fromEntries(
      Array.from({ length: size }, (_, i) => [nsuid(i), t0 + 1]),
    );
    await env.DB.prepare(`INSERT INTO reseller_link_confirmed (provider, confirmed_at, first_id, products)
      VALUES ('eshop', ?1, ?2, ?3)`)
      .bind(t0 + 1, nsuid(0), JSON.stringify(confirmed))
      .run();

    const empty = countD1Usage(env.DB);
    const noop = await prepareEshopLinkStatements(empty.db, [], t0);
    expect(noop.needsWrite).toBe(false);

    // A delayed rename still needs the map to protect the confirmed link.
    const rename = countD1Usage(env.DB);
    await linkEshopProducts(rename.db, [offer(nsuid(1), "Unknown")], t0);
    expect(await eshopLinks()).toEqual({ [nsuid(1)]: "1" });
    expect(rename.usage().d1_rows_read).toBeGreaterThanOrEqual(size);

    const prices = countD1Usage(env.DB);
    const plan = await prepareEshopLinkStatements(prices.db, offers, t0);
    expect(plan.newerFull).toEqual(new Set([nsuid(0)]));
    const planning = prices.usage();
    const result = await applyOffers({ ...env, DB: prices.db }, eshopAdapter, {
      region: "us",
      checkKey: "eshop:all:us:700-3000",
      offers,
      newerFullUsEshop: plan.newerFull,
      before: plan.statements,
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: "price-only",
      fetchedAt: t0,
    });
    console.log({
      size,
      baseline: baseline.usage(),
      rename: rename.usage(),
      empty: empty.usage(),
      planning,
      total: prices.usage(),
      changed: result.changedProductIds,
    });
    expect(result.changedProductIds).toEqual([nsuid(size)]);
    const { results } = await env.DB.prepare(
      "SELECT product_id, final_minor FROM price_current WHERE store = 'eshop' AND region = 'us'",
    ).all();
    expect(results).toEqual([{ product_id: nsuid(size), final_minor: 999 }]);
    expect.soft(planning).toEqual(baseline.usage());
    expect(empty.usage().d1_rows_read).toBe(0);
  });

  it("bounds D1 work across 1,000 US products", async () => {
    const products = Array.from({ length: 1000 }, (_, i) =>
      hit(nsuid(3000 + i), "Harbor " + i, 29.99),
    );
    await env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      SELECT key, key, value, lower(value), 'igdb', '{"platforms":["Nintendo Switch"]}' FROM json_each(?)`)
      .bind(JSON.stringify(products.map(({ title }) => title)))
      .run();
    const measure = async (at: number, full: boolean, lo: number, price: number) => {
      const counter = countD1Usage(env.DB);
      const page = products.map(({ nsuid, title }) => hit(nsuid, title, price));
      const result = await sweepRaw("us", at, full, page, counter.db, lo);
      expect(result.productsChecked).toBe(1000);
      return { changes: result.changes, ...counter.usage() };
    };
    const fresh = await measure(t0, true, 700, 29.99);
    const clean = await measure(t0 + 2, true, 700, 29.99);
    const plain = await measure(t0 + 1, true, 702, 9.99);
    // Newer dynamic slices include other products. One new ID forces the full link batch.
    await env.DB.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<75)
      INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
      SELECT 'eshop','us','eshop:all:us:' || i || '-3000', ?1, ?1,
        (SELECT json_group_object(70010000000000 + i * 1000 + key, ?1) FROM json_each(?2)), 1000
      FROM seq`)
      .bind(t0 + 2, JSON.stringify(products.map(({ nsuid }) => nsuid)))
      .run();
    const delayed = await measure(t0 + 1, true, 701, 9.99);
    products[0] = hit(nsuid(8000), "Harbor 0", 9.99);
    const mixed = await measure(t0 + 1, true, 703, 9.99);
    products[0] = hit(nsuid(3000), "Harbor 0", 29.99);
    const hot = await measure(t0 + 3, false, 700, 29.99);
    console.log({ fresh, clean, plain, delayed, mixed, hot });
    const runs = [fresh, clean, plain, delayed, mixed, hot];
    expect(runs.map((run) => run.changes)).toEqual([1000, 0, 0, 0, 1, 0]);
    expect(runs.map((run) => run.d1_rows_written)).toEqual([9002, 3, 2, 2, 15, 2]);
    // Allow one scan of the 75,000 additional confirmations, plus page bookkeeping.
    expect(delayed.d1_rows_read - plain.d1_rows_read).toBeLessThan(76000);
    expect(mixed.d1_rows_read).toBeLessThan(120000);
  });

  it.each([700, 701])(
    "ignores a late match after page %i confirms an unmatched product at the same price",
    async (page) => {
      await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
      const target = await game("1");
      const { key, keyId } = await createAccount({ plan: "pro" });
      const now = Date.now();
      const id = nsuid(1000 + page);
      const unmatched = [hit(id, "Unknown", 29.99)];
      await env.DB.prepare(`INSERT INTO price_alerts
        (id,key_id,endpoint,signing_secret,challenge,game_id,store,region,currency,target_minor,created_at,verified_at)
        VALUES (?,?,'https://sink.test/price','test','test',?,'eshop','us','USD',1500,?4,?4)`)
        .bind(id, keyId, target, now - 3000)
        .run();
      await sweepRaw("us", now - 2000, true, unmatched, env.DB, page);
      const confirm = vi.fn(async () => {
        expect(await sweepRaw("us", now, true, unmatched, env.DB, page)).toMatchObject({
          storeCalls: 1,
          changes: 0,
          priceRowsWritten: 0,
        });
        expect(
          await env.DB.prepare(`SELECT max(json_extract(confirmed, ?)) AS at FROM price_check
          WHERE store = 'eshop' AND region = 'us'`)
            .bind(`$."${id}"`)
            .first("at"),
        ).toBe(now);
      });
      const older = [hit(id, "Lantern Keep", 7.99)];
      const late = await sweepRaw("us", now - 1000, true, older, beforePriceCommit(confirm));
      expect(confirm).toHaveBeenCalledOnce();
      const origin = `https://late-${page}.test`;
      const response = await call(`/v1/games/${target}/prices?region=us`, { key, origin });
      expect(response.status).toBe(200);
      const { data } = await response.json<{ data: { offers: unknown[] } }>();
      const product = await call(`/v1/prices/eshop/${id}?region=us`, { key, origin });
      expect(product.status).toBe(200);
      const { prices } = await product.json<{ prices: { price: { finalMinor: number } }[] }>();
      const history = await env.DB.prepare(`SELECT observed_at, final_minor FROM game_price_snapshot
        WHERE store = 'eshop' AND product_id = ? AND region = 'us' ORDER BY observed_at`)
        .bind(id)
        .all();
      const alerts = await env.DB.prepare(`SELECT previous_minor, final_minor FROM price_alert_drops
        WHERE store = 'eshop' AND product_id = ?`)
        .bind(id)
        .all();
      expect({
        links: await eshopLinks(),
        offers: data.offers,
        price: prices[0].price.finalMinor,
        history: history.results,
        alerts: alerts.results,
        changes: late.changes,
        calls: late.storeCalls,
      }).toEqual({
        links: {},
        offers: [],
        price: 2999,
        history: [{ observed_at: now - 2000, final_minor: 2999 }],
        alerts: [],
        changes: 0,
        calls: 1,
      });
      expect(await sweepRaw("us", now - 1000, true, older)).toMatchObject({ changes: 0 });
      expect(await eshopLinks()).toEqual({});

      // The same drop on a genuinely newer read is still eligible for an alert.
      expect(await sweepRaw("us", now + 1000, true, older)).toMatchObject({ changes: 1 });
      expect(await eshopLinks()).toEqual({ [id]: "1" });
      expect(
        await env.DB.prepare("SELECT final_minor FROM price_alert_drops WHERE product_id = ?")
          .bind(id)
          .all(),
      ).toMatchObject({ results: [{ final_minor: 799 }] });
    },
  );

  describe("overlapping full US pages", () => {
    const a = nsuid(960);
    const b = nsuid(961);
    const original = [hit(a, "Unknown A", 29.99), hit(b, "Unknown B", 24.99)];
    const delayed = [hit(a, "Silver Cove", 7.99), hit(b, "Ruby Cove", 14.99)];
    const renamed = [hit(b, "Silver Cove", 12.99)];
    const page701 = (at: number, products: typeof hits) =>
      sweepRaw("us", t0 + at, true, products, env.DB, 701);
    const state = async () => {
      const { results } = await env.DB.prepare(
        "SELECT product_id, final_minor FROM price_current WHERE store = 'eshop' AND region = 'us'",
      ).all();
      return {
        links: await eshopLinks(),
        prices: Object.fromEntries(results.map((row) => [row.product_id, row.final_minor])),
      };
    };

    beforeEach(async () => {
      await importIgdbGames(env.DB, [
        igdb("1", "Silver Cove", [SWITCH]),
        igdb("2", "Ruby Cove", [SWITCH]),
      ]);
      await page701(0, original);
      await page701(1500, [original[0]]);
    });

    it("keeps both exclusions when page 701 replaces A's confirmation with B's during commit", async () => {
      const replace = vi.fn(async () => {
        expect(await page701(2000, [original[1]])).toMatchObject({ changes: 0 });
        const map = await env.DB.prepare(
          "SELECT confirmed FROM price_check WHERE store = 'eshop'",
        ).first<string>("confirmed");
        expect(JSON.parse(map!)).toEqual({ [b]: t0 + 2000 });
      });
      const late = await sweepRaw("us", t0 + 1000, true, delayed, beforePriceCommit(replace));
      expect(replace).toHaveBeenCalledOnce();
      expect(await state()).toEqual({ links: {}, prices: { [a]: 2999, [b]: 2499 } });
      expect(late).toMatchObject({ storeCalls: 1, changes: 0, priceRowsWritten: 0 });
      expect(await sweepRaw("us", t0 + 1000, true, delayed)).toMatchObject({ changes: 0 });
      expect(await eshopLinks()).toEqual({});
    });

    it("guards a tied cross-page confirmation even when the price and link did not change", async () => {
      const confirm = vi.fn(async () => {
        expect(await sweepRaw("us", t0 + 1000, true, [original[1]], env.DB, 702)).toMatchObject({
          changes: 0,
        });
      });
      const retry = await sweepRaw("us", t0 + 1000, true, renamed, beforePriceCommit(confirm));
      expect(confirm).toHaveBeenCalledOnce();
      expect(await state()).toEqual({ links: {}, prices: { [a]: 2999, [b]: 2499 } });
      expect(retry).toMatchObject({ changes: 0, priceRowsWritten: 0 });
    });

    it("cannot add a title for an omitted product on a tied retry of the same page", async () => {
      await sweep("us", t0 + 1000, true, [delayed[0]]);
      await sweep("us", t0 + 1000, true, renamed);
      expect(await state()).toEqual({ links: {}, prices: { [a]: 2999, [b]: 2499 } });
    });

    it.each([
      { page: 700, replaced: false },
      { page: 702, replaced: false },
      { page: 702, replaced: true },
    ])(
      "keeps the first title and price on a tied retry from page $page (map replaced: $replaced)",
      async ({ page, replaced }) => {
        // Only A has been reconfirmed. B can still change on the delayed page.
        expect(await sweepRaw("us", t0 + 1000, true, delayed)).toMatchObject({ changes: 1 });
        const first = { links: { [b]: "2" }, prices: { [a]: 2999, [b]: 1499 } };
        expect(await state()).toEqual(first);
        if (replaced) await sweep("us", t0 + 1200, true, [original[0]]);
        const counter = countD1Usage(env.DB);
        const retry = await sweepRaw("us", t0 + 1000, true, renamed, counter.db, page);
        expect(await state()).toEqual(first);
        expect(retry).toMatchObject({ changes: 0, priceRowsWritten: 0 });
        // Refresh counter, plus the page check only for a new page.
        expect(counter.usage().d1_rows_written).toBe(page === 700 ? 1 : 2);
        expect(await sweepRaw("us", t0 + 2000, true, renamed, env.DB, page)).toMatchObject({
          changes: 1,
        });
        expect(await state()).toEqual({ links: { [b]: "1" }, prices: { [a]: 2999, [b]: 1299 } });
      },
    );
  });

  describe("olderReadSql confirmations on US eShop", () => {
    const a = nsuid(970);
    const b = nsuid(971);
    const c = nsuid(972);
    const hitA = hit(a, "Unknown A", 29.99);
    const hitB = hit(b, "Unknown B", 29.99);
    const hitC = hit(c, "Unknown C", 29.99);
    const delayedB = hit(b, "Lantern Keep", 7.99);

    const watchLantern = async (at: number, id: string) => {
      await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
      const target = await game("1");
      const { keyId } = await createAccount({ plan: "pro" });
      await env.DB.prepare(`INSERT INTO price_alerts
        (id,key_id,endpoint,signing_secret,challenge,game_id,store,region,currency,target_minor,created_at,verified_at)
        VALUES (?,?,'https://sink.test/price','test','test',?,'eshop','us','USD',1500,?4,?4)`)
        .bind(id, keyId, target, at)
        .run();
      return target;
    };

    const bPriceAndAlerts = async () => {
      const price = await env.DB.prepare(
        "SELECT final_minor FROM price_current WHERE store = 'eshop' AND region = 'us' AND product_id = ?",
      )
        .bind(b)
        .first<number>("final_minor");
      const { results: alerts } = await env.DB.prepare(
        "SELECT previous_minor, final_minor FROM price_alert_drops WHERE store = 'eshop' AND product_id = ?",
      )
        .bind(b)
        .all();
      return { links: await eshopLinks(), price, alerts };
    };

    it("blocks a delayed page 701 sweep after olderReadSql confirms a rotated product on page 700", async () => {
      const base = Date.now() - 2 * HOUR;
      await watchLantern(base, "older-read-rotated");

      await sweepRaw("us", base + 1000, true, [hitA, hitB], env.DB, 700);
      await sweepRaw("us", base + 3000, true, [hitA], env.DB, 700);
      expect(await sweepRaw("us", base + 2000, true, [hitA, hitB], env.DB, 700)).toMatchObject({
        changes: 0,
        priceRowsWritten: 0,
      });

      const check = await env.DB.prepare(
        "SELECT last_success_at, confirmed, previous_read FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'",
      ).first<{ last_success_at: number; confirmed: string; previous_read: string }>();
      expect(check?.last_success_at).toBe(base + 3000);
      expect(JSON.parse(check!.confirmed)).toEqual({ [a]: base + 3000 });
      const prev = JSON.parse(check!.previous_read) as {
        confirmed: Record<string, number>;
        olderReads: number;
      };
      expect(prev.confirmed[b]).toBe(base + 2000);
      expect(prev.olderReads).toBe(1);

      const delayed = await sweepRaw("us", base + 1500, true, [delayedB], env.DB, 701);
      expect(delayed).toMatchObject({ changes: 0, priceRowsWritten: 0 });
      expect(await bPriceAndAlerts()).toEqual({ links: {}, price: 2999, alerts: [] });

      // Even without a retained reseller_link_confirmed batch (e.g. pre-deploy olderReadSql row
      // lacking olderDrained) and with an older omitted_confirmed timestamp, eshopChecks takes
      // MAX across all maps. Remove page 701 so it cannot independently block page 702.
      await env.DB.prepare(
        "DELETE FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:701-*'",
      ).run();
      await env.DB.prepare(
        "DELETE FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND confirmed_at = ?",
      )
        .bind(base + 2000)
        .run();
      await env.DB.prepare(
        `UPDATE price_check
         SET omitted_confirmed = ?, previous_read = json_remove(previous_read, '$.olderDrained')
         WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'`,
      )
        .bind(JSON.stringify({ [b]: base + 1000 }))
        .run();
      const delayedFromPreviousRead = await sweepRaw(
        "us",
        base + 1500,
        true,
        [delayedB],
        env.DB,
        702,
      );
      expect(delayedFromPreviousRead).toMatchObject({ changes: 0, priceRowsWritten: 0 });
      expect(await bPriceAndAlerts()).toEqual({ links: {}, price: 2999, alerts: [] });

      // And in reverse: an older timestamp in previous_read.confirmed must never overwrite a newer
      // timestamp in omitted_confirmed. Remove page 702 so only page 700 can block page 703.
      await env.DB.prepare(
        "DELETE FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:702-*'",
      ).run();
      await env.DB.prepare(
        `UPDATE price_check
         SET omitted_confirmed = ?, previous_read = json_set(previous_read, '$.confirmed', json(?))
         WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'`,
      )
        .bind(JSON.stringify({ [b]: base + 2000 }), JSON.stringify({ [b]: base + 1000 }))
        .run();
      const delayedFromOmitted = await sweepRaw("us", base + 1500, true, [delayedB], env.DB, 703);
      expect(delayedFromOmitted).toMatchObject({ changes: 0, priceRowsWritten: 0 });
      expect(await bPriceAndAlerts()).toEqual({ links: {}, price: 2999, alerts: [] });
    });

    it("retains an olderReadSql confirmation across subsequent forward advances of page 700", async () => {
      const base = Date.now() - 30 * HOUR;
      await watchLantern(base, "older-read-advance");

      await sweepRaw("us", base + 1000, true, [hitA, hitB], env.DB, 700);
      await sweepRaw("us", base + 3000, true, [hitA], env.DB, 700);
      await sweepRaw("us", base + 2000, true, [hitA, hitB], env.DB, 700);

      // Advance at t=4000 with the same body [A], then past DAY_MS with [A, C] so previous_read drops B.
      await sweepRaw("us", base + 4000, true, [hitA], env.DB, 700);
      await sweepRaw("us", base + 25 * HOUR, true, [hitA, hitC], env.DB, 700);

      const prevAfterAge = await env.DB.prepare(
        "SELECT previous_read FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'",
      ).first<string>("previous_read");
      expect(
        (JSON.parse(prevAfterAge!) as { confirmed: Record<string, number> }).confirmed[b],
      ).toBeUndefined();

      const delayed = await sweepRaw("us", base + 1500, true, [delayedB], env.DB, 701);
      expect(delayed).toMatchObject({ changes: 0, priceRowsWritten: 0 });
      expect(await bPriceAndAlerts()).toEqual({ links: {}, price: 2999, alerts: [] });

      // Also verify retainUsEshopConfirmations carries a newer timestamp from previous_read.confirmed
      // when advancing a pre-deploy row whose olderReadSql had not written reseller_link_confirmed.
      const base2 = base + 30 * HOUR;
      await env.DB.prepare("DELETE FROM reseller_link_confirmed WHERE provider = 'eshop:us'").run();
      await sweepRaw("us", base2 + 1000, true, [hitA, hitB], env.DB, 705);
      await sweepRaw("us", base2 + 3000, true, [hitA], env.DB, 705);
      await sweepRaw("us", base2 + 2000, true, [hitA, hitB], env.DB, 705);
      await env.DB.prepare(
        "DELETE FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND confirmed_at = ?",
      )
        .bind(base2 + 2000)
        .run();
      await sweepRaw("us", base2 + 4000, true, [hitA, hitC], env.DB, 705);
      const retained = await env.DB.prepare(
        "SELECT products FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND first_id GLOB 'eshop:all:us:705-*' AND confirmed_at = ?",
      )
        .bind(base2 + 3000)
        .first<string>("products");
      expect(JSON.parse(retained!)).toEqual({ [b]: base2 + 2000 });
    });

    it("replans when olderReadSql mutates price_check.confirmed without advancing last_success_at", async () => {
      const base = Date.now() - 2 * HOUR;
      await watchLantern(base, "older-read-toctou");

      await sweepRaw("us", base + 1000, true, [hitA, hitB], env.DB, 700);
      // Refuse B at t=3000 (unconfirmed zero): last_success_at advances to 3000 while B stays at 1000.
      const refusedB = hit(b, "Unknown B", 29.99, 0);
      await sweepRaw("us", base + 3000, true, [hitA, refusedB], env.DB, 700);
      const beforeRace = await env.DB.prepare(
        "SELECT last_success_at, confirmed FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'",
      ).first<{ last_success_at: number; confirmed: string }>();
      expect(beforeRace?.last_success_at).toBe(base + 3000);
      expect(JSON.parse(beforeRace!.confirmed)).toEqual({
        [a]: base + 3000,
        [b]: base + 1000,
      });

      const concurrentOlderRead = vi.fn(async () => {
        expect(await sweepRaw("us", base + 2000, true, [hitA, hitB], env.DB, 700)).toMatchObject({
          changes: 0,
          priceRowsWritten: 0,
        });
        const afterOlderRead = await env.DB.prepare(
          "SELECT last_success_at, confirmed, previous_read FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'",
        ).first<{ last_success_at: number; confirmed: string; previous_read: string }>();
        expect(afterOlderRead?.last_success_at).toBe(base + 3000);
        expect(JSON.parse(afterOlderRead!.confirmed)).toEqual({
          [a]: base + 3000,
          [b]: base + 2000,
        });
        expect(
          (JSON.parse(afterOlderRead!.previous_read) as { olderReads: number }).olderReads,
        ).toBe(1);
      });

      const delayed = await sweepRaw(
        "us",
        base + 1500,
        true,
        [delayedB],
        beforePriceCommit(concurrentOlderRead),
        701,
      );
      expect(concurrentOlderRead).toHaveBeenCalledOnce();
      expect(delayed).toMatchObject({ storeCalls: 1, changes: 0, priceRowsWritten: 0 });
      expect(await bPriceAndAlerts()).toEqual({ links: {}, price: 2999, alerts: [] });
    });

    it("ignores private and affiliate US eShop checks in confirmations and retention", async () => {
      const base = Date.now() - 2 * HOUR;
      await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
      await env.DB.prepare(
        `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, confirmed, api_sellable, source_route)
         VALUES
           ('eshop', 'us', 'eshop:all:us:700-5000', ?1, ?1, 'priv', ?2, 0, 'store_api'),
           ('eshop', 'us', 'eshop:all:us:702-5000', ?1, ?1, 'aff', ?2, 1, 'affiliate_feed')`,
      )
        .bind(base + 2000, JSON.stringify({ [b]: base + 2000 }))
        .run();

      // Neither private nor affiliate check may block a public sweep at base + 1500.
      const pub = await sweepRaw("us", base + 1500, true, [delayedB], env.DB, 701);
      expect(pub).toMatchObject({ changes: 1 });
      expect(await eshopLinks()).toEqual({ [b]: "1" });

      // Advancing page 700 with a public read must not retain the prior private check's confirmations.
      await sweepRaw("us", base + 3000, true, [hitA], env.DB, 700);
      const retained = await env.DB.prepare(
        "SELECT count(*) AS count FROM reseller_link_confirmed WHERE provider = 'eshop:us'",
      ).first<number>("count");
      expect(retained).toBe(0);
    });

    it("keeps price_check.omitted_confirmed populated and pruned to STALE_AFTER_MS on US deals advances", async () => {
      const base = Date.now() - 200 * HOUR;
      await sweepRaw("us", base + 1000, false, [hitA], env.DB, 700);
      await sweepRaw("us", base + 2000, false, [hitB], env.DB, 700);

      const omittedAfterDisplace = await env.DB.prepare(
        "SELECT omitted_confirmed FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:deals:us:700-*'",
      ).first<string>("omitted_confirmed");
      expect(JSON.parse(omittedAfterDisplace!)).toEqual({ [a]: base + 1000 });
      const retainedAfterDisplace = await env.DB.prepare(
        "SELECT products FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND confirmed_at = ?",
      )
        .bind(base + 1000)
        .first<string>("products");
      expect(JSON.parse(retainedAfterDisplace!)).toEqual({ [a]: base + 1000 });

      // Advance past STALE_AFTER_MS from base + 1000, still within STALE_AFTER_MS of base + 2000.
      await sweepRaw("us", base + 72 * HOUR + 1001, false, [hitC], env.DB, 700);
      const omittedAfterPrune = await env.DB.prepare(
        "SELECT omitted_confirmed FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:deals:us:700-*'",
      ).first<string>("omitted_confirmed");
      expect(JSON.parse(omittedAfterPrune!)).toEqual({ [b]: base + 2000 });
      const { results: retainedAfterPrune } = await env.DB.prepare(
        "SELECT confirmed_at, products FROM reseller_link_confirmed WHERE provider = 'eshop:us' ORDER BY confirmed_at",
      ).all<{ confirmed_at: number; products: string }>();
      expect(retainedAfterPrune).toEqual([
        { confirmed_at: base + 2000, products: JSON.stringify({ [b]: base + 2000 }) },
      ]);

      // Same-body advance past STALE_AFTER_MS from base + 2000 prunes omitted_confirmed to {}.
      await sweepRaw("us", base + 145 * HOUR, false, [hitC], env.DB, 700);
      const omittedAfterExpiry = await env.DB.prepare(
        "SELECT omitted_confirmed FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:deals:us:700-*'",
      ).first<string>("omitted_confirmed");
      expect(JSON.parse(omittedAfterExpiry!)).toEqual({});
    });

    it("keeps public price reads and US planning bounded after olderReadSql on 1,000-product checks", async () => {
      const now = Date.now();
      const usProducts = Array.from({ length: 1000 }, (_, i) =>
        hit(nsuid(6000 + i), `US Harbor ${i}`, 19.99),
      );
      const gbOffers: Offer[] = Array.from({ length: 1000 }, (_, i) => ({
        productId: nsuid(7000 + i),
        status: "priced",
        currency: "GBP",
        initialMinor: 1999,
        finalMinor: 1999,
        discountPercent: 0,
      }));

      // Trigger olderReadSql (olderReads >= 1) on both US and non-US (gb) 1,000-product checks,
      // then advance both forward so olderReads persists in previous_read.
      await sweepRaw("us", now - 4000, true, usProducts, env.DB, 700);
      await sweepRaw("us", now - 2000, true, usProducts.slice(0, 999), env.DB, 700);
      await sweepRaw("us", now - 3000, true, usProducts, env.DB, 700);
      await sweepRaw("us", now - 1000, true, usProducts.slice(0, 999), env.DB, 700);

      for (const [at, list, hash] of [
        [now - 4000, gbOffers, "gb-1000-a"],
        [now - 2000, gbOffers.slice(0, 999), "gb-999-a"],
        [now - 3000, gbOffers, "gb-1000-b"],
        [now - 1000, gbOffers.slice(0, 999), "gb-999-b"],
      ] as const) {
        await applyOffers(listingEnv, eshopAdapter, {
          region: "gb",
          checkKey: "eshop:gb:0",
          offers: list,
          unconfirmedIds: [],
          rawResponses: [],
          bodyHash: hash,
          fetchedAt: at,
        });
      }

      const { results: checks } = await env.DB.prepare(
        "SELECT region, previous_read FROM price_check WHERE store = 'eshop' ORDER BY region",
      ).all<{ region: string; previous_read: string }>();
      expect(checks.map((row) => row.region)).toEqual(["gb", "us"]);
      for (const row of checks) {
        const prev = JSON.parse(row.previous_read) as {
          olderReads: number;
          olderDrained?: number;
        };
        expect(prev.olderReads).toBe(1);
        if (row.region === "us") expect(prev.olderDrained).toBe(1);
      }

      const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
      const runList = async (region: string, after?: string) => {
        const counter = countD1Usage(env.DB);
        const query = after ? `&after=${after}` : "";
        const url = new URL(
          `https://read-budget-${region}-${after ?? "start"}.test/v1/prices/eshop?region=${region}&limit=100${query}`,
        );
        const response = await priceHandlers.list({
          request: new Request(url),
          env,
          db: counter.db,
          ctx,
          url,
          params: { store: "eshop" },
          requestId: `list-${region}`,
        });
        expect(response.status).toBe(200);
        return {
          body: await response.json<{ items: { productId: string; checkedAt: string }[] }>(),
          usage: counter.usage(),
        };
      };
      const runProduct = async (region: string, productId: string) => {
        const counter = countD1Usage(env.DB);
        const url = new URL(
          `https://read-budget-${region}-${productId}.test/v1/prices/eshop/${productId}?region=${region}`,
        );
        const response = await priceHandlers.product({
          request: new Request(url),
          env,
          db: counter.db,
          ctx,
          url,
          params: { store: "eshop", productId },
          requestId: `product-${region}-${productId}`,
        });
        expect(response.status).toBe(200);
        return {
          body: await response.json<{ prices: { region: string; checkedAt: string }[] }>(),
          usage: counter.usage(),
        };
      };

      const usList = await runList("us");
      const gbList = await runList("gb", nsuid(6999));
      const usProduct = await runProduct("us", usProducts[999].nsuid);
      const gbProduct = await runProduct("gb", gbOffers[0].productId);

      // The displaced 1,000th US product still serves its olderReadSql confirmation via reseller_link_confirmed.
      expect(usList.body.items).toHaveLength(100);
      expect(gbList.body.items).toHaveLength(100);
      expect(usProduct.body.prices[0].checkedAt).toBe(new Date(now - 3000).toISOString());
      expect(gbProduct.body.prices[0].checkedAt).toBe(new Date(now - 1000).toISOString());

      // Zero json_each expansion on read.ts paths: stay strictly well below 1,000 rows read.
      expect(usList.usage.d1_rows_read).toBeLessThan(500);
      expect(gbList.usage.d1_rows_read).toBeLessThan(500);
      expect(usProduct.usage.d1_rows_read).toBeLessThan(100);
      expect(gbProduct.usage.d1_rows_read).toBeLessThan(100);

      // planUsEshopConfirmations expands only confirmed + displaced reseller_link_confirmed (not previous_read.confirmed).
      const planCounter = countD1Usage(env.DB);
      const planned = await planUsEshopConfirmations(
        planCounter.db,
        now - 3500,
        [usProducts[0].nsuid, usProducts[999].nsuid],
        "eshop_links_stale",
      );
      expect(planned.full).toEqual(new Set([usProducts[0].nsuid, usProducts[999].nsuid]));
      expect(planCounter.usage().d1_rows_read).toBeLessThan(1300);
    });

    it("drains a pre-deploy undrained olderReadSql row on a same-body forward advance past DAY_MS", async () => {
      const base = Date.now() - 30 * HOUR;
      await watchLantern(base, "pre-deploy-same-body-drain");

      await sweepRaw("us", base + 1000, true, [hitA, hitB], env.DB, 700);
      await sweepRaw("us", base + 3000, true, [hitA], env.DB, 700);
      await sweepRaw("us", base + 2000, true, [hitA, hitB], env.DB, 700);

      // Simulate a pre-deploy (older Worker) olderReadSql row: olderReads = 1, no olderDrained,
      // and nothing retained in reseller_link_confirmed.
      await env.DB.prepare("DELETE FROM reseller_link_confirmed WHERE provider = 'eshop:us'").run();
      await env.DB.prepare(
        `UPDATE price_check
         SET previous_read = json_remove(previous_read, '$.olderDrained')
         WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'`,
      ).run();

      // Advance at t = 2000 + 25h (past DAY_MS, within STALE_AFTER_MS) with the EXACT same body [hitA].
      await sweepRaw("us", base + 2000 + 25 * HOUR, true, [hitA], env.DB, 700);

      const checkAfterAdvance = await env.DB.prepare(
        "SELECT previous_read FROM price_check WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'",
      ).first<string>("previous_read");
      const prevAfterAdvance = JSON.parse(checkAfterAdvance!) as {
        confirmed: Record<string, number>;
        olderDrained?: number;
      };
      expect(prevAfterAdvance.confirmed[b]).toBeUndefined();
      expect(prevAfterAdvance.olderDrained).toBe(1);

      const drained = await env.DB.prepare(
        "SELECT products FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND first_id GLOB 'eshop:all:us:700-*'",
      ).first<string>("products");
      expect(JSON.parse(drained!)).toEqual({ [b]: base + 2000 });

      const delayed = await sweepRaw("us", base + 1500, true, [delayedB], env.DB, 701);
      expect(delayed).toMatchObject({ changes: 0, priceRowsWritten: 0 });
      expect(await bPriceAndAlerts()).toEqual({ links: {}, price: 2999, alerts: [] });
    });

    it.each([
      ["same-body", false],
      ["changed-body", true],
    ])(
      "drains a pre-deploy undrained olderReadSql row on a %s advance when the displaced product is refused",
      async (mode, changedBody) => {
        const base = Date.now() - 30 * HOUR;
        await watchLantern(base, `pre-deploy-refused-${mode}`);
        const refusedB = hit(b, "Unknown", 29.99, 0);

        await sweepRaw("us", base + 1000, true, [hitA], env.DB, 700);
        await sweepRaw("us", base + 3000, true, [hitA, refusedB], env.DB, 700);
        await sweepRaw("us", base + 2000, true, [hitA, hitB], env.DB, 700);

        // Simulate a pre-deploy (#591) olderReadSql row: B: base+2000 is only in previous_read.confirmed,
        // absent from price_check.confirmed, with no olderDrained flag and nothing in reseller_link_confirmed.
        await env.DB.prepare(
          "DELETE FROM reseller_link_confirmed WHERE provider = 'eshop:us'",
        ).run();
        await env.DB.prepare(
          `UPDATE price_check
           SET previous_read = json_remove(previous_read, '$.olderDrained')
           WHERE store = 'eshop' AND region = 'us' AND check_key GLOB 'eshop:all:us:700-*'`,
        ).run();

        const nextHits = changedBody ? [hitA, hitC, refusedB] : [hitA, refusedB];
        await sweepRaw("us", base + 2000 + 25 * HOUR, true, nextHits, env.DB, 700);

        const drained = await env.DB.prepare(
          "SELECT products FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND first_id GLOB 'eshop:all:us:700-*'",
        ).first<string>("products");
        expect(drained).not.toBeNull();
        expect(JSON.parse(drained!)).toMatchObject({ [b]: base + 2000 });

        const delayed = await sweepRaw("us", base + 1500, true, [delayedB], env.DB, 701);
        expect(delayed).toMatchObject({ changes: 0, priceRowsWritten: 0 });
        expect(await bPriceAndAlerts()).toEqual({ links: {}, price: 2999, alerts: [] });
      },
    );
  });

  it("cannot publish an unmatched price under a link inserted after planning", async () => {
    await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
    const now = Date.now();
    const id = nsuid(987);
    const old = { ...hits[1], nsuid: id };
    const newer = [
      {
        ...old,
        title: "Unknown",
        eshopDetails: { ...old.eshopDetails, regularPrice: 29.99 },
      },
    ];
    const inject = vi.fn(async () => {
      await sweepRaw("us", now - 1000, true, [old], env.DB, 701);
      expect(await eshopLinks()).toEqual({ [id]: "1" });
    });
    await sweepRaw("us", now, true, newer, beforePriceCommit(inject));
    expect(inject).toHaveBeenCalledOnce();
    expect(await eshopLinks()).toEqual({});
    const { key } = await createAccount({ plan: "pro" });
    const response = await call(`/v1/games/${await game("1")}/prices?region=us`, {
      key,
      origin: "https://unmatched-race.test",
    });
    expect(response.status).toBe(200);
    const { data } = await response.json<{ data: { offers: unknown[] } }>();
    expect(data.offers).toEqual([]);

    const history = () =>
      env.DB.prepare(
        "SELECT observed_at, final_minor FROM game_price_snapshot WHERE store = 'eshop' AND product_id = ? AND region = 'us' ORDER BY observed_at",
      )
        .bind(id)
        .all();
    const alerts = () =>
      env.DB.prepare(
        "SELECT COUNT(*) AS count FROM price_alert_drops WHERE store = 'eshop' AND product_id = ?",
      )
        .bind(id)
        .first("count");
    const observations = [
      { observed_at: now - 1000, final_minor: 1999 },
      { observed_at: now, final_minor: 2999 },
    ];
    expect((await history()).results).toEqual(observations);
    expect(await alerts()).toBe(0);
    expect(await sweepRaw("us", now, true, newer)).toMatchObject({ changes: 0 });
    expect(await eshopLinks()).toEqual({});
    expect((await history()).results).toEqual(observations);
    expect(await alerts()).toBe(0);
  });

  it.each([false, true])(
    "guards a prior same-title refusal during price commit (retry conflict: %s)",
    async (retryConflict) => {
      await importIgdbGames(env.DB, [
        igdb("1", "Silver Harbor", [SWITCH]),
        igdb("2", "Ruby Harbor", [SWITCH]),
        igdb("3", "Indigo Harbor", [SWITCH]),
      ]);
      const now = Date.now();
      const refused = nsuid(retryConflict ? 993 : 990);
      const second = nsuid(991);
      await linkEshopProducts(
        env.DB,
        [offer(refused, "Silver Harbor"), offer(nsuid(retryConflict ? 994 : 992), "Silver Harbor")],
        now - 3000,
      );
      await importIgdbGames(env.DB, [igdb("1", "Silver Harbor", [])]);
      expect(await eshopLinks()).toEqual({});
      const target = await game("2");
      const { key, keyId } = await createAccount({ plan: "pro" });
      await env.DB.prepare(`INSERT INTO price_alerts
      (id,key_id,endpoint,signing_secret,challenge,game_id,store,region,currency,target_minor,created_at,verified_at)
      VALUES (?,?,'https://sink.test/price','test','test',?,'eshop','us','USD',1500,?4,?4)`)
        .bind(`refusal-${retryConflict}`, keyId, target, now - 5000)
        .run();
      const newer = [hit(refused, "Silver Harbor", 7.99)];
      if (retryConflict) newer.push(hit(second, "Unknown Indigo", 9.99));
      const batchSql = new WeakMap<D1PreparedStatement, string>();
      let attempts = 0;
      const racingDb = {
        prepare(sql: string) {
          const statement = env.DB.prepare(sql);
          const bind = statement.bind.bind(statement);
          statement.bind = (...values: unknown[]) => {
            const bound = bind(...values);
            batchSql.set(bound, sql);
            return bound;
          };
          return statement;
        },
        async batch(statements: D1PreparedStatement[]) {
          if (
            statements.some((statement) =>
              batchSql.get(statement)?.includes("INSERT INTO game_price_snapshot"),
            )
          ) {
            attempts += 1;
            if (retryConflict && attempts === 1) {
              await sweepRaw(
                "us",
                now - 2000,
                true,
                [hit(second, "Indigo Harbor", 19.99)],
                env.DB,
                701,
              );
            }
            if (attempts === (retryConflict ? 2 : 1)) {
              await sweepRaw(
                "us",
                now - 1000,
                true,
                [hit(refused, "Ruby Harbor", 19.99)],
                env.DB,
                702,
              );
              expect((await eshopLinks())[refused]).toBe("2");
            }
          }
          return env.DB.batch(statements);
        },
      } as D1Database;
      const sweep = sweepRaw("us", now, true, newer, racingDb);
      const history = () =>
        env.DB.prepare(`SELECT observed_at, final_minor FROM game_price_snapshot
      WHERE store = 'eshop' AND product_id = ? ORDER BY observed_at`)
          .bind(refused)
          .all();
      const older = { observed_at: now - 1000, final_minor: 1999 };
      const alertCount = () =>
        env.DB.prepare(`SELECT count(*) AS count FROM price_alert_drops
      WHERE store = 'eshop' AND product_id = ?`)
          .bind(refused)
          .first("count");
      if (retryConflict) {
        await expect(sweep).rejects.toThrow("eshop_links_stale");
        expect((await history()).results).toEqual([older]);
        expect(await alertCount()).toBe(0);
        await sweepRaw("us", now, true, newer);
      } else await sweep;
      expect(attempts).toBe(2);
      expect(await eshopLinks()).toEqual({});
      expect((await history()).results).toEqual([older, { observed_at: now, final_minor: 799 }]);
      expect(await alertCount()).toBe(0);
      const response = await call(`/v1/games/${target}/prices?region=us`, {
        key,
        origin: `https://refusal-${retryConflict}.test`,
      });
      expect(response.status).toBe(200);
      expect((await response.json<{ data: { offers: unknown[] } }>()).data.offers).toEqual([]);
      expect(await sweepRaw("us", now, true, newer)).toMatchObject({ changes: 0 });
      expect(await alertCount()).toBe(0);
    },
  );

  it.each([false, true])(
    "replans a matched title when a different link appears (judged: %s)",
    async (judged) => {
      await importIgdbGames(env.DB, [
        igdb("1", "Silver Cove", [SWITCH]),
        igdb("2", "Ruby Cove", [SWITCH]),
      ]);
      const id = nsuid(judged ? 996 : 995);
      const now = Date.now();
      const sqlOf = new WeakMap<D1PreparedStatement, string>();
      let attempts = 0;
      const db = {
        prepare(sql: string) {
          const stmt = env.DB.prepare(sql);
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values: unknown[]) => {
            const bound = bind(...values);
            sqlOf.set(bound, sql);
            return bound;
          };
          return stmt;
        },
        async batch(statements: D1PreparedStatement[]) {
          if (
            statements.some((stmt) =>
              sqlOf.get(stmt)?.includes("INSERT INTO game_price_snapshot"),
            ) &&
            ++attempts === 1
          ) {
            await importIgdbGames(env.DB, [igdb("1", "Silver Cove", [])]);
            if (judged)
              await sweepRaw("us", now - 1000, true, [hit(id, "Ruby Cove", 19.99)], env.DB, 702);
            else await importIgdbGames(env.DB, [igdb("2", "Ruby Cove", [SWITCH], [id])]);
            expect(await eshopLinks()).toEqual({ [id]: "2" });
          }
          return env.DB.batch(statements);
        },
      } as D1Database;
      await sweepRaw("us", now, true, [hit(id, "Silver Cove", 7.99)], db);
      expect(attempts).toBe(2);
      // The title no longer has a platform match. An authoritative IGDB claim still wins.
      expect(await eshopLinks()).toEqual(judged ? {} : { [id]: "2" });
    },
  );

  it("does not publish a unique title match after a catalog import makes it ambiguous", async () => {
    const title = "Woven Orchard";
    await importIgdbGames(env.DB, [igdb("1", title, [SWITCH])]);
    const id = nsuid(997);
    const now = Date.now();
    const sqlOf = new WeakMap<D1PreparedStatement, string>();
    let attempts = 0;
    const db = {
      prepare(sql: string) {
        const stmt = env.DB.prepare(sql);
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          sqlOf.set(bound, sql);
          return bound;
        };
        return stmt;
      },
      async batch(statements: D1PreparedStatement[]) {
        if (
          statements.some((stmt) => sqlOf.get(stmt)?.includes("INSERT INTO game_price_snapshot")) &&
          ++attempts === 1
        ) {
          await importIgdbGames(env.DB, [igdb("2", title, [SWITCH])]);
        }
        return env.DB.batch(statements);
      },
    } as D1Database;
    await sweepRaw("us", now, true, [hit(id, title, 7.99)], db);
    expect(await eshopLinks()).toEqual({});
    expect(attempts).toBe(2);
    const rows = await env.DB.prepare(`SELECT final_minor FROM game_price_snapshot
      WHERE store = 'eshop' AND product_id = ?`)
      .bind(id)
      .all();
    expect(rows.results).toEqual([{ final_minor: 799 }]);
    expect(await sweepRaw("us", now, true, [hit(id, title, 7.99)])).toMatchObject({ changes: 0 });
  });

  it("does not attach a newer unmatched product's price to an older title", async () => {
    await importIgdbGames(env.DB, [
      igdb("1", "Lantern Keep", [SWITCH]),
      igdb("2", "Pine Moss", [SWITCH]),
    ]);
    await sweep("us", t0 + 1, true, [{ ...hits[1], title: "Unknown" }, hits[4]]);
    await sweep("us", t0, true, [hits[1], { ...hits[4], title: "Unknown" }]);
    expect(await eshopLinks()).toEqual({ [P.sameName]: "2" });
  });

  it.each([
    { scope: "all", timing: "before planning", offset: 1 },
    { scope: "all", timing: "before commit", offset: 1 },
    { scope: "deals", timing: "before commit", offset: 1 },
    { scope: "all", timing: "in the same millisecond", offset: 0 },
  ])("holds a price confirmed by a US $scope slice $timing", async ({ scope, timing, offset }) => {
    await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
    const gameId = await game("1");
    const now = Date.now() - HOUR;
    const { key, keyId } = await createAccount({ plan: "pro" });
    await watchPrice(keyId, gameId, now);
    const unmatched = hit(P.title, "Unknown", 39.99, 29.99);
    await sweep("us", now, true, [unmatched]);
    const confirm = async () => {
      const newer = await sweepRaw(
        "us",
        now + 1 + offset,
        scope === "all",
        [unmatched],
        env.DB,
        100,
      );
      expect(newer).toMatchObject({ storeCalls: 1, productsChecked: 1, changes: 0, rejected: 0 });
    };
    const duringCommit = timing === "before commit";
    if (!duringCommit) await confirm();
    const delayed = await sweepRaw(
      "us",
      now + 1,
      true,
      [hits[1]],
      duringCommit ? interleaveSweep(confirm) : env.DB,
    );
    const step = `${scope}-${timing.replaceAll(" ", "-")}`;
    expect(await freshOffers(gameId, key, `after-confirmation-${step}`)).toEqual([]);
    expect(await history(key, `after-confirmation-${step}`)).toEqual([2999]);
    expect(delayed).toMatchObject({ storeCalls: 1, productsChecked: 1, changes: 0, rejected: 0 });
    expect(alertQueue.send).not.toHaveBeenCalled();

    await sweep("us", now + 3, true, [{ ...unmatched, title: hits[1].title }]);
    expect(await freshOffers(gameId, key, `after-fresh-title-${step}`)).toMatchObject([
      { productId: P.title, price: { finalMinor: 2999 } },
    ]);
  });

  it.each([29.99, 19.99])(
    "blocks a delayed $%s full sweep after a deals slice omits the confirmed product",
    async (delayedPrice) => {
      await importIgdbGames(env.DB, [igdb("1", "Lantern Keep", [SWITCH])]);
      const gameId = await game("1");
      const now = Date.now() - HOUR;
      const { key, keyId } = await createAccount({ plan: "pro" });
      await watchPrice(keyId, gameId, now);
      const unmatched = hit(P.title, "Unknown", 39.99, 29.99);
      await sweep("us", now, true, [unmatched]);

      const db = interleaveSweep(async () => {
        const confirmed = await sweepRaw("us", now + 2, false, [unmatched], env.DB, 100);
        expect(confirmed).toMatchObject({ productsChecked: 1, priceRowsWritten: 0, rejected: 0 });
        const omission = await sweepRaw(
          "us",
          now + 4,
          false,
          [hit(P.sameName, "Pine Moss", 39.99, 34.99)],
          env.DB,
          100,
        );
        expect(omission).toMatchObject({ productsChecked: 1, changes: 1, rejected: 0 });
        expect(await eshopLinks()).toEqual({});
      });
      const delayed = hit(P.title, "Lantern Keep", 39.99, delayedPrice);
      const outcome = await sweepRaw("us", now + 1, true, [delayed], db);
      const step = `after-deals-omission-${Math.round(delayedPrice * 100)}`;
      expect.soft(await freshOffers(gameId, key, step)).toEqual([]);
      expect.soft(await history(key, step)).toEqual([2999]);
      expect.soft(outcome).toMatchObject({ productsChecked: 1, priceRowsWritten: 0, rejected: 0 });
      expect.soft(alertQueue.send).not.toHaveBeenCalled();

      // The omission did not re-confirm the product at now + 4.
      await sweep("us", now + 3, true, [{ ...unmatched, title: "Lantern Keep" }]);
      expect(await freshOffers(gameId, key, `${step}-fresh-title`)).toMatchObject([
        { productId: P.title, price: { finalMinor: 2999 } },
      ]);
    },
  );

  it.each(["unmatched", "filtered", "mixed"])(
    "rechecks a new link before publishing prices on a page with %s titles",
    async (page) => {
      await importIgdbGames(env.DB, [
        igdb("1", "Lantern Keep", [SWITCH]),
        igdb("2", "Pine Moss", [SWITCH]),
      ]);
      const gameId = await game("1");
      const now = Date.now() - HOUR;
      const { key, keyId } = await createAccount({ plan: "pro" });
      await watchPrice(keyId, gameId, now);
      if (page === "mixed") await sweep("us", now, true, [hits[4]]);
      if (page === "filtered") {
        const unmatched = [{ ...hits[4], title: "Unknown" }];
        await sweep("us", now, true, unmatched);
        await sweepRaw("us", now + 3, true, unmatched, env.DB, 200);
      }
      const newer = [hit(P.title, "Unknown", 29.99), ...(page === "unmatched" ? [] : [hits[4]])];
      const db = interleaveSweep(async () => {
        await sweep("us", now + 1, true, [hits[1]]);
        expect((await eshopLinks())[P.title]).toBe("1");
      });
      await sweepRaw("us", now + 2, true, newer, db, 100);

      for (const step of ["after-commit", "after-replay"]) {
        expect(await freshOffers(gameId, key, `${page}-${step}`)).toEqual([]);
        expect(await history(key, `${page}-${step}`)).toEqual([2999, 1999]);
        expect(await eshopLinks()).toEqual(page === "mixed" ? { [P.sameName]: "2" } : {});
        expect(alertQueue.send).not.toHaveBeenCalled();
        expect(alertQueue.sendBatch).not.toHaveBeenCalled();
        if (step === "after-commit") await sweepRaw("us", now + 2, true, newer, env.DB, 100);
      }
    },
  );

  it("shows a shopper the eShop price, and keeps it through every kind of refresh", async () => {
    vi.spyOn(IgdbClient.prototype, "waitForNextRequest").mockResolvedValue();
    const now = Date.now();
    genre = "Adventure";
    conflict = false;
    await refresh();
    await sweep("ca", now - HOUR);
    await sweep("us", now - HOUR, false);
    expect(await eshopLinks()).toEqual({ [P.listedByIgdb]: "990001" });

    await sweep("us", now);
    const links = {
      [P.listedByIgdb]: "990001",
      [P.title]: "990002",
      [P.titleDeluxe]: "990003",
      [P.switch2]: "990002",
      [P.sameName]: "990005",
    };
    const steps: Record<string, unknown> = { "after the sweep": await eshopLinks() };
    await refresh();
    steps["unchanged page"] = await eshopLinks();
    await importIgdbGames(
      env.DB,
      [igdb("990002", "Lantern Keep", [SWITCH, SWITCH2], [], ["Puzzle"])],
      {},
      { observedAt: Date.now(), metadataOnly: true },
    );
    steps["daily dump"] = await eshopLinks();
    await env.DB.prepare("DELETE FROM catalog_page_hashes WHERE source = 'igdb'").run();
    await refresh();
    steps["after the dump cleared the hashes"] = await eshopLinks();
    genre = "Puzzle";
    await refresh();
    steps["genre changed"] = await eshopLinks();
    conflict = true;
    await refresh();
    await refresh();
    steps["page with a conflict"] = await eshopLinks();
    expect(steps).toEqual(Object.fromEntries(Object.keys(steps).map((step) => [step, links])));

    const { key } = await createAccount({ plan: "pro" });
    for (const [region, currency] of [
      ["us", "USD"],
      ["ca", "CAD"],
    ]) {
      const response = await call(`/v1/games/${await game("990003")}/prices?region=${region}`, {
        key,
      });
      const { data } = await response.json<{
        data: { offers: { store: string; productId: string; price: object }[] };
      }>();
      expect(data.offers).toMatchObject([
        { store: "eshop", productId: P.titleDeluxe, price: { finalMinor: 2999, currency } },
      ]);
    }
  });

  describe("a US product whose price is refused", () => {
    // Prices older than 72 hours are not shown, and each test needs its own read times.
    let now = Date.now() - 48 * HOUR;
    const [one, two] = [nsuid(21), nsuid(22)];
    const paid = (id: string, price: number, title = "Minefield") => hit(id, title, price);
    /** A sale to zero that the store does not confirm. */
    const refused = (id: string, title = "Minefield") => hit(id, title, 19.99, 0);
    /** Enough readable games that one refused price does not pause the store. */
    const rest = Array.from({ length: 10 }, (_, i) => paid(nsuid(30 + i), 9.99, `Filler ${i}`));
    /** Pages that start at different prices are different pages of a sweep. */
    const page = async (at: number, products: typeof hits, lo = 700) => {
      const { result } = await sweepRaw("us", at, true, [...products, ...rest], env.DB, lo);
      expect(result).not.toBe("blocked");
    };
    let reads = 0;
    const shown = async (id: string) => {
      const { key } = await createAccount({ plan: "pro" });
      const origin = `https://refused-${(reads += 1)}.test`;
      const response = await call(`/v1/games/${await game(id)}/prices?region=us`, { key, origin });
      const { data } = await response.json<{
        data: { offers: { productId: string; price: { finalMinor: number } | null }[] };
      }>();
      return Object.fromEntries(
        data.offers.map(({ productId, price }) => [productId, price?.finalMinor]),
      );
    };
    beforeEach(async () => {
      now += HOUR;
      await importIgdbGames(env.DB, [
        igdb("1", "Minefield", [SWITCH, PC]),
        igdb("2", "Gecko Garden", [SWITCH, SWITCH2]),
      ]);
    });

    it.each([
      ["an unconfirmed zero, listed first", [refused(one), paid(two, 4.99)]],
      ["an unconfirmed zero, listed last", [paid(two, 4.99), refused(one)]],
      ["a negative sale price", [hit(one, "Minefield", 19.99, -5), paid(two, 4.99)]],
      ["a negative price", [paid(one, -19.99), paid(two, 4.99)]],
      ["a price with too many digits", [paid(one, 19.999), paid(two, 4.99)]],
    ])("does not give the game its twin's price next to %s", async (_, twins) => {
      for (const at of [now, now + 1]) {
        await page(at, twins);
        expect(await eshopLinks()).toEqual({});
        expect(await shown("1")).toEqual({});
      }
    });

    it.each([
      ["before", [refused(one), paid(two, 4.99)], [0, 1]],
      ["after", [paid(two, 4.99), refused(one)], [0, 1]],
      ["before, from a later read", [refused(one), paid(two, 4.99)], [1, 0]],
      ["after, from an earlier read", [paid(two, 4.99), refused(one)], [1, 0]],
    ])("finds the twin on a page that arrives %s", async (_, [first, second], [early, late]) => {
      await page(now + early, [first], 700);
      await page(now + late, [second], 100);
      expect(await eshopLinks()).toEqual({});
      expect(await shown("1")).toEqual({});
    });

    it("finds the twin when both pages arrive at once", async () => {
      await Promise.all([page(now, [refused(one)], 700), page(now + 1, [paid(two, 4.99)], 100)]);
      expect(await eshopLinks()).toEqual({});
    });

    it("keeps a deleted link out of a late page but accepts the product the newer US page refused", async () => {
      await page(now, [paid(one, 29.99), paid(two, 29.99, "Unknown")], 701);
      expect(await eshopLinks()).toEqual({ [one]: "1" });
      await page(now + 2, [paid(one, 29.99, "Unknown"), refused(two, "Unknown")], 701);
      expect(await eshopLinks()).toEqual({});
      await sweep("ca", now + 3, true, [paid(two, 29.99, "Unknown")]);

      // The US page retained two's earlier confirmation. Only one was confirmed at now + 2.
      await page(now + 1, [paid(one, 7.99), paid(two, 9.99)]);
      expect(await eshopLinks()).toEqual({ [two]: "1" });
      expect(await shown("1")).toEqual({ [two]: 999 });
    });

    it("counts on a page of nothing but refused zeros, which does not pause the store", async () => {
      const { result } = await sweepRaw("us", now, true, [refused(one)]);
      expect(result).toBe("unchanged");
      await page(now + 1, [paid(two, 4.99)], 100);
      expect(await eshopLinks()).toEqual({});
      expect(await shown("1")).toEqual({});
    });

    it("links it when a price arrives, and changes nothing until then", async () => {
      await page(now, [refused(one)]);
      const waiting = await stored();
      expect(waiting[0]).toEqual([]);
      expect(waiting[2].map((row) => row.external_id)).toEqual([one]);
      await page(now + 1, [refused(one)]);
      expect(await stored()).toEqual(waiting);

      await page(now + 2, [paid(one, 19.99)]);
      expect(await shown("1")).toEqual({ [one]: 1999 });
      expect((await stored())[2]).toEqual([]);
    });

    it("keeps its link and its last price until a twin appears", async () => {
      await page(now, [paid(one, 19.99)]);
      await page(now + 1, [refused(one)]);
      expect(await eshopLinks()).toEqual({ [one]: "1" });
      expect(await shown("1")).toEqual({ [one]: 1999 });
      await page(now + 2, [refused(one), paid(two, 4.99)]);
      expect(await shown("1")).toEqual({});
    });

    it("leaves the other product linked when the game is on both consoles", async () => {
      const other = paid(two, 4.99, "Gecko Garden");
      await page(now, [refused(one, "Gecko Garden"), other]);
      expect(await shown("2")).toEqual({ [two]: 499 });
      await page(now + 1, [paid(one, 19.99, "Gecko Garden"), other]);
      expect(await shown("2")).toEqual({ [one]: 1999, [two]: 499 });
    });

    it("keeps IGDB's link and counts it against a twin", async () => {
      await importIgdbGames(env.DB, [igdb("1", "Minefield", [SWITCH, PC], [one])]);
      await page(now, [refused(one), paid(two, 4.99)]);
      expect(await eshopLinks()).toEqual({ [one]: "1" });
      expect(await shown("1")).toEqual({});
      await page(now + 1, [paid(one, 19.99), paid(two, 4.99)]);
      await page(now + 2, [refused(one), paid(two, 4.99)]);
      expect(await shown("1")).toEqual({ [one]: 1999 });
    });

    describe("and IGDB links it", () => {
      const list = (id: string, products: string[] = [one]) =>
        importIgdbGames(env.DB, [igdb(id, "Minefield", [SWITCH, PC], products)]);
      const [high, low] = [700, 100];
      const merge = async (record: string, into: string) =>
        env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?")
          .bind(await game(into), await game(record))
          .run();

      it.each([
        ["an unconfirmed zero, its page first", refused(one), [high, low]],
        ["an unconfirmed zero, its page last", refused(one), [low, high]],
        ["a negative price, its page first", paid(one, -19.99), [high, low]],
        ["a negative price, its page last", paid(one, -19.99), [low, high]],
      ])("counts on the twin's page in every sweep after %s", async (_, first, order) => {
        await list("1");
        const pages = { [high]: [first], [low]: [paid(two, 4.99)] };
        const afterSweep: unknown[] = [];
        for (const sweep of [0, 1, 2]) {
          for (const [i, lo] of order.entries()) {
            await page(now + 10 * sweep + i, pages[lo], lo);
            // Before its own page is read once, nothing says that the US store sells it.
            if (sweep === 0 && i === 0) continue;
            expect(await eshopLinks()).toEqual({ [one]: "1" });
            expect(await shown("1")).toEqual({});
          }
          afterSweep.push(await stored());
        }
        expect(afterSweep[2]).toEqual(afterSweep[1]);
        await page(now + 40, [paid(one, 19.99)], high);
        await page(now + 41, [paid(two, 4.99)], low);
        expect(await shown("1")).toEqual({ [one]: 1999 });
      });

      it("counts against a twin that was linked while its own page was checked", async () => {
        await list("1");
        let state = "";
        const racing = {
          prepare: (sql: string) => {
            if (sql.includes("HAVING count(*) FILTER")) state = "checked";
            return env.DB.prepare(sql);
          },
          batch: async (statements: D1PreparedStatement[]) => {
            if (state === "checked") {
              state = "raced";
              await page(now + 1, [paid(two, 4.99)], low);
            }
            return env.DB.batch(statements);
          },
        } as D1Database;
        await sweepRaw("us", now, true, [refused(one), ...rest], racing, high);
        expect(state).toBe("raced");
        expect(await shown("1")).toEqual({});
      });

      it("counts once when a page lists it twice", async () => {
        await list("1");
        await page(now, [refused(one), refused(one)], high);
        expect((await stored())[2].map((row) => row.external_id)).toEqual([one]);
        await page(now + 1, [paid(two, 4.99)], low);
        expect(await shown("1")).toEqual({});
      });

      it("counts for the game that its record became part of", async () => {
        await importIgdbGames(env.DB, [igdb("3", "Mine Field", [SWITCH], [one])]);
        await page(now, [refused(one)], high);
        await merge("3", "1");
        await page(now + 1, [paid(two, 4.99)], low);
        expect(await shown("1")).toEqual({});
      });

      it("counts only for its new game after IGDB corrects the link", async () => {
        await list("1");
        await page(now, [refused(one)], high);
        await list("1", []);
        await importIgdbGames(env.DB, [igdb("2", "Gecko Garden", [SWITCH, SWITCH2], [one])]);
        await page(now + 1, [paid(two, 4.99)], low);
        expect(await shown("1")).toEqual({ [two]: 499 });
      });

      it("still counts for the game after IGDB withdraws the link from a merged record", async () => {
        const record = (products: string[]) =>
          importIgdbGames(env.DB, [igdb("3", "Mine Field", [SWITCH], products)]);
        await record([one]);
        await merge("3", "1");
        await page(now, [refused(one)], high);
        await record([]);
        await page(now + 1, [paid(two, 4.99)], low);
        expect(await eshopLinks()).toEqual({});
      });

      it("gets no review row when its US price is known", async () => {
        await list("1");
        await page(now, [paid(one, 19.99)], high);
        await page(now + 1, [refused(one)], high);
        expect((await stored())[2]).toEqual([]);
        await page(now + 2, [paid(two, 4.99)], low);
        expect(await shown("1")).toEqual({ [one]: 1999 });
      });
    });

    it("keeps its link when the linked record became part of the game", async () => {
      await importIgdbGames(env.DB, [igdb("3", "Mine Field", [SWITCH])]);
      await page(now, [paid(one, 19.99, "Mine Field")]);
      expect(await eshopLinks()).toEqual({ [one]: "3" });
      await env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?")
        .bind(await game("1"), await game("3"))
        .run();
      await page(now + 1, [refused(one)]);
      expect(await shown("1")).toEqual({ [one]: 1999 });
    });

    it("shows its last price under neither game after a new name", async () => {
      await page(now, [paid(one, 19.99)]);
      await page(now + 1, [refused(one, "Gecko Garden"), paid(two, 4.99)]);
      expect(await shown("1")).toEqual({ [two]: 499 });
      expect(await shown("2")).toEqual({});
      await page(now + 2, [paid(one, 14.99, "Gecko Garden"), paid(two, 4.99)]);
      expect(await shown("2")).toEqual({ [one]: 1499 });
    });

    it.each([
      ["first", [refused(one), paid(one, 19.99)]],
      ["last", [paid(one, 19.99), refused(one)]],
    ])("is one product when it is listed twice and refused %s", async (_, copies) => {
      await page(now, copies);
      expect(await shown("1")).toEqual({ [one]: 1999 });
      await page(now + 1, [copies[0]], 700);
      await page(now + 2, [copies[1]], 100);
      expect(await shown("1")).toEqual({ [one]: 1999 });
      expect((await stored())[2]).toEqual([]);
    });
  });
});
