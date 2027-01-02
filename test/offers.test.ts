import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { call, createAccount, migrate } from "./helpers";
import { HOUR_MS } from "../src/prices/engine";
import { dealsQuery, listDeals } from "../src/offers/deals";
import { readCurrentPrices } from "../src/prices/read";
import { applyOffers } from "../src/prices/refresh";
import { resolveGames } from "../src/offers/game";
import { STORE_NAMES } from "../src/offers/stores";
import { ADAPTERS } from "../src/prices/engine";

let key = "";
const now = Date.now();
const GAME = "00000000-0000-4000-8000-000000000001";
const MERGED = "00000000-0000-4000-8000-000000000002";
const UNSELLABLE = "00000000-0000-4000-8000-000000000003";
const BARE = "00000000-0000-4000-8000-000000000004";
const IGDB_GAME_URL = "https://www.igdb.com/games/game";

interface Offer {
  store: string;
  storeName: string;
  productId: string;
  region: string;
  status: string;
  storeUrl: string;
  price: { currency: string; finalMinor: number; discountPercent: number | null } | null;
  lows: { allTime: { finalMinor: number } | null; trackedSince?: string | null } | null;
  gameId?: string | null;
}

function game(id: string, mergedInto: string | null = null) {
  return env.DB.prepare(
    `INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata, merged_into)
     VALUES (?1, ?1, 'Game', 'game', 'igdb', ?2, ?3)`,
  ).bind(id, JSON.stringify({ igdb_game_url: IGDB_GAME_URL, genres: ["secret"] }), mergedInto);
}
const mapping = (provider: string, externalId: string, gameId: string) =>
  env.DB.prepare(
    "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)",
  ).bind(provider, externalId, gameId);

function price(
  store: string,
  productId: string,
  region: string,
  currency: string,
  initial: number,
  final: number,
  low: number,
  sellable = 1,
  existingLowAt?: number,
) {
  const changedAt = now - HOUR_MS;
  const lowSince = existingLowAt ?? (low === final ? changedAt : changedAt - HOUR_MS);
  const discount = (amount: number) => Math.round(100 - (amount * 100) / initial);
  const snapshot = env.DB.prepare(
    `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
       final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
     VALUES (?1, ?2, ?3, ?4, 'priced', ?5, ?6, ?7, ?8, 'k', 'store_api', 'direct', ?9, 'test')`,
  );
  return [
    ...(existingLowAt !== undefined || lowSince === changedAt
      ? []
      : [
          snapshot.bind(
            store,
            productId,
            region,
            lowSince,
            currency,
            initial,
            low,
            discount(low),
            sellable,
          ),
        ]),
    snapshot.bind(
      store,
      productId,
      region,
      changedAt,
      currency,
      initial,
      final,
      discount(final),
      sellable,
    ),
    env.DB.prepare(
      `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
         discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
         low_currency, low_minor, low_since)
       VALUES (?1, ?2, ?3, 'priced', ?4, ?5, ?6, ?7, 'k', ?8, 'store_api', 'direct', ?9, 'test', ?11, ?4, ?10, ?11)`,
    ).bind(
      store,
      productId,
      region,
      currency,
      initial,
      final,
      discount(final),
      changedAt,
      sellable,
      low,
      lowSince,
    ),
  ];
}

beforeAll(async () => {
  await migrate();
  key = (await createAccount()).key;
  await env.DB.batch([
    game(GAME),
    game(MERGED, GAME),
    game(UNSELLABLE),
    game(BARE),
    mapping("igdb", "77", GAME),
    mapping("steam", "4100", GAME),
    mapping("gog", "4200", MERGED),
    mapping("steam", "4300", UNSELLABLE),
    ...price("steam", "4100", "us", "USD", 2000, 1500, 999),
    ...price("steam", "4100", "de", "EUR", 2000, 2000, 1800),
    ...price("gog", "4200", "us", "USD", 2000, 1000, 1000),
    ...price("steam", "4300", "us", "USD", 4000, 400, 400, 0),
  ]);
});

let origin: string;
beforeEach(() => {
  origin = `https://${crypto.randomUUID()}.test`;
});

