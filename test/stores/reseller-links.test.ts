import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { titleSlug } from "../../src/catalog/model";
import { importStoreGames, resolveExternalGameId } from "../../src/catalog/repository";
import { publishCatalogLinks } from "../../src/catalog/listing-links";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import { slugUpsert } from "../../src/prices/slugstore";
import {
  linkResellerPage,
  readSlugRedirects,
  SLUG_READ_BUDGET_MS,
  SLUG_READS_PER_PAGE,
  type SlugFetcher,
} from "../../src/prices/slugs";
import type { PriceListingMessage, PriceSlugsMessage } from "../../src/prices/types";
import { gmgAdapter } from "../../src/stores/gmg/adapter";
import { GMG_REGIONS, gmgSliceEntry } from "../../src/stores/gmg/plan";
import { parseGmgSlice } from "../../src/stores/gmg/parse";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { parseTwoGameShard } from "../../src/stores/twogame/parse";
import { twoGameShardEntry } from "../../src/stores/twogame/plan";
import { gamesplanetAdapter } from "../../src/stores/gamesplanet/adapter";
import { parseGamesplanetFeed } from "../../src/stores/gamesplanet/parse";
import { GAMESPLANET_REGIONS } from "../../src/stores/gamesplanet/plan";
import { indieGalaAdapter } from "../../src/stores/indiegala/adapter";
import { parseIndieGalaPage } from "../../src/stores/indiegala/parse";
import { INDIEGALA_REGIONS, indieGalaFeedEntry } from "../../src/stores/indiegala/plan";
import gmgSlice from "../fixtures/gmg/algolia-us-58000-60000.json";
import current from "../fixtures/twogame/current.json";
import fullShard from "../fixtures/twogame/en-us-shard34-full.json";

const t0 = Date.parse("2026-12-03T12:00:00Z");
const longTitle = "The Chronicles of an Uncommonly Long Adventure Across the Seven Frozen Kingdoms";
// A title whose slug is exactly 72 characters: its soundtrack's cut slug is the same.
const edgeTitle = `Seventy Two ${"x".repeat(60)}`;
const steam = async (id: string) => (await resolveExternalGameId(env.DB, "steam", id))!;
const gog = async (id: string) => (await resolveExternalGameId(env.DB, "gog", id))!;

function links(provider: string) {
  return env.DB.prepare(
    "SELECT external_id, game_id FROM game_external_ids WHERE provider = ? ORDER BY external_id",
  )
    .bind(provider)
    .all<{ external_id: string; game_id: string }>()
    .then((rows) => Object.fromEntries(rows.results.map((row) => [row.external_id, row.game_id])));
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await importStoreGames(env.DB, "steam", [
    { external_id: "4231820", name: "Castlevania: Belmont’s Curse" },
    { external_id: "3751260", name: "The Blood of Dawnwalker" },
    { external_id: "9000001", name: longTitle },
    { external_id: "9000002", name: `${longTitle} Original Soundtrack` },
    // Only the soundtrack: the catalog has no record of the game itself.
    { external_id: "9000003", name: `${edgeTitle} Original Soundtrack` },
  ]);
  await importStoreGames(env.DB, "gog", [{ external_id: "1207666", name: "Absolum" }]);
});

beforeEach(async () => {
  await env.DB.batch(
    [
      "DELETE FROM game_external_ids WHERE provider IN ('gmg', '2game', 'gamesplanet', 'indiegala')",
      "DELETE FROM reseller_link_judged",
      "DELETE FROM store_product_slug",
      "DELETE FROM store_product_slug_gone",
      "DELETE FROM job_lease",
      "DELETE FROM price_check",
    ].map((sql) => env.DB.prepare(sql)),
  );
});

