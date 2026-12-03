import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { importStoreGames, resolveExternalGameId } from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import { readSlugRedirects, SLUG_READS_PER_PAGE, type SlugFetcher } from "../../src/prices/slugs";
import type { PriceListingMessage, PriceSlugsMessage } from "../../src/prices/types";
import { gmgAdapter } from "../../src/stores/gmg/adapter";
import { GMG_REGIONS, gmgSliceEntry } from "../../src/stores/gmg/plan";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { parseTwoGameShard } from "../../src/stores/twogame/parse";
import { twoGameShardEntry } from "../../src/stores/twogame/plan";
import gmgSlice from "../fixtures/gmg/algolia-us-58000-60000.json";
import current from "../fixtures/twogame/current.json";
import fullShard from "../fixtures/twogame/en-us-shard34-full.json";

const t0 = Date.parse("2026-12-03T12:00:00Z");
const steam = async (id: string) => (await resolveExternalGameId(env.DB, "steam", id))!;
const gog = async (id: string) => (await resolveExternalGameId(env.DB, "gog", id))!;

function links(provider: string) {
  return env.DB.prepare("SELECT external_id, game_id FROM game_external_ids WHERE provider = ? ORDER BY external_id")
    .bind(provider)
    .all<{ external_id: string; game_id: string }>()
    .then((rows) => Object.fromEntries(rows.results.map((row) => [row.external_id, row.game_id])));
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await importStoreGames(env.DB, "steam", [
    { external_id: "4231820", name: "Castlevania: Belmont’s Curse" },
    { external_id: "3751260", name: "The Blood of Dawnwalker" },
  ]);
  await importStoreGames(env.DB, "gog", [{ external_id: "1207666", name: "Absolum" }]);
});

beforeEach(async () => {
  await env.DB.batch(
    ["DELETE FROM game_external_ids WHERE provider IN ('gmg', '2game')", "DELETE FROM store_product_slug", "DELETE FROM job_lease", "DELETE FROM price_check"].map(
      (sql) => env.DB.prepare(sql),
    ),
  );
});

describe("reseller catalog links", () => {
  it("links by Steam app id or title, writes nothing when unchanged, and drops a link that no longer matches", async () => {
    const first = await linkResellerProducts(env.DB, "gmg", [
      { productId: "castlevania-belmonts-curse-pc", steamAppId: "4231820" },
      { productId: "absolum-pc", title: "Absolum" },
      { productId: "unknown-pc", title: "Nothing Like It" },
    ]);
    expect(first).toEqual({ linked: 2, written: 2, unmatched: 1, unlinked: 0 });
    expect(await links("gmg")).toEqual({ "absolum-pc": await gog("1207666"), "castlevania-belmonts-curse-pc": await steam("4231820") });

    const again = await linkResellerProducts(env.DB, "gmg", [{ productId: "castlevania-belmonts-curse-pc", steamAppId: "4231820" }]);
    expect(again.written).toBe(0);

    const gone = await linkResellerProducts(env.DB, "gmg", [{ productId: "absolum-pc", title: "Something Else" }]);
    expect(gone.unlinked).toBe(1);
    expect(Object.keys(await links("gmg"))).toEqual(["castlevania-belmonts-curse-pc"]);
  });

  it("links GMG games (not add-ons) from a full index sweep", async () => {
    const region = GMG_REGIONS[0];
    const entry = gmgSliceEntry(region, 58_000, 60_000);
    const message: PriceListingMessage = { kind: "price.listing", store: "gmg", region: "us", entry, sweep: "full", sweepAt: t0, first: true };
    const body = JSON.stringify(gmgSlice);
    await refreshListingEntry(env, gmgAdapter, message, async () => new Response(body, { status: 200 }), () => t0);
    expect(await links("gmg")).toEqual({ "castlevania-belmonts-curse-pc": await steam("4231820") });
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

  it("asks for the slug redirects of a full-sweep shard's products that have no slug, none read this week", async () => {
    const { sent, env: queued } = capturingEnv();
    const shard = JSON.stringify(fullShard);
    const entry = twoGameShardEntry(region, current.release, 34);
    const ids = parseTwoGameShard(shard, region, entry, at).offers.map((offer) => offer.productId);
    expect(ids.length).toBeGreaterThan(SLUG_READS_PER_PAGE);
    // One product already has a slug, one was read this week.
    await env.DB.prepare("INSERT INTO store_product_slug (store, product_id, slug, observed_at) VALUES ('2game', ?1, 'absolum-steam-key', ?2)").bind(ids[0], at).run();
    await env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)").bind(`slug-read:2game:${ids[1]}`, at + 1000).run();
    const message: PriceListingMessage = { kind: "price.listing", store: "2game", region: "us", entry, sweep: "full", sweepAt: at, first: false };
    const fetchEntry: EntryFetcher = async () => new Response(shard, { status: 200 });
    await refreshListingEntry(queued, twoGameAdapter, message, fetchEntry, () => at);
    const asks = sent.filter((body) => (body as { kind: string }).kind === "price.slugs") as PriceSlugsMessage[];
    expect(asks).toEqual([{ kind: "price.slugs", store: "2game", productIds: ids.slice(2, 2 + SLUG_READS_PER_PAGE) }]);
    // The slugged product is linked by its slug.
    expect(await links("2game")).toEqual({ [ids[0]]: await gog("1207666") });
  });

  it("keeps the slug a redirect names, links the product by it, and stops on a refusal", async () => {
    const answers: Record<string, Response> = {
      "ztorm-87225": new Response(null, { status: 308, headers: { Location: "/en-us/product/absolum-steam-key" } }),
      "ztorm-35947": new Response(null, { status: 308, headers: { Location: "https://www.2game.com/en-us/product/40-gbp-xbox-gift-card-uk-digital-code-microsoft-key" } }),
      "ztorm-1": new Response(null, { status: 404 }),
      "ztorm-2": new Response(null, { status: 429 }),
      "ztorm-3": new Response(null, { status: 308, headers: { Location: "/en-us/product/never-read-steam-key" } }),
    };
    const asked: string[] = [];
    const fetchSlug: SlugFetcher = async (url) => {
      const id = url.split("/").pop()!;
      asked.push(id);
      return answers[id];
    };
    const message: PriceSlugsMessage = { kind: "price.slugs", store: "2game", productIds: Object.keys(answers) };
    const outcome = await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0);
    expect(outcome).toEqual({ read: 4, slugs: 2, stopped: "http_429" });
    expect(asked).toEqual(["ztorm-87225", "ztorm-35947", "ztorm-1", "ztorm-2"]);
    const slugs = await env.DB.prepare("SELECT product_id, slug FROM store_product_slug WHERE store = '2game' ORDER BY product_id").all();
    expect(slugs.results).toEqual([
      { product_id: "ztorm-35947", slug: "40-gbp-xbox-gift-card-uk-digital-code-microsoft-key" },
      { product_id: "ztorm-87225", slug: "absolum-steam-key" },
    ]);
    expect(await links("2game")).toEqual({ "ztorm-87225": await gog("1207666") });

    // A redelivery reads nothing already read this week; the refused product is free again.
    asked.length = 0;
    answers["ztorm-2"] = new Response(null, { status: 404 });
    await readSlugRedirects(env, twoGameAdapter, message, fetchSlug, () => t0 + 60_000);
    expect(asked).toEqual(["ztorm-2", "ztorm-3"]);
  });
});