const get = (path: string) => call(path, { key, origin });
const post = (path: string, body: unknown) =>
  call(path, {
    key,
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

describe("GET /v1/games/{id}/prices", () => {
  it("returns every sellable offer, merged records included, with the cheapest and lowest per region", async () => {
    const response = await get(`/v1/games/${GAME}/prices`);
    expect(response.status).toBe(200);
    expect(response.headers.get("RateLimit-Limit")).not.toBeNull();
    const { data } = await response.json<{
      data: { id: string; attribution: unknown; offers: Offer[]; summary: unknown[] };
    }>();
    expect(data.id).toBe(GAME);
    expect(data).toHaveProperty("igdb_url", IGDB_GAME_URL);
    expect(data.attribution).toEqual({
      source: "IGDB",
      url: "https://www.igdb.com",
      game_url: IGDB_GAME_URL,
    });
    expect(JSON.stringify(data)).not.toContain("secret");
    expect(
      data.offers.map((offer) => [offer.region, offer.store, offer.price?.finalMinor]),
    ).toEqual([
      ["de", "steam", 2000],
      ["us", "gog", 1000],
      ["us", "steam", 1500],
    ]);
    expect(data.offers[0]).toMatchObject({
      fetched_at: new Date(now - HOUR_MS).toISOString(),
      checked_ago_seconds: expect.any(Number),
    });
    expect(data.offers[1]).toMatchObject({ storeName: "GOG", productId: "4200", status: "priced" });
    expect(data.offers[2].storeUrl).toContain("4100");
    expect(data.summary).toEqual([
      expect.objectContaining({
        region: "de",
        currency: "EUR",
        lowest: expect.objectContaining({ store: "steam", finalMinor: 2000 }),
      }),
      expect.objectContaining({
        region: "us",
        currency: "USD",
        lowest: expect.objectContaining({
          store: "gog",
          finalMinor: 1000,
          fetched_at: new Date(now - HOUR_MS).toISOString(),
          checked_ago_seconds: expect.any(Number),
        }),
        historicalLow: expect.objectContaining({ store: "steam", finalMinor: 999 }),
      }),
    ]);
  });

  it("filters by region, resolves a merged id and leaves out unsellable offers", async () => {
    const { data } = await (
      await get(`/v1/games/${MERGED}/prices?region=de`)
    ).json<{ data: { id: string; offers: Offer[] } }>();
    expect(data.id).toBe(GAME);
    expect(data.offers.map((offer) => offer.region)).toEqual(["de"]);
    const unsellable = await (
      await get(`/v1/games/${UNSELLABLE}/prices`)
    ).json<{ data: { offers: Offer[]; attribution?: unknown } }>();
    expect(unsellable.data.offers).toEqual([]);
    expect(unsellable.data.attribution).toBeUndefined();
  });

  it("rejects bad ids and regions and 404s unknown games", async () => {
    expect((await get("/v1/games/nope/prices")).status).toBe(400);
    expect((await get(`/v1/games/${GAME}/prices?region=zz`)).status).toBe(400);
    expect((await get("/v1/games/00000000-0000-4000-8000-00000000ffff/prices")).status).toBe(404);
    expect((await call(`/v1/games/${GAME}/prices`)).status).toBe(401);
  });
});

describe("review regressions", () => {
  const CHAIN_A = "00000000-0000-4000-8000-0000000000a1";
  const CHAIN_B = "00000000-0000-4000-8000-0000000000a2";
  const CHAIN_C = "00000000-0000-4000-8000-0000000000a3";
  const MIXED = "00000000-0000-4000-8000-0000000000b1";
  const GONE = "00000000-0000-4000-8000-0000000000c1";

  beforeAll(async () => {
    await env.DB.batch([
      game(CHAIN_C),
      game(CHAIN_B, CHAIN_C),
      game(CHAIN_A, CHAIN_B),
      game(MIXED),
      game(GONE),
      mapping("gog", "4400", CHAIN_A),
      ...price("gog", "4400", "us", "USD", 3000, 3000, 3000),
      mapping("steam", "4500", MIXED),
      mapping("gog", "4700", MIXED),
      ...price("gog", "4700", "us", "USD", 1000, 1000, 1000),
      env.DB.prepare(
        `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
           final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
         VALUES ('steam', '4500', 'us', ?1, 'priced', 'USD', 2000, 199, 90, 'k0', 'store_api', 'direct', 0, 'test')`,
      ).bind(now - 3 * HOUR_MS),
      ...price("steam", "4500", "us", "USD", 2000, 2000, 199, 1, now - 3 * HOUR_MS),
      mapping("steam", "4600", GONE),
      env.DB.prepare(
        `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
           final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
         VALUES ('steam', '4600', 'us', ?1, 'priced', 'USD', 500, 500, 0, 'k', 'store_api', 'direct', 1, 'test'),
                ('steam', '4600', 'us', ?2, 'unavailable', NULL, NULL, NULL, NULL, 'gone', 'store_api', 'direct', 1, 'test')`,
      ).bind(now - 5 * HOUR_MS, now - HOUR_MS),
      env.DB.prepare(
        `INSERT INTO price_current (store, product_id, region, status, state_key, changed_at, source_route, fetch_step,
           api_sellable, source_ref, first_seen_at, low_currency, low_minor, low_since)
         VALUES ('steam', '4600', 'us', 'unavailable', 'gone', ?1, 'store_api', 'direct', 1, 'test', ?2, 'USD', 500, ?2)`,
      ).bind(now - HOUR_MS, now - 5 * HOUR_MS),
    ]);
  });

  it("follows merge chains both ways", async () => {
    for (const id of [CHAIN_A, CHAIN_B, CHAIN_C]) {
      const { data } = await (
        await get(`/v1/games/${id}/prices`)
      ).json<{ data: { id: string; offers: Offer[] } }>();
      expect(data.id, id).toBe(CHAIN_C);
      expect(
        data.offers.map((offer) => offer.productId),
        id,
      ).toEqual(["4400"]);
    }
  });

  it("never reports a low from an unsellable observation", async () => {
    const { data } = await (
      await get(`/v1/games/${MIXED}/prices`)
    ).json<{
      data: {
        offers: (Offer & {
          lows: {
            allTime: unknown;
            months12: { finalMinor: number };
            months3: { finalMinor: number };
          };
        })[];
        summary: { historicalLow: unknown }[];
      };
    }>();
    const steam = data.offers.find((offer) => offer.store === "steam")!;
    expect(steam.lows.allTime).toBeNull();
    expect(steam.lows.months12.finalMinor).toBe(2000);
    expect(steam.lows.months3.finalMinor).toBe(2000);
    expect(data.summary[0]).toMatchObject({
      lowest: { store: "gog", finalMinor: 1000 },
      historicalLow: null,
    });
  });

  it("keeps the all-time low when the only unsellable snapshot had no price", async () => {
    const id = "00000000-0000-4000-8000-0000000000d1";
    await env.DB.batch([
      game(id),
      mapping("steam", "4800", id),
      env.DB.prepare(
        `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, state_key, source_route, fetch_step, api_sellable, source_ref)
         VALUES ('steam', '4800', 'us', ?1, 'unavailable', 'gone', 'store_api', 'direct', 0, 'test')`,
      ).bind(now - 3 * HOUR_MS),
      ...price("steam", "4800", "us", "USD", 2000, 2000, 2000),
    ]);
    await env.DB.prepare(
      "UPDATE price_current SET first_seen_at = ?1 WHERE store = 'steam' AND product_id = '4800'",
    )
      .bind(now - 3 * HOUR_MS)
      .run();
    const { data } = await (
      await get(`/v1/games/${id}/prices`)
    ).json<{ data: { offers: Offer[]; summary: { historicalLow: unknown }[] } }>();
    expect(data.offers[0].lows?.allTime?.finalMinor).toBe(2000);
    expect(data.offers[0].lows).toMatchObject({ trackedSince: null });
    expect(data.summary[0].historicalLow).toMatchObject({ finalMinor: 2000 });
  });

  it("keeps an unavailable offer's recorded low", async () => {
    const { data } = await (
      await get(`/v1/games/${GONE}/prices`)
    ).json<{ data: { offers: Offer[]; summary: unknown[] } }>();
    expect(data.offers[0]).toMatchObject({
      status: "unavailable",
      price: null,
      lows: { currency: "USD", allTime: { finalMinor: 500 } },
    });
    expect(data.summary).toEqual([
      expect.objectContaining({
        region: "us",
        currency: "USD",
        lowest: null,
        historicalLow: expect.objectContaining({ finalMinor: 500 }),
      }),
    ]);
    const legacy = await (
      await get("/v1/prices/steam/4600?region=us")
    ).json<{ prices: { lows: unknown }[] }>();
    expect(legacy.prices[0].lows).toBeNull();
  });

  it("caches by the region it serves, not the raw query", async () => {
    await get(`/v1/games/${GAME}/prices?region=us&region=de`);
    const { data } = await (
      await get(`/v1/games/${GAME.toUpperCase()}/prices?region=de&region=us`)
    ).json<{ data: { region: string; offers: Offer[] } }>();
    expect(data.region).toBe("de");
    expect(data.offers.map((offer) => offer.region)).toEqual(["de"]);
  });
});

describe("POST /v1/games/prices", () => {
  it("reuses normalized batches after charging quota and preserves request order", async () => {
    const paid = await createAccount({ plan: "pro", monthlyQuota: 3 });
    const batch = (ids: string[]) =>
      call("/v1/games/prices", {
        origin,
        key: paid.key,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, region: "us" }),
      });
    const first = await batch([GAME, BARE]);
    expect(first.headers.get("X-Read-Cache")).toBe("miss");
    const repeat = await batch([` ${GAME.toUpperCase()} `, BARE, GAME]);
    expect(repeat.headers.get("X-Read-Cache")).toBe("isolate");
    expect(repeat.headers.get("Cache-Control")).toBe("private, no-store");
    expect(repeat.headers.get("X-Request-Id")).not.toBe(first.headers.get("X-Request-Id"));
    expect(await repeat.json()).toEqual(await first.json());
    const reversed = await batch([BARE, GAME]);
    expect(reversed.headers.get("X-Read-Cache")).toBe("miss");
    expect(await reversed.json()).toMatchObject({ items: [{ id: BARE }, { id: GAME }] });
    expect((await batch([GAME, BARE])).status).toBe(429);
  });

  it("answers each distinct id in request order", async () => {
    const response = await post("/v1/games/prices", {
      ids: [BARE, GAME, "bad", GAME, "00000000-0000-4000-8000-00000000ffff"],
      region: "us",
    });
    expect(response.status).toBe(200);
    const body = await response.json<{
      region: string;
      items: { id: string; prices: { offers: Offer[] } | null; error?: string }[];
    }>();
    expect(body.region).toBe("us");
    expect(body.items.map((item) => [item.id, item.error ?? item.prices?.offers.length])).toEqual([
      [BARE, 0],
      [GAME, 2],
      ["bad", "invalid_game_id"],
      ["00000000-0000-4000-8000-00000000ffff", "game_not_found"],
    ]);
    expect(body.items[1].prices).toHaveProperty("igdb_url", IGDB_GAME_URL);
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("resolves aliases of one game to one shared game", async () => {
    const root = "00000000-0000-4000-8000-000000000aa0";
    const alias = "00000000-0000-4000-8000-000000000aa1";
    const nestedAlias = "00000000-0000-4000-8000-000000000aa2";
    await env.DB.batch([
      game(root),
      game(alias, root),
      game(nestedAlias, alias),
      mapping("steam", "4099", nestedAlias),
      mapping("steam", "4098", alias),
      mapping("gog", "4199", root),
    ]);
    const games = await resolveGames(env.DB, [root, nestedAlias, alias, BARE]);
    expect(games.get(alias)).toBe(games.get(root));
    expect(games.get(nestedAlias)).toBe(games.get(root));
    expect(games.get(root)?.listings.map((listing) => listing.productId)).toEqual([
      "4199",
      "4098",
      "4099",
    ]);
    expect(games.get(BARE)?.listings).toEqual([]);
  });

  it("serves only the all-time low in a game batch", async () => {
    const body = await (
      await post("/v1/games/prices", { ids: [GAME], region: "us" })
    ).json<{
      items: {
        prices: {
          offers: (Offer & {
            lows: { allTime: { finalMinor: number } | null; months12: unknown; months3: unknown };
          })[];
        };
      }[];
    }>();
    const steam = body.items[0].prices.offers.find((offer) => offer.store === "steam")!;
    expect(steam.lows).toMatchObject({
      allTime: { finalMinor: 999 },
      months12: null,
      months3: null,
    });
  });

  it("reads aliases of one game once and answers each", async () => {
    const body = await (
      await post("/v1/games/prices", { ids: [GAME, MERGED], region: "us" })
    ).json<{ items: { id: string; prices: { id: string } }[] }>();
    expect(body.items.map((item) => [item.id, item.prices.id])).toEqual([
      [GAME, GAME],
      [MERGED, GAME],
    ]);
  });

  it("publishes no low metadata that only an unsellable price could supply", async () => {
    const id = "00000000-0000-4000-8000-0000000000f1";
    await env.DB.batch([
      game(id),
      mapping("steam", "4900", id),
      env.DB.prepare(
        `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
           final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
         VALUES ('steam', '4900', 'us', ?1, 'priced', 'USD', 999, 999, 0, 'k', 'store_api', 'direct', 0, 'test')`,
      ).bind(now - 5 * HOUR_MS),
      env.DB.prepare(
        `INSERT INTO price_current (store, product_id, region, status, state_key, changed_at, source_route, fetch_step,
           api_sellable, source_ref, first_seen_at, low_currency, low_minor, low_since)
         VALUES ('steam', '4900', 'us', 'unavailable', 'gone', ?1, 'store_api', 'direct', 1, 'test', ?2, 'USD', 999, ?2)`,
      ).bind(now - HOUR_MS, now - 5 * HOUR_MS),
    ]);
    const { data } = await (
      await get(`/v1/games/${id}/prices`)
    ).json<{ data: { offers: Offer[]; summary: unknown[] } }>();
    expect(data.offers[0]).toMatchObject({ status: "unavailable", price: null, lows: null });
    expect(data.summary).toEqual([]);
  });

  it("validates the body", async () => {
    expect((await post("/v1/games/prices", {})).status).toBe(400);
    expect((await post("/v1/games/prices", { ids: [] })).status).toBe(400);
    const tooMany = Array.from(
      { length: 101 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    expect(
      (
        (await (await post("/v1/games/prices", { ids: tooMany, region: "us" })).json()) as {
          error: { code: string };
        }
      ).error.code,
    ).toBe("too_many_ids");
    expect(
      (
        (await (await post("/v1/games/prices", { ids: [GAME] })).json()) as {
          error: { code: string };
        }
      ).error.code,
    ).toBe("region_required");
  });
});

describe("GET /v1/deals", () => {
  it("lists sellable discounts by discount, with the catalog game, paged by cursor", async () => {
    const first = await (
      await get("/v1/deals?limit=1")
    ).json<{ items: Offer[]; next: string | null }>();
    expect(
      first.items.map((item) => [
        item.store,
        item.productId,
        item.gameId,
        item.price?.discountPercent,
      ]),
    ).toEqual([["gog", "4200", GAME, 50]]);
    expect(first.items[0]).toMatchObject({
      fetched_at: new Date(now - HOUR_MS).toISOString(),
      checked_ago_seconds: expect.any(Number),
    });
    expect(first.items[0]).toHaveProperty("igdb_url", IGDB_GAME_URL);
    expect(JSON.stringify(first)).not.toContain("secret");
    expect(first.next).not.toBeNull();
    const second = await (
      await get(`/v1/deals?limit=1&cursor=${first.next}`)
    ).json<{ items: Offer[]; next: string | null }>();
    expect(second.items.map((item) => [item.store, item.productId])).toEqual([["steam", "4100"]]);
    const last = await (
      await get(`/v1/deals?limit=1&cursor=${second.next}`)
    ).json<{ items: Offer[]; next: string | null }>();
    expect(last).toMatchObject({ items: [], next: null });
  });

  it("reads a page across stores in three D1 requests: candidates, then one price batch and one mapping read", async () => {
    let requests = 0;
    const counted = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(object, name) {
          const value = Reflect.get(object, name) as unknown;
          if (typeof value !== "function") return value;
          if (
            name === "batch" ||
            name === "all" ||
            name === "first" ||
            name === "run" ||
            name === "raw"
          ) {
            return (...args: unknown[]) => {
              requests += 1;
              return (value as (...a: unknown[]) => unknown).apply(object, args);
            };
          }
          if (name === "prepare" || name === "bind") {
            return (...args: unknown[]) =>
              counted((value as (...a: unknown[]) => object).apply(object, args));
          }
          return (value as (...a: unknown[]) => unknown).bind(object);
        },
      });
    const page = await listDeals(
      { ...env, DB: counted(env.DB) },
      new URL("https://api.test/v1/deals"),
      Date.now(),
    );
    expect(page.body.items.map((item) => [item.store, item.gameId])).toEqual([
      ["gog", GAME],
      ["steam", GAME],
    ]);
    expect(requests).toBe(3);
  });

  it("filters by store, region, discount and price", async () => {
    const list = async (query: string) =>
      (await (await get(`/v1/deals?${query}`)).json<{ items: Offer[] }>()).items.map(
        (item) => `${item.store}:${item.productId}`,
      );
    expect(await list("store=steam")).toEqual(["steam:4100"]);
    expect(await list("region=de")).toEqual([]);
    expect(await list("min_discount=30")).toEqual(["gog:4200"]);
    expect(await list("currency=USD&max_price=1200")).toEqual(["gog:4200"]);
    expect(await list("currency=USD&max_price=1000")).toEqual(["gog:4200"]);
    expect(await list("currency=USD&sort=price")).toEqual(["gog:4200", "steam:4100"]);
    expect(await list("sort=recent")).toHaveLength(2);
  });

  it("pages through equal discounts and product ids outside Latin-1", async () => {
    const ids = ["spiel-ä", "spiel-日本", "spiel-z", "🎮".repeat(255)];
    await env.DB.batch(ids.flatMap((id) => price("gamesporium", id, "de", "EUR", 1000, 700, 700)));
    try {
      const seen: string[] = [];
      let cursor: string | null = "";
      while (cursor !== null) {
        const response = await get(
          `/v1/deals?store=gamesporium&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
        );
        expect(response.status).toBe(200);
        const page: { items: Offer[]; next: string | null } = await response.json();
        seen.push(...page.items.map((item) => item.productId));
        cursor = page.next;
      }
      expect([...seen].sort()).toEqual([...ids].sort());
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_current WHERE store = 'gamesporium'"),
        env.DB.prepare("DELETE FROM game_price_snapshot WHERE store = 'gamesporium'"),
      ]);
    }
  });

  it("reports the game a merge chain ends at, and stops reusing a page at its first sale end", async () => {
    const [x, y, z] = ["e1", "e2", "e3"].map((n) => `00000000-0000-4000-8000-0000000000${n}`);
    const ends = Date.now() + 1_500;
    await env.DB.batch([
      game(z),
      game(y, z),
      game(x, y),
      mapping("gamesporium", "chain-deal", x),
      ...price("gamesporium", "chain-deal", "de", "EUR", 1000, 500, 500),
    ]);
    await env.DB.prepare("UPDATE price_current SET sale_ends_at = ?1 WHERE store = 'gamesporium'")
      .bind(ends)
      .run();
    try {
      const first = await (await get("/v1/deals?store=gamesporium")).json<{ items: Offer[] }>();
      expect(first.items.map((item) => item.gameId)).toEqual([z]);
      await new Promise((resolve) => setTimeout(resolve, ends - Date.now() + 50));
      const after = await (await get("/v1/deals?store=gamesporium")).json<{ items: Offer[] }>();
      expect(after.items).toEqual([]);
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_current WHERE store = 'gamesporium'"),
        env.DB.prepare("DELETE FROM game_price_snapshot WHERE store = 'gamesporium'"),
      ]);
    }
  });

  it("re-reads only the exact (product, region) pairs asked for", async () => {
    const both = await readCurrentPrices(env, ADAPTERS.steam, ["4100"], ["us", "de"], now, "omit");
    expect(both.get("4100")?.map((p) => p.region)).toEqual(["de", "us"]);
    const one = await readCurrentPrices(env, ADAPTERS.steam, ["4100"], ["us", "de"], now, "omit", [
      ["4100", "de"],
    ]);
    expect(one.get("4100")?.map((p) => p.region)).toEqual(["de"]);
  });

  it("examines a bounded number of candidates when a filter matches nothing nearby", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `scan-${String(i).padStart(3, "0")}`);
    await env.DB.batch(ids.flatMap((id) => price("gamesporium", id, "de", "EUR", 1000, 100, 100)));
    try {
      const first = await (
        await get("/v1/deals?region=us&limit=1")
      ).json<{ items: Offer[]; next: string | null }>();
      expect(first.items).toEqual([]);
      expect(first.next).not.toBeNull();
      const seen: string[] = [];
      let cursor: string | null = first.next;
      while (cursor !== null) {
        const page: { items: Offer[]; next: string | null } = await (
          await get(`/v1/deals?region=us&limit=1&cursor=${cursor}`)
        ).json();
        seen.push(...page.items.map((item) => `${item.store}:${item.productId}`));
        cursor = page.next;
      }
      expect(seen).toEqual(["gog:4200", "steam:4100"]);
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_current WHERE store = 'gamesporium'"),
        env.DB.prepare("DELETE FROM game_price_snapshot WHERE store = 'gamesporium'"),
      ]);
    }
  });

  it("leaves out stale deals and ids too long for a cursor, and keeps paging past them", async () => {
    const long = `a${"-b".repeat(600)}`;
    await env.DB.batch([
      ...price("zoom", "fresh-deal", "us", "USD", 1000, 300, 300),
      ...price("zoom", long, "us", "USD", 1000, 200, 200),
      ...price("zoom", "stale-deal", "us", "USD", 1000, 100, 100),
    ]);
    await env.DB.prepare(
      "UPDATE price_current SET changed_at = ?1 WHERE store = 'zoom' AND product_id = 'stale-deal'",
    )
      .bind(now - 80 * HOUR_MS)
      .run();
    await env.DB.prepare(
      "UPDATE game_price_snapshot SET observed_at = ?1 WHERE store = 'zoom' AND product_id = 'stale-deal'",
    )
      .bind(now - 80 * HOUR_MS)
      .run();
    try {
      const seen: string[] = [];
      let cursor: string | null = "";
      while (cursor !== null) {
        const response = await get(
          `/v1/deals?store=zoom&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
        );
        expect(response.status).toBe(200);
        const page: { items: Offer[]; next: string | null } = await response.json();
        seen.push(...page.items.map((item) => item.productId));
        cursor = page.next;
      }
      expect(seen).toEqual(["fresh-deal"]);
      await env.DB.prepare(
        `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
         VALUES ('zoom', 'us', 'page:recovered-deal', ?1, ?1, ?2, 1)`,
      )
        .bind(now, JSON.stringify({ "stale-deal": now }))
        .run();
      const recovered = await get("/v1/deals?store=zoom&limit=1");
      expect(await recovered.json()).toMatchObject({
        items: [{ productId: "stale-deal", price: { finalMinor: 100 } }],
      });
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_current WHERE store = 'zoom'"),
        env.DB.prepare("DELETE FROM game_price_snapshot WHERE store = 'zoom'"),
        env.DB.prepare(
          "DELETE FROM price_check WHERE store = 'zoom' AND check_key = 'page:recovered-deal'",
        ),
      ]);
    }
  });

  it("rejects bad filters and cursors", async () => {
    for (const query of [
      "sort=cheap",
      "sort=price",
      "max_price=5",
      "min_discount=0",
      "limit=101",
      "store=nope",
      "cursor=xyz",
    ]) {
      expect((await get(`/v1/deals?${query}`)).status, query).toBe(400);
    }
  });

  it("plans every sort, store filter and cursor as index seeks without a temp sort", async () => {
    for (const sort of ["discount", "price", "recent"] as const) {
      for (const store of [null, "steam"]) {
        for (const cursor of [null, [sort, 50, store ?? "gog", "4100", "us"] as const]) {
          const { sql, binds } = dealsQuery({
            sort,
            store,
            currency: "USD",
            minDiscount: 1,
            cursor: cursor && [...cursor],
            scan: 50,
          });
          const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .bind(...binds)
            .all<{ detail: string }>();
          const detail = plan.results.map((row) => row.detail).join(" | ");
          const label = `${sort} store=${store} cursor=${cursor !== null}: ${detail}`;
          expect(detail, label).toMatch(
            cursor === null
              ? /(?:SEARCH|SCAN) c USING INDEX price_current_deals_/
              : /SEARCH c USING INDEX price_current_deals_/,
          );
          expect(detail, label).not.toMatch(/SCAN c(?! USING INDEX price_current_deals_)/);
          if (cursor !== null) expect(detail, label).not.toMatch(/SCAN c /);
          plan.results.forEach((row, i) => {
            if (row.detail.includes("TEMP B-TREE"))
              expect(plan.results[i - 1]?.detail, label).toMatch(/^SCAN \(subquery/);
          });
        }
      }
    }
  });

  it("reads a page past a large tie group without rereading it", async () => {
    const tied = Array.from({ length: 400 }, (_, i) => `tie-${String(i).padStart(3, "0")}`);
    await env.DB.batch(tied.flatMap((id) => price("gamesporium", id, "de", "EUR", 1000, 900, 900)));
    try {
      for (const store of [null, "gamesporium"]) {
        const { sql, binds } = dealsQuery({
          sort: "discount",
          store,
          currency: null,
          minDiscount: 1,
          cursor: ["discount", 10, "gamesporium", "tie-200", "de"],
          scan: 5,
        });
        const result = await env.DB.prepare(sql)
          .bind(...binds)
          .all<{ product_id: string }>();
        expect(result.results.map((row) => row.product_id)).toEqual([
          "tie-201",
          "tie-202",
          "tie-203",
          "tie-204",
          "tie-205",
        ]);
        expect(result.meta.rows_read, `store=${store}`).toBeLessThan(30);
      }
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_current WHERE store = 'gamesporium'"),
        env.DB.prepare("DELETE FROM game_price_snapshot WHERE store = 'gamesporium'"),
      ]);
    }
  });

  it("leaves out a sale past its recorded end", async () => {
    await env.DB.prepare(
      "UPDATE price_current SET sale_ends_at = ?1 WHERE store = 'gog' AND product_id = '4200'",
    )
      .bind(now - 60_000)
      .run();
    try {
      const { items } = await (await get("/v1/deals?store=gog")).json<{ items: Offer[] }>();
      expect(items).toEqual([]);
    } finally {
      await env.DB.prepare(
        "UPDATE price_current SET sale_ends_at = NULL WHERE store = 'gog' AND product_id = '4200'",
      ).run();
    }
  });
});