describe("reseller catalog links", () => {
  it("links by Steam app id or title, writes nothing when unchanged, and drops a link that no longer matches", async () => {
    const first = await linkResellerProducts(
      env.DB,
      "gmg",
      [
        { productId: "castlevania-belmonts-curse-pc", steamAppId: "4231820" },
        { productId: "absolum-pc", title: "Absolum" },
        { productId: "unknown-pc", title: "Nothing Like It" },
      ],
      t0,
    );
    expect(first).toEqual({ linked: 2, written: 2, unmatched: 1, unlinked: 0 });
    expect(await links("gmg")).toEqual({
      "absolum-pc": await gog("1207666"),
      "castlevania-belmonts-curse-pc": await steam("4231820"),
    });

    const again = await linkResellerProducts(
      env.DB,
      "gmg",
      [{ productId: "castlevania-belmonts-curse-pc", steamAppId: "4231820" }],
      t0 + 1,
    );
    expect(again.written).toBe(0);

    const gone = await linkResellerProducts(
      env.DB,
      "gmg",
      [{ productId: "absolum-pc", title: "Something Else" }],
      t0 + 2,
    );
    expect(gone.unlinked).toBe(1);
    expect(Object.keys(await links("gmg"))).toEqual(["castlevania-belmonts-curse-pc"]);
  });

  it("matches an exact-title hint only by the catalog name, never by a slug the title shares", async () => {
    // "Absolum+" slugs to "absolum", the catalog game's slug; only a plain hint may use that.
    const exact = await linkResellerProducts(
      env.DB,
      "gmg",
      [
        { productId: "plus-pc", title: "Absolum+", exactTitle: true },
        { productId: "same-pc", title: "absolum", exactTitle: true },
      ],
      t0,
    );
    expect(exact).toMatchObject({ linked: 1, unmatched: 1 });
    expect(await links("gmg")).toEqual({ "same-pc": await gog("1207666") });
    expect(
      await linkResellerProducts(
        env.DB,
        "gmg",
        [{ productId: "plus-pc", title: "Absolum+" }],
        t0 + 1,
      ),
    ).toMatchObject({ linked: 1 });
  });

  it("lets no older observation undo a newer link or unlink", async () => {
    await linkResellerProducts(
      env.DB,
      "gmg",
      [{ productId: "absolum-pc", title: "Absolum" }],
      t0 + 10,
    );
    const olderUnlink = await linkResellerProducts(
      env.DB,
      "gmg",
      [{ productId: "absolum-pc", title: "Something Else" }],
      t0 + 5,
    );
    expect(olderUnlink.unlinked).toBe(0);
    expect(await links("gmg")).toEqual({ "absolum-pc": await gog("1207666") });

    await linkResellerProducts(
      env.DB,
      "gmg",
      [{ productId: "absolum-pc", title: "Something Else" }],
      t0 + 20,
    );
    const olderLink = await linkResellerProducts(
      env.DB,
      "gmg",
      [{ productId: "absolum-pc", title: "Absolum" }],
      t0 + 15,
    );
    expect(olderLink.written).toBe(0);
    expect(await links("gmg")).toEqual({});
  });

  describe("watermark writes", () => {
    const watermarkWrites = async () =>
      (await env.DB.prepare("SELECT count(*) AS n FROM judged_writes").first<number>("n"))!;

    beforeEach(async () => {
      await env.DB.batch([
        env.DB.prepare(
          "CREATE TABLE IF NOT EXISTS judged_writes (external_id TEXT NOT NULL, judged_at INTEGER NOT NULL)",
        ),
        env.DB.prepare("DELETE FROM judged_writes"),
        env.DB.prepare("DELETE FROM catalog_map_review WHERE provider = 'gmg'"),
        env.DB
          .prepare(`CREATE TRIGGER IF NOT EXISTS judged_insert AFTER INSERT ON reseller_link_judged
          BEGIN INSERT INTO judged_writes VALUES (new.external_id, new.judged_at); END`),
        env.DB
          .prepare(`CREATE TRIGGER IF NOT EXISTS judged_update AFTER UPDATE ON reseller_link_judged
          BEGIN INSERT INTO judged_writes VALUES (new.external_id, new.judged_at); END`),
      ]);
    });

    it("writes no watermark row when a later observation changes nothing", async () => {
      const products = [
        { productId: "absolum-pc", title: "Absolum" },
        { productId: "nothing-pc", title: "Nothing Matches" },
      ];
      await linkResellerProducts(env.DB, "gmg", products, t0);
      expect(await watermarkWrites()).toBe(2);
      const again = await linkResellerProducts(env.DB, "gmg", products, t0 + 3_600_000);
      expect(again).toEqual({ linked: 1, written: 0, unmatched: 1, unlinked: 0 });
      await linkResellerProducts(env.DB, "gmg", products, t0 + 7_200_000);
      expect(await watermarkWrites()).toBe(2);
      expect(
        await env.DB.prepare(
          "SELECT judged_at FROM reseller_link_judged WHERE external_id = 'absolum-pc'",
        ).first<number>("judged_at"),
      ).toBe(t0);
    });

    it("advances the watermark when the link changes, and a delayed older read cannot undo it even after unchanged sweeps", async () => {
      await linkResellerProducts(
        env.DB,
        "gmg",
        [{ productId: "absolum-pc", title: "Absolum" }],
        t0,
      );
      await linkResellerProducts(
        env.DB,
        "gmg",
        [{ productId: "absolum-pc", title: "Absolum" }],
        t0 + 10,
      );
      await linkResellerProducts(
        env.DB,
        "gmg",
        [{ productId: "absolum-pc", title: "Something Else" }],
        t0 + 20,
      );
      expect(await links("gmg")).toEqual({});
      expect(await watermarkWrites()).toBe(2);
      // A later unchanged sweep and then a delayed read from before the unlink.
      await linkResellerProducts(
        env.DB,
        "gmg",
        [{ productId: "absolum-pc", title: "Something Else" }],
        t0 + 30,
      );
      const older = await linkResellerProducts(
        env.DB,
        "gmg",
        [{ productId: "absolum-pc", title: "Absolum" }],
        t0 + 15,
      );
      expect(older.written).toBe(0);
      expect(await links("gmg")).toEqual({});
      expect(await watermarkWrites()).toBe(2);
      // A newer read still links it again.
      await linkResellerProducts(
        env.DB,
        "gmg",
        [{ productId: "absolum-pc", title: "Absolum" }],
        t0 + 40,
      );
      expect(await links("gmg")).toEqual({ "absolum-pc": await gog("1207666") });
      expect(await watermarkWrites()).toBe(3);
    });

    it("leaves an ambiguous review and its applied decision alone on an unchanged observation, and rewrites it when the candidates change", async () => {
      const ambiguous = { productId: "amb-pc", title: "Ambiguous" };
      const resolution = (candidates: string[]) => ({
        mapped: new Map(),
        ambiguous: new Map([["amb-pc", { title: "Ambiguous", candidates }]]),
      });
      const candidates = [await steam("4231820"), await steam("3751260")].sort();
      await publishCatalogLinks(
        env.DB,
        "gmg",
        [ambiguous.productId],
        resolution(candidates) as never,
        () => t0,
      );
      expect(await watermarkWrites()).toBe(1);
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE catalog_map_review SET decision = 'applied', game_id = ?1, decided_at = ?2, decided_by = 'test' WHERE provider = 'gmg' AND external_id = 'amb-pc'",
        ).bind(candidates[0], t0 + 5),
        env.DB.prepare(
          "INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id) VALUES ('gmg', 'amb-pc', ?1, NULL)",
        ).bind(candidates[0]),
      ]);
      const same = await publishCatalogLinks(
        env.DB,
        "gmg",
        [ambiguous.productId],
        resolution(candidates) as never,
        () => t0 + 60_000,
      );
      expect(same).toMatchObject({ linked: 1, written: 0, unlinked: 0 });
      expect(await watermarkWrites()).toBe(1);
      expect(await links("gmg")).toEqual({ "amb-pc": candidates[0] });
      // New candidates reset the decision, drop the link and move the watermark.
      const changed = await publishCatalogLinks(
        env.DB,
        "gmg",
        [ambiguous.productId],
        resolution([candidates[1]]) as never,
        () => t0 + 120_000,
      );
      expect(changed.unlinked).toBe(1);
      expect(await watermarkWrites()).toBe(2);
      expect(await links("gmg")).toEqual({});
    });
  });

  it("never matches a title by a cut slug, which also names the game's longer-titled add-ons", async () => {
    expect(titleSlug(longTitle, Infinity).length).toBeGreaterThan(72);
    const outcome = await linkResellerProducts(
      env.DB,
      "2game",
      [{ productId: "ztorm-500", title: titleSlug(`${longTitle} Original Soundtrack`, Infinity) }],
      t0,
    );
    expect(outcome).toEqual({ linked: 0, written: 0, unmatched: 1, unlinked: 0 });
  });

  it("never matches a whole title to a catalog game whose own slug was cut from a longer title", async () => {
    expect(titleSlug(edgeTitle, Infinity)).toHaveLength(72);
    const outcome = await linkResellerProducts(
      env.DB,
      "2game",
      [{ productId: "ztorm-501", title: titleSlug(edgeTitle) }],
      t0,
    );
    expect(outcome).toEqual({ linked: 0, written: 0, unmatched: 1, unlinked: 0 });
  });

  it("links GMG games (not add-ons) from a full index sweep, and unlinks one the index later calls an add-on", async () => {
    const region = GMG_REGIONS[0];
    const entry = gmgSliceEntry(region, 58_000, 60_000);
    const message: PriceListingMessage = {
      kind: "price.listing",
      store: "gmg",
      region: "us",
      entry,
      sweep: "full",
      sweepAt: t0,
      first: true,
    };
    const body = JSON.stringify(gmgSlice);
    await refreshListingEntry(
      env,
      gmgAdapter,
      message,
      async () => new Response(body, { status: 200 }),
      () => t0,
    );
    expect(await links("gmg")).toEqual({ "castlevania-belmonts-curse-pc": await steam("4231820") });

    const offers = parseGmgSlice(body, region, entry).offers.filter(
      (offer) => offer.productId === "castlevania-belmonts-curse-pc",
    );
    const asDlc = offers.map((offer) => ({
      ...offer,
      meta: { ...offer.meta, kind: "dlc" as const },
    }));
    await linkResellerPage(env, gmgAdapter, asDlc, t0 + 60_000);
    expect(await links("gmg")).toEqual({});
  });

  it("links nothing from a listing page a newer read of it superseded", async () => {
    const region = GMG_REGIONS[0];
    const entry = gmgSliceEntry(region, 58_000, 60_000);
    const message: PriceListingMessage = {
      kind: "price.listing",
      store: "gmg",
      region: "us",
      entry,
      sweep: "full",
      sweepAt: t0,
      first: true,
    };
    const body = JSON.stringify(gmgSlice);
    await refreshListingEntry(
      env,
      gmgAdapter,
      message,
      async () => new Response(body, { status: 200 }),
      () => t0 + 3_600_000,
    );
    await env.DB.prepare("DELETE FROM game_external_ids WHERE provider = 'gmg'").run();
    await env.DB.prepare("DELETE FROM reseller_link_judged").run();
    await refreshListingEntry(
      env,
      gmgAdapter,
      message,
      async () => new Response(body, { status: 200 }),
      () => t0,
    );
    expect(await links("gmg")).toEqual({});
  });
});

describe("2Game slugs", () => {
  const region = twoGameAdapter.regions.find((candidate) => candidate.code === "us")!;
  // Inside the fixture's first price window.
  const at = 1_796_256_000_000;

  function capturingEnv() {
    const sent: unknown[] = [];
    const queue = {
      send: async (body: unknown) => void sent.push(body),
      sendBatch: async (batch: { body: unknown }[]) => void sent.push(...batch.map((m) => m.body)),
    };
    return { sent, env: { ...env, REFRESH_QUEUE: queue as unknown as Queue } };
  }

  it("asks for the slug redirects of a full-sweep shard's due products, once across concurrent pages", async () => {
    const { sent, env: queued } = capturingEnv();
    const shard = JSON.stringify(fullShard);
    const entry = twoGameShardEntry(region, current.release, 34);
    const offers = parseTwoGameShard(shard, region, entry, at).offers;
    const ids = offers.map((offer) => offer.productId);
    expect(ids.length).toBeGreaterThan(2 * SLUG_READS_PER_PAGE);
    // One product already has a slug (due for revalidation, so asked after those without), one was read this week.
    await env.DB.prepare(
      "INSERT INTO store_product_slug (store, product_id, slug, observed_at) VALUES ('2game', ?1, 'absolum-steam-key', ?2)",
    )
      .bind(ids[0], at)
      .run();
    await env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)")
      .bind(`slug-read:2game:${ids[1]}`, at + 1000)
      .run();
    const message: PriceListingMessage = {
      kind: "price.listing",
      store: "2game",
      region: "us",
      entry,
      sweep: "full",
      sweepAt: at,
      first: false,
    };
    const fetchEntry: EntryFetcher = async () => new Response(shard, { status: 200 });
    await refreshListingEntry(queued, twoGameAdapter, message, fetchEntry, () => at);
    const asks = () =>
      sent.filter(
        (body) => (body as { kind: string }).kind === "price.slugs",
      ) as PriceSlugsMessage[];
    expect(asks()).toEqual([
      { kind: "price.slugs", store: "2game", productIds: ids.slice(2, 2 + SLUG_READS_PER_PAGE) },
    ]);
    // The slugged product is linked by its slug.
    expect(await links("2game")).toEqual({ [ids[0]]: await gog("1207666") });

    // Another region's page with the same products asks only for those not asked yet.
    await linkResellerPage(queued, twoGameAdapter, offers, at + 500);
    expect(asks()[1].productIds).toEqual(
      ids.slice(2 + SLUG_READS_PER_PAGE, 2 + 2 * SLUG_READS_PER_PAGE),
    );
  });

  function redirects() {
    const answers: Record<string, Response | (() => Response)> = {
      "ztorm-87225": () =>
        new Response(null, {
          status: 308,
          headers: { Location: "/en-us/product/absolum-steam-key" },
        }),
      "ztorm-35947": () =>
        new Response(null, {
          status: 308,
          headers: {
            Location:
              "https://www.2game.com/en-us/product/40-gbp-xbox-gift-card-uk-digital-code-microsoft-key",
          },
        }),
      "ztorm-1": () => new Response(null, { status: 404 }),
      "ztorm-2": () => new Response(null, { status: 429 }),
      "ztorm-3": () =>
        new Response(null, {
          status: 308,
          headers: { Location: "/en-us/product/never-read-steam-key" },
        }),
    };
    const asked: string[] = [];
    const fetchSlug: SlugFetcher = async (url) => {
      const id = url.split("/").pop()!;
      asked.push(id);
      const answer = answers[id];
      return typeof answer === "function" ? answer() : answer;
    };
    return { answers, asked, fetchSlug };
  }

  it("keeps the slug a redirect names, links the product by it, and cools the store down on a refusal", async () => {
    const { answers, asked, fetchSlug } = redirects();
    const message: PriceSlugsMessage = {
      kind: "price.slugs",
      store: "2game",
      productIds: Object.keys(answers),
    };
    const outcome = await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0);
    expect(outcome).toEqual({ read: 3, slugs: 2, stopped: "http_429" });
    expect(asked).toEqual(["ztorm-87225", "ztorm-35947", "ztorm-1", "ztorm-2"]);
    const slugs = await env.DB.prepare(
      "SELECT product_id, slug FROM store_product_slug WHERE store = '2game' ORDER BY product_id",
    ).all();
    expect(slugs.results).toEqual([
      { product_id: "ztorm-35947", slug: "40-gbp-xbox-gift-card-uk-digital-code-microsoft-key" },
      { product_id: "ztorm-87225", slug: "absolum-steam-key" },
    ]);
    expect(await links("2game")).toEqual({ "ztorm-87225": await gog("1207666") });

    // Within the cooldown nothing is read; after it, only what was not read yet.
    asked.length = 0;
    expect(
      (await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0 + 60_000)).stopped,
    ).toBe("cooldown");
    expect(asked).toEqual([]);
    answers["ztorm-2"] = () => new Response(null, { status: 404 });
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0 + 2 * 3_600_000);
    expect(asked).toEqual(["ztorm-2", "ztorm-3"]);
  });

  it("reads a product again when its slug write failed, and relinks a stored slug without reading", async () => {
    const { asked, fetchSlug } = redirects();
    const message: PriceSlugsMessage = {
      kind: "price.slugs",
      store: "2game",
      productIds: ["ztorm-87225"],
    };
    const failing = {
      ...env,
      DB: new Proxy(env.DB, {
        get: (db, key) =>
          key === "batch"
            ? async () => {
                throw new Error("D1 down");
              }
            : Reflect.get(db, key).bind(db),
      }),
    };
    await expect(
      readSlugRedirects(failing, twoGameAdapter, message, fetchSlug, () => t0),
    ).rejects.toThrow("D1 down");
    expect(await links("2game")).toEqual({});

    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0 + 1000);
    expect(asked).toEqual(["ztorm-87225", "ztorm-87225"]);
    expect(await links("2game")).toEqual({ "ztorm-87225": await gog("1207666") });

    // A redelivery after the link was lost links it again from the stored slug, without a read.
    await env.DB.prepare("DELETE FROM game_external_ids WHERE provider = '2game'").run();
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0 + 2000);
    expect(asked).toHaveLength(2);
    expect(await links("2game")).toEqual({ "ztorm-87225": await gog("1207666") });
  });

  it("drops the slug and link of a product whose redirect is gone when its slug is read again", async () => {
    const { answers, fetchSlug } = redirects();
    const message: PriceSlugsMessage = {
      kind: "price.slugs",
      store: "2game",
      productIds: ["ztorm-87225"],
    };
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0);
    expect(await links("2game")).toEqual({ "ztorm-87225": await gog("1207666") });
    answers["ztorm-87225"] = () => new Response(null, { status: 404 });
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0 + 31 * 86_400_000);
    expect(await links("2game")).toEqual({});
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM store_product_slug WHERE store = '2game'",
      ).first<number>("n"),
    ).toBe(0);
  });

  it("reads a gone product again when its unlink failed, and keeps an older redirect from bringing its slug back", async () => {
    const { answers, asked, fetchSlug } = redirects();
    const message: PriceSlugsMessage = {
      kind: "price.slugs",
      store: "2game",
      productIds: ["ztorm-87225"],
    };
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0);
    answers["ztorm-87225"] = () => new Response(null, { status: 404 });
    const goneAt = t0 + 31 * 86_400_000;
    // Only the unlink fails.
    const prepare = (db: D1Database) => (sql: string) => {
      if (sql.includes("DELETE FROM game_external_ids")) throw new Error("D1 down");
      return db.prepare(sql);
    };
    const failing = {
      ...env,
      DB: new Proxy(env.DB, {
        get: (db, key) => (key === "prepare" ? prepare(db) : Reflect.get(db, key).bind(db)),
      }),
    };
    await expect(
      readSlugRedirects(failing, twoGameAdapter, message, fetchSlug, () => goneAt),
    ).rejects.toThrow("D1 down");
    expect(await links("2game")).toEqual({ "ztorm-87225": await gog("1207666") });

    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => goneAt + 1000);
    expect(asked).toHaveLength(3);
    expect(await links("2game")).toEqual({});

    // A delayed delivery whose 308 was read before the 404 writes nothing back.
    await slugUpsert(env.DB, "2game", "ztorm-87225", "absolum-steam-key", goneAt - 1000).run();
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM store_product_slug WHERE store = '2game'",
      ).first<number>("n"),
    ).toBe(0);
    // A later redirect does.
    await slugUpsert(env.DB, "2game", "ztorm-87225", "absolum-steam-key", goneAt + 2000).run();
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM store_product_slug WHERE store = '2game'",
      ).first<number>("n"),
    ).toBe(1);
  });

  it("judges a stored slug's link as of when the slug was seen, so an older snapshot cannot undo a rename", async () => {
    const { fetchSlug } = redirects();
    const message: PriceSlugsMessage = {
      kind: "price.slugs",
      store: "2game",
      productIds: ["ztorm-87225"],
    };
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0);
    // Another consumer stores the renamed slug; this product's next delivery links by it, later.
    const renamedAt = t0 + 1000;
    await env.DB.prepare(
      "UPDATE store_product_slug SET slug = 'the-blood-of-dawnwalker-steam-key', observed_at = ?1 WHERE product_id = 'ztorm-87225'",
    )
      .bind(renamedAt)
      .run();
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0 + 60_000);
    expect(await links("2game")).toEqual({ "ztorm-87225": await steam("3751260") });
    const judged = await env.DB.prepare(
      "SELECT judged_at FROM reseller_link_judged WHERE provider = '2game' AND external_id = 'ztorm-87225'",
    ).first<number>("judged_at");
    expect(judged).toBe(renamedAt);
    // A delivery that read the old slug before the rename links it as of the old slug's time.
    const stale = await linkResellerProducts(
      env.DB,
      "2game",
      [{ productId: "ztorm-87225", title: "absolum" }],
      t0,
    );
    expect(stale.written).toBe(0);
    expect(await links("2game")).toEqual({ "ztorm-87225": await steam("3751260") });
  });

  it("stops before its next request once another consumer cooled the store down", async () => {
    const { asked, fetchSlug } = redirects();
    const cooling: SlugFetcher = async (url) => {
      await env.DB.prepare(
        "INSERT INTO job_lease (name, leased_until) VALUES ('slug-cooldown:2game', ?1)",
      )
        .bind(t0 + 3_600_000)
        .run();
      return fetchSlug(url);
    };
    const message: PriceSlugsMessage = {
      kind: "price.slugs",
      store: "2game",
      productIds: ["ztorm-87225", "ztorm-3"],
    };
    const outcome = await readSlugRedirects(env, twoGameAdapter, message, cooling, () => t0);
    expect(outcome).toEqual({ read: 1, slugs: 1, stopped: "cooldown" });
    expect(asked).toEqual(["ztorm-87225"]);
  });

  it("queues what is left when a message runs out of its time budget", async () => {
    const { sent, env: queued } = capturingEnv();
    const { fetchSlug } = redirects();
    let clock = t0;
    const slow: SlugFetcher = async (url) => {
      clock += SLUG_READ_BUDGET_MS / 2;
      return fetchSlug(url);
    };
    const message: PriceSlugsMessage = {
      kind: "price.slugs",
      store: "2game",
      productIds: ["ztorm-87225", "ztorm-35947", "ztorm-1", "ztorm-3"],
    };
    const outcome = await readSlugRedirects(queued, twoGameAdapter, message, slow, () => clock);
    expect(outcome).toEqual({ read: 2, slugs: 2, stopped: "budget" });
    expect(sent).toEqual([
      { kind: "price.slugs", store: "2game", productIds: ["ztorm-1", "ztorm-3"] },
    ]);
  });
});