it("looks exact pairs up by primary key, not the ids x regions product", async () => {
  const plan = await env.DB.prepare(
    `EXPLAIN QUERY PLAN SELECT c.* FROM price_current c WHERE c.store = 'steam'
       AND (c.product_id, c.region) IN (SELECT p.value ->> 0, p.value ->> 1 FROM json_each(?1) AS p)`,
  )
    .bind(JSON.stringify([["4100", "us"]]))
    .all<{ detail: string }>();
  expect(plan.results.map((row) => row.detail).join(" | ")).toMatch(
    /SEARCH c USING PRIMARY KEY \(store=\? AND product_id=\? AND region=\?\)/,
  );
});

it("checks for unsellable history through its partial index", async () => {
  const plan = await env.DB.prepare(
    `EXPLAIN QUERY PLAN SELECT EXISTS (SELECT 1 FROM game_price_snapshot h WHERE h.store = c.store AND h.product_id = c.product_id
       AND h.region = c.region AND h.api_sellable = 0 AND h.status = 'priced') FROM price_current c WHERE c.store = 'steam' AND c.product_id = '1'`,
  ).all<{ detail: string }>();
  expect(plan.results.map((row) => row.detail).join(" | ")).toContain(
    "game_price_snapshot_unsellable",
  );
});

it("names every price store", () => {
  expect(Object.keys(STORE_NAMES).sort()).toEqual(Object.keys(ADAPTERS).sort());
});

it("stops serving a dated discount at its sale end in every store, fresh or cached", async () => {
  const start = now + HOUR_MS;
  const end = start + HOUR_MS;
  const { key: reader } = await createAccount({ plan: "business" });
  const clock = vi.spyOn(Date, "now");
  const read = async (path: string, from: string) => {
    const response = await call(path, { key: reader, origin: from });
    const { items } = await response.json<{ items: Offer[] }>();
    return {
      cache: response.headers.get("X-Read-Cache"),
      ...Object.fromEntries(
        items.map(({ productId, status, price }) => [productId, price?.finalMinor ?? status]),
      ),
    };
  };
  try {
    for (const adapter of Object.values(ADAPTERS)) {
      const { code: region, currency } = adapter.regions[0];
      const offer = (productId: string, finalMinor: number, saleEndsAt?: number) => ({
        productId,
        status: "priced" as const,
        currency,
        initialMinor: 2000,
        finalMinor,
        discountPercent: finalMinor === 2000 ? 0 : 50,
        saleEndsAt,
      });
      await applyOffers(env, adapter, {
        region,
        checkKey: "sale-end",
        offers: [offer("dated", 1000, end), offer("undated", 1000), offer("ordinary", 2000)],
        unconfirmedIds: [],
        rawResponses: [],
        bodyHash: "sale-end",
        fetchedAt: start,
      });
      const path = `/v1/prices/${adapter.store}?region=${region}`;
      const onSale = { dated: 1000, undated: 1000, ordinary: 2000 };
      clock.mockReturnValue(end - 30_000);
      expect(await read(path, origin), adapter.store).toMatchObject(onSale);
      for (const at of [end - 1, end, end + 1]) {
        clock.mockReturnValue(at);
        const expected = at < end ? onSale : { ...onSale, dated: "stale" };
        expect(await read(path, origin), `${adapter.store} reused ${at - end}`).toMatchObject({
          ...expected,
          cache: at < end ? "isolate" : "miss",
        });
        expect(
          await read(path, `https://${crypto.randomUUID()}.test`),
          `${adapter.store} fresh ${at - end}`,
        ).toMatchObject({ ...expected, cache: "miss" });
      }
    }
  } finally {
    clock.mockRestore();
  }
});