describe("feed store catalog links (Gamesplanet, IndieGala)", () => {
  it("persists links from a full-sweep page of each store", async () => {
    const gpFeed = `<?xml version="1.0"?><products><product><uid>4100-1</uid><name>Castlevania: Belmont’s Curse</name><price>9.99</price><price_base>19.99</price_base><link>https://us.gamesplanet.com/game/castlevania-steam-key--4100-1</link><country_whitelist/><country_blacklist/><steam_id>app/4231820</steam_id></product><product><uid>4100-2</uid><name>A Bundle</name><price>9.99</price><price_base>9.99</price_base><link>https://us.gamesplanet.com/game/bundle--4100-2</link><country_whitelist/><country_blacklist/><steam_id>sub/1</steam_id></product></products>`;
    const gp = parseGamesplanetFeed(gpFeed, GAMESPLANET_REGIONS[0]);
    await linkResellerPage(env, gamesplanetAdapter, gp.offers, t0);
    expect(await links("gamesplanet")).toEqual({ "4100-1": await steam("4231820") });

    const igItem = (id: string, title: string, dlc: string) =>
      `<item><title>${title}</title><link>https://www.indiegala.com/store/game/x/${id}</link><priceUSD>9.99</priceUSD><discountPriceUSD>9.99</discountPriceUSD><state>available</state><notAvailableRegions>None</notAvailableRegions><regionAvailable>US</regionAvailable><regionStockAvailable>US</regionStockAvailable><isDLC>${dlc}</isDLC></item>`;
    const igPage = `<?xml version="1.0"?><rss><channel><currentPage>1</currentPage><totalPages>1</totalPages><totalGames>2</totalGames><browse>${igItem("1207666", "Absolum", "None")}${igItem("1207667", "Absolum", "1207666")}</browse></channel></rss>`;
    const ig = parseIndieGalaPage(
      igPage,
      INDIEGALA_REGIONS[0],
      indieGalaFeedEntry(INDIEGALA_REGIONS[0], 1),
      t0,
    );
    await linkResellerPage(env, indieGalaAdapter, ig.offers, t0);
    // The add-on shares the title but is judged with no evidence, so only the game links.
    expect(await links("indiegala")).toEqual({ "1207666": await gog("1207666") });
  });
});
