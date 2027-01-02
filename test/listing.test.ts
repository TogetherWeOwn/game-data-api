import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { bucketCheckKey, bucketOf, DAY_MS, HOUR_MS } from "../src/prices/engine";
import { BLOCK_BACKOFF_MS, getStoreHealth } from "../src/prices/health";
import { priceHealth } from "../src/prices/overview";
import {
  applyOffers,
  MAX_BODY_BYTES,
  type DayCounters,
  type RecordRefreshDay,
} from "../src/prices/refresh";
import {
  CANARY_GATE_RUNS,
  canaryGateOpen,
  dueListingMessages,
  dueListingWork,
  nextCanaryState,
  refreshListingEntry,
  type EntryFetcher,
  runCanary,
} from "../src/prices/listing";
import {
  dispatchListings,
  LISTING_DISPATCH,
  wakeListingDispatch,
} from "../src/prices/listing-dispatch";
import {
  FetchFailure,
  type BatchAdapter,
  type ListingAdapter,
  type PlanEntry,
  type PriceDetailMessage,
  type PriceListingMessage,
} from "../src/prices/types";
import { isStoreSaleActive } from "../src/prices/sale-calendar";
import { runScheduler } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import { handleQueue } from "../src/queue";
import { discoverCanary } from "../src/stores/discover/adapter";
import { dreamgameAdapter } from "../src/stores/dreamgame/adapter";
import { pageEntry as dreamgamePage } from "../src/stores/dreamgame/plan";
import { eaAdapter, eaDetailRequest, eaListingPage } from "../src/stores/ea";
import { gamersgateAdapter } from "../src/stores/gamersgate/adapter";
import { gamersgatePageEntry } from "../src/stores/gamersgate/plan";
import { GOG_CANARY_ENTRY, gogAdapter } from "../src/stores/gog/adapter";
import { gogListingKey, gogListingUrl } from "../src/stores/gog/plan";
import { macGameStoreAdapter } from "../src/stores/macgamestore/adapter";
import { macGameStoreDetailEntry } from "../src/stores/macgamestore/plan";
import { psnAdapter } from "../src/stores/psn/adapter";
import { twoGameShardEntry } from "../src/stores/twogame/plan";
import { ubisoftAdapter, ubisoftIndexEntries } from "../src/stores/ubisoft";
import eaDetail from "./fixtures/ea/game-battlefield-1-us.json";
import dreamgameGames from "./fixtures/dreamgame/games_p2.html?raw";
import gamersgateGames from "./fixtures/gamersgate/games_p1.json";
import promoPage from "./fixtures/gog/product_page_promo_snippet.html?raw";
import usGame from "./fixtures/gog/catalog_us_usd_game.json";
import psnProduct from "./fixtures/psn/product-en-us-sale.json";
import twoGameShard from "./fixtures/twogame/en-us-shard34-full.json";

const t0 = Date.parse("2026-12-02T12:00:00Z");

function fullPage(): typeof usGame {
  const page = structuredClone(usGame);
  for (let index = page.products.length; index < 100; index += 1) {
    page.products.push({
      ...structuredClone(usGame.products[1]),
      id: String(2_000_000_000 + index),
      slug: `copy_${index}`,
    });
  }
  return page;
}
const gamePage1 = fullPage();
const us = { code: "us", currency: "USD" };

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "store_health",
      "store_canary",
      "job_lease",
      "store_product_slug",
      "listing_dispatch",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

function capturingEnv() {
  const sent: unknown[] = [];
  const wake = vi.fn(async () => {});
  const queue = {
    send: wake,
    sendBatch: async (batch: { body: unknown }[]) => void sent.push(...batch.map((m) => m.body)),
  };
  return { sent, wake, env: { ...env, REFRESH_QUEUE: queue as unknown as Queue } };
}

function respond(routes: Record<string, unknown>, calls: string[] = []): EntryFetcher {
  return async ({ url }) => {
    calls.push(url);
    const body = Object.hasOwn(routes, url) ? routes[url] : routes["*"];
    if (body instanceof Response) return body;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
  };
}

function firstPage(scheduledAt = t0): PriceListingMessage {
  return {
    kind: "price.listing",
    store: "gog",
    region: "us",
    entry: { key: gogListingKey(us, "game", 1), url: gogListingUrl(us, "game", 1) },
    sweep: "full",
    sweepAt: scheduledAt,
    first: true,
  };
}

async function count(sql: string): Promise<number> {
  return (await env.DB.prepare(sql).first<number>("n")) ?? 0;
}

it("maps EA game and edition IDs from price sweeps and detail reads", async () => {
  const { env: queued } = capturingEnv();
  const metadata = { first_release_date: null, genres: [], platforms: ["PC (Microsoft Windows)"] };
  await importIgdbGames(env.DB, [
    { external_id: "3754", name: "Alchemy", metadata, external_ids: [] },
    { external_id: "337805", name: "Alchemy", metadata, external_ids: [] },
    { external_id: "1877", name: "Battlefield 1", metadata, external_ids: [] },
  ]);
  const alchemyId = "alchemy/alchemy";
  const bf1Id = "battlefield/battlefield-1";
  const listing = eaListingPage(us, 0, "recheck");
  const alchemy = eaDetailRequest(alchemyId, us);
  const bf1 = eaDetailRequest(bf1Id, us);
  const fetcher = respond({
    [listing.url]: {
      totalItems: 1,
      items: [
        {
          slug: "alchemy",
          franchiseSlug: "alchemy",
          title: "Alchemy™",
          price: {
            displayTotal: "$9.99",
            displayTotalWithDiscount: "$9.99",
            discountPercentage: 0,
            currency: "USD",
          },
        },
      ],
    },
    [alchemy.url]: { ...eaDetail, slug: "alchemy", name: "Alchemy™" },
    [bf1.url]: eaDetail,
  });
  const job = { store: "ea", region: "us", sweepAt: t0 };
  await refreshListingEntry(
    queued,
    eaAdapter,
    { ...job, kind: "price.listing", entry: listing, sweep: "hot", first: true },
    fetcher,
    () => t0,
  );
  await refreshListingEntry(
    queued,
    eaAdapter,
    { ...job, kind: "price.listing", entry: alchemy, sweep: "hot", first: false },
    fetcher,
    () => t0,
  );
  await refreshListingEntry(
    queued,
    eaAdapter,
    { ...job, kind: "price.detail", entry: bf1 },
    fetcher,
    () => t0,
  );

  const alchemyGame = await resolveExternalGameId(env.DB, "igdb", "3754");
  const bf1Game = await resolveExternalGameId(env.DB, "igdb", "1877");
  expect(alchemyGame).toBeTruthy();
  expect(bf1Game).toBeTruthy();
  expect(await resolveExternalGameId(env.DB, "ea", alchemyId)).toBe(alchemyGame);
  expect(await resolveExternalGameId(env.DB, "ea", `${alchemyId}:standard`)).toBe(alchemyGame);
  expect(await resolveExternalGameId(env.DB, "ea", `${bf1Id}:standard`)).toBe(bf1Game);
  expect(await resolveExternalGameId(env.DB, "ea", `${bf1Id}/battlefield-1-battlepack`)).toBeNull();
});

describe("refreshListingEntry (GOG)", () => {
  it("writes the first page and spreads its sweep follow-ups over minute-spaced batches", async () => {
    const { env: queued, sent, wake } = capturingEnv();
    const fetcher = respond({ "*": gamePage1 });
    const outcome = await refreshListingEntry(queued, gogAdapter, firstPage(), fetcher, () => t0);
    expect(outcome).toMatchObject({
      result: "written",
      storeCalls: 1,
      productsChecked: 100,
      changes: 100,
    });
    expect(outcome.next).toHaveLength(66);
    expect(sent).toEqual([]);
    expect(wake).toHaveBeenCalledWith({ kind: LISTING_DISPATCH }, { delaySeconds: 60 });
    expect((await dispatchListings(queued, t0 + 60_000)).sent).toBe(24);
    expect((await dispatchListings(queued, t0 + 119_999)).sent).toBe(0);
    expect((await dispatchListings(queued, t0 + 120_000)).sent).toBe(24);
    expect((await dispatchListings(queued, t0 + 180_000)).sent).toBe(18);
    const expected = outcome.next.map((entry) => ({ ...firstPage(), entry, first: false }));
    expect(sent).toHaveLength(expected.length);
    expect(sent).toEqual(expect.arrayContaining(expected));
    const row = await env.DB.prepare(
      "SELECT * FROM price_current WHERE store = 'gog' AND product_id = '1207658787'",
    ).first();
    expect(row).toMatchObject({
      final_minor: 249,
      initial_minor: 999,
      currency: "USD",
      region: "us",
    });

    const replay = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      fetcher,
      () => t0 + 180_000,
    );
    expect(replay).toMatchObject({
      result: "unchanged",
      changes: 0,
      priceRowsWritten: 0,
      next: [],
    });
    expect((await dispatchListings(queued, t0 + 240_000)).sent).toBe(0);

    const next = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(t0 + 6 * HOUR_MS),
      fetcher,
      () => t0 + 6 * HOUR_MS,
    );
    expect(next.next).toHaveLength(66);
  });

  it("writes one snapshot when one price on the page changes", async () => {
    const { env: queued } = capturingEnv();
    await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": gamePage1 }),
      () => t0,
    );
    const cheaper = structuredClone(gamePage1);
    cheaper.products[1].price = {
      final: "$14.99",
      base: "$29.99",
      discount: "-50%",
      finalMoney: { amount: "14.99", currency: "USD", discount: "15.00" },
      baseMoney: { amount: "29.99", currency: "USD" },
    };
    const outcome = await refreshListingEntry(
      queued,
      gogAdapter,
      { ...firstPage(), first: false },
      respond({ "*": cheaper }),
      () => t0 + HOUR_MS,
    );
    expect(outcome).toMatchObject({ result: "written", changes: 1 });
    expect(await count("SELECT COUNT(*) AS n FROM game_price_snapshot WHERE store = 'gog'")).toBe(
      101,
    );
  });

  it("revalidates only the matching listing request and still plans its follow-ups", async () => {
    const { env: queued } = capturingEnv();
    const entry = { ...firstPage().entry, init: { headers: { "Accept-Language": "en-US" } } };
    const modified = "Wed, 02 Dec 2026 11:00:00 GMT";
    const original: EntryFetcher = async (request) => {
      expect(request.init?.headers?.["If-Modified-Since"]).toBeUndefined();
      return Response.json(gamePage1, {
        headers: { "Last-Modified": modified, Vary: "Accept-Language" },
      });
    };
    await refreshListingEntry(queued, gogAdapter, { ...firstPage(), entry }, original, () => t0);
    const replay: EntryFetcher = async (request) => {
      expect(request.init?.headers).toEqual({
        "Accept-Language": "en-US",
        "If-Modified-Since": modified,
      });
      return new Response(null, { status: 304 });
    };
    const nextAt = t0 + HOUR_MS;
    const outcome = await refreshListingEntry(
      queued,
      gogAdapter,
      { ...firstPage(nextAt), entry },
      replay,
      () => nextAt,
    );
    expect(outcome).toMatchObject({
      result: "unchanged",
      changes: 0,
      priceRowsWritten: 0,
      storeCalls: 1,
    });
    expect(outcome.next).toHaveLength(66);

    const french = { ...entry, init: { headers: { "Accept-Language": "fr-FR" } } };
    const frenchOutcome = await refreshListingEntry(
      queued,
      gogAdapter,
      { ...firstPage(nextAt + HOUR_MS), entry: french },
      original,
      () => nextAt + HOUR_MS,
    );
    expect(frenchOutcome).toMatchObject({ result: "unchanged", changes: 0, storeCalls: 1 });
  });

  it("backs the store off on HTTP 403 and on a page whose prices vanished", async () => {
    const { env: queued } = capturingEnv();
    const forbidden = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": new Response("denied", { status: 403 }) }),
      () => t0,
    );
    expect(forbidden.result).toBe("blocked");
    expect(
      await env.DB.prepare(
        "SELECT state, last_signal FROM store_health WHERE store = 'gog'",
      ).first(),
    ).toEqual({
      state: "blocked",
      last_signal: "http_403",
    });
    const skipped = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": gamePage1 }),
      () => t0 + 60_000,
    );
    expect(skipped.result).toBe("skipped_backoff");

    // GOG answers an unsupported currency with `price: null` everywhere: a block, not "no price".
    await env.DB.prepare("DELETE FROM store_health").run();
    const priceless = structuredClone(gamePage1);
    for (const product of priceless.products) (product as { price: unknown }).price = null;
    const garbled = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": priceless }),
      () => t0,
    );
    expect(garbled.result).toBe("blocked");
    expect(await count("SELECT COUNT(*) AS n FROM price_current WHERE store = 'gog'")).toBe(0);
  });

  it("counts one outage once when two reads overlap, and a failure after the back-off again", async () => {
    const { env: queued } = capturingEnv();
    const outage: EntryFetcher = async () => new Response("", { status: 503 });
    const read = (at: number, fetcher: EntryFetcher) =>
      refreshListingEntry(queued, gogAdapter, firstPage(), fetcher, () => at);
    const outer = await read(t0 + 1_000, async (entry) => {
      expect((await read(t0, outage)).result).toBe("blocked");
      return outage(entry);
    });
    expect(outer.result).toBe("blocked");
    const until = t0 + BLOCK_BACKOFF_MS[0];
    expect(await getStoreHealth(env.DB, "gog")).toMatchObject({
      consecutive_blocks: 1,
      blocked_until: until,
    });

    expect((await read(until, outage)).result).toBe("blocked");
    expect(await getStoreHealth(env.DB, "gog")).toMatchObject({
      consecutive_blocks: 2,
      blocked_until: until + BLOCK_BACKOFF_MS[1],
    });
  });

  it("fails a truncated page instead of ending the sweep, and accepts an empty partition", async () => {
    const { env: queued } = capturingEnv();
    const short = { ...gamePage1, products: gamePage1.products.slice(0, 40) };
    await expect(
      refreshListingEntry(queued, gogAdapter, firstPage(), respond({ "*": short }), () => t0),
    ).rejects.toThrow("short_page");
    const shrunk = { ...gamePage1, productCount: 50 };
    await expect(
      refreshListingEntry(queued, gogAdapter, firstPage(), respond({ "*": shrunk }), () => t0),
    ).rejects.toThrow("short_page");
    const empty = { ...usGame, productCount: 0, pages: 0, products: [] };
    const outcome = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": empty }),
      () => t0,
    );
    expect(outcome).toMatchObject({ result: "unchanged", next: [] });
  });
});

it.each([200, 409])(
  "finishes a retired 2Game shard delivery when the replacement responds %i",
  async (statusCode) => {
    const { env: queued } = capturingEnv();
    const old = twoGameShardEntry(us, "a".repeat(64), 34);
    const current = twoGameShardEntry(us, twoGameShard.release, 34);
    const at = twoGameShard.prices.release.generatedAt * 1000;
    await env.DB.prepare(`INSERT INTO store_canary
    (store, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('2game', ?1, ?1, 6, 6, ?1)`)
      .bind(at)
      .run();
    const body: PriceListingMessage = {
      kind: "price.listing",
      store: "2game",
      region: "us",
      entry: old,
      sweep: "full",
      sweepAt: at,
      first: false,
    };
    const ack = vi.fn(),
      retry = vi.fn();
    const fetchEntry = vi
      .fn<EntryFetcher>()
      .mockResolvedValueOnce(
        Response.json({ status: "stale", current: twoGameShard.release }, { status: 409 }),
      )
      .mockResolvedValueOnce(
        statusCode === 200
          ? Response.json(twoGameShard)
          : Response.json({ status: "stale", current: "b".repeat(64) }, { status: 409 }),
      );
    const batch = {
      messages: [{ body, ack, retry, attempts: 1 }],
    } as unknown as MessageBatch<unknown>;
    await handleQueue(batch, queued, { fetcher: (url) => fetch(url), now: () => at, fetchEntry });
    expect(fetchEntry.mock.calls.map(([entry]) => entry)).toEqual([old, current]);
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    const prices = await count("SELECT COUNT(*) AS n FROM price_current WHERE store = '2game'");
    if (statusCode === 200) expect(prices).toBeGreaterThan(0);
    else expect(prices).toBe(0);
  },
);

it("keeps a DreamGame sweep healthy when a previously priced page is past the new end", async () => {
  const message: PriceListingMessage = {
    kind: "price.listing",
    store: "dreamgame",
    region: us.code,
    sweep: "full",
    sweepAt: t0,
    first: false,
    entry: dreamgamePage(us, "full", 2),
  };
  expect(
    await refreshListingEntry(
      env,
      dreamgameAdapter,
      message,
      respond({ "*": dreamgameGames }),
      () => t0,
    ),
  ).toMatchObject({
    result: "written",
  });
  const shrunk = `<html><script>this.Model = ${JSON.stringify({
    Products: [],
    PagingFilteringContext: { TotalItems: 24, TotalPages: 1, PageNumber: 2, PageSize: 24 },
  })};</script></html>`;
  const later = { ...message, sweepAt: t0 + HOUR_MS };
  expect(
    await refreshListingEntry(
      env,
      dreamgameAdapter,
      later,
      respond({ "*": shrunk }),
      () => later.sweepAt,
    ),
  ).toMatchObject({
    result: "unchanged",
    changes: 0,
    next: [],
  });
  expect(await count("SELECT COUNT(*) AS n FROM store_health WHERE store = 'dreamgame'")).toBe(0);
  expect(
    await env.DB.prepare("SELECT last_success_at FROM price_check WHERE store = 'dreamgame'").first(
      "last_success_at",
    ),
  ).toBe(later.sweepAt);
});

it("stores exact GamersGate cents and never a discount from a misgrouped regular price", async () => {
  const page = structuredClone(gamersgateGames);
  const price = (index: number, raw_price: string, shown: string, baseprice: string) =>
    Object.assign(page.catalog[index], { raw_price, price: shown, baseprice });
  price(0, "37.99", "$37.99", "$37,99");
  price(1, "37.99", "$37.99", "$37.99");
  price(2, "3799.00", "$3,799.00", "$3,799.00");
  price(3, "37.99", "$37.99", "$3,799.00");
  price(4, "3799", "$37,99", "$3,799.00");
  const outcome = await refreshListingEntry(
    env,
    gamersgateAdapter,
    {
      kind: "price.listing",
      store: "gamersgate",
      region: us.code,
      sweep: "full",
      sweepAt: t0,
      first: true,
      entry: gamersgatePageEntry(us, "full", 1),
    },
    respond({ "*": page }),
    () => t0,
  );
  expect(outcome).toMatchObject({ result: "written", productsChecked: 11, rejected: 2 });
  const { results } = await env.DB.prepare(
    "SELECT product_id, initial_minor, final_minor, discount_percent FROM price_current WHERE store = 'gamersgate'",
  ).all();
  const stored = new Map(results.map(({ product_id, ...row }) => [product_id, row]));
  const row = (initial_minor: number, final_minor: number, discount_percent: number) => ({
    initial_minor,
    final_minor,
    discount_percent,
  });
  const id = (index: number) => String(page.catalog[index].id);
  expect(stored.size).toBe(9);
  expect(stored.has(id(0))).toBe(false);
  expect(stored.get(id(1))).toEqual(row(3799, 3799, 0));
  expect(stored.get(id(2))).toEqual(row(379900, 379900, 0));
  expect(stored.get(id(3))).toEqual(row(379900, 3799, 99));
  expect(stored.has(id(4))).toBe(false);
});

describe("canary gate", () => {
  it("opens after 6 passing runs in a row and stays open", () => {
    let state = nextCanaryState(null, "gog", true, null, t0);
    expect(state).toMatchObject({
      streak_started_at: t0,
      streak_runs: 1,
      enabled_at: null,
      runs: 1,
      passes: 1,
    });
    for (let run = 2; run < CANARY_GATE_RUNS; run += 1) {
      state = nextCanaryState(state, "gog", true, null, t0 + (run - 1) * HOUR_MS);
      expect(state).toMatchObject({ streak_runs: run, enabled_at: null });
    }
    const sixth = t0 + (CANARY_GATE_RUNS - 1) * HOUR_MS;
    state = nextCanaryState(state, "gog", true, null, sixth);
    expect(state).toMatchObject({ streak_runs: 6, enabled_at: sixth });
    state = nextCanaryState(state, "gog", false, "boom", sixth + 6 * HOUR_MS);
    expect(state).toMatchObject({
      streak_started_at: null,
      streak_runs: 0,
      last_failure: "boom",
      enabled_at: sixth,
    });
  });

  it("counts one pass per UTC hour, so a backlog draining in minutes cannot open the gate", () => {
    let state = nextCanaryState(null, "gog", true, null, t0);
    for (let minute = 1; minute < 50; minute += 5)
      state = nextCanaryState(state, "gog", true, null, t0 + minute * 60_000);
    expect(state).toMatchObject({ streak_runs: 1, passes: 11, enabled_at: null });
    state = nextCanaryState(state, "gog", true, null, t0 + HOUR_MS);
    expect(state.streak_runs).toBe(2);
  });

  it("counts a redelivered run (same scheduled hour) once, and overlapping runs of distinct hours without losing either", () => {
    let state = nextCanaryState(null, "gog", true, null, t0 + 60_000, t0);
    state = nextCanaryState(state, "gog", true, null, t0 + HOUR_MS + 60_000, t0);
    expect(state).toMatchObject({ streak_runs: 1, passes: 2 });
    state = nextCanaryState(state, "gog", true, null, t0 + 2 * HOUR_MS + 10 * 60_000, t0 + HOUR_MS);
    state = nextCanaryState(
      state,
      "gog",
      true,
      null,
      t0 + 2 * HOUR_MS + 20 * 60_000,
      t0 + 2 * HOUR_MS,
    );
    expect(state).toMatchObject({ streak_runs: 2, passes: 4, streak_started_at: t0 + 60_000 });
  });

  it("closes the gate when a failure from a slot the opening streak covered lands late", () => {
    let state = nextCanaryState(null, "gog", true, null, t0);
    for (let run = 1; run < 6; run += 1)
      state = nextCanaryState(state, "gog", true, null, t0 + run * HOUR_MS);
    const openedAt = t0 + 5 * HOUR_MS;
    expect(state.enabled_at).toBe(openedAt);
    expect(
      nextCanaryState(state, "gog", false, "late", openedAt + 60_000, openedAt - HOUR_MS)
        .enabled_at,
    ).toBeNull();
    expect(
      nextCanaryState(state, "gog", false, "later", openedAt + 6 * HOUR_MS, openedAt + 6 * HOUR_MS)
        .enabled_at,
    ).toBe(openedAt);
  });

  it("never counts a delayed pass scheduled at or before a failed slot", () => {
    let state = nextCanaryState(null, "gog", false, "x", t0 + 60_000, t0);
    state = nextCanaryState(state, "gog", true, null, t0 + 2 * 60_000, t0 - HOUR_MS);
    expect(state).toMatchObject({ streak_started_at: null, streak_runs: 0, passes: 1 });
    for (let run = 1; run <= 5; run += 1)
      state = nextCanaryState(state, "gog", true, null, t0 + run * HOUR_MS);
    expect(state).toMatchObject({ streak_runs: 5, enabled_at: null });
  });

  it("restarts the streak after a failure or a long silence", () => {
    let state = nextCanaryState(null, "gog", true, null, t0);
    state = nextCanaryState(state, "gog", true, null, t0 + HOUR_MS);
    state = nextCanaryState(state, "gog", false, "x", t0 + 2 * HOUR_MS);
    state = nextCanaryState(state, "gog", true, null, t0 + 3 * HOUR_MS);
    expect(state).toMatchObject({ streak_started_at: t0 + 3 * HOUR_MS, streak_runs: 1 });
    state = nextCanaryState(state, "gog", true, null, t0 + 4 * HOUR_MS);
    expect(state.streak_runs).toBe(2);
    state = nextCanaryState(state, "gog", true, null, t0 + 6 * HOUR_MS);
    expect(state).toMatchObject({
      streak_started_at: t0 + 6 * HOUR_MS,
      streak_runs: 1,
      enabled_at: null,
    });
    state = nextCanaryState(state, "gog", true, null, t0 + 18 * HOUR_MS);
    expect(state).toMatchObject({
      streak_started_at: t0 + 18 * HOUR_MS,
      streak_runs: 1,
      enabled_at: null,
    });
  });

  it("does not open the gate over an unresolved slot, and an open gate tolerates its 6 h cadence", () => {
    let state = nextCanaryState(null, "gog", true, null, t0);
    for (let run = 1; run < 5; run += 1)
      state = nextCanaryState(state, "gog", true, null, t0 + run * HOUR_MS);
    state = nextCanaryState(state, "gog", true, null, t0 + 6 * HOUR_MS);
    expect(state).toMatchObject({ streak_runs: 1, enabled_at: null });
    state = nextCanaryState(state, "gog", true, null, t0 + 6 * HOUR_MS + 60_000, t0 + 5 * HOUR_MS);
    expect(state).toMatchObject({ streak_runs: 1, enabled_at: null });
    for (let run = 7; run <= 11; run += 1)
      state = nextCanaryState(state, "gog", true, null, t0 + run * HOUR_MS);
    expect(state).toMatchObject({ streak_runs: 6, enabled_at: t0 + 11 * HOUR_MS });
    state = nextCanaryState(state, "gog", true, null, t0 + 17 * HOUR_MS);
    expect(state).toMatchObject({ streak_runs: 7, enabled_at: t0 + 11 * HOUR_MS });
  });
});

function canaryFixtures(n: number) {
  const template = usGame.products[0];
  const products = Array.from({ length: n }, (_, index) => ({
    ...structuredClone(template),
    id: String(1000 + index),
  }));
  const page = { ...usGame, products };
  const items = products.map((product) => ({
    _embedded: {
      product: { id: Number(product.id) },
      prices: [{ currency: { code: "USD" }, basePrice: "999 USD", finalPrice: "249 USD" }],
    },
  }));
  return { page, prices: { _embedded: { items } } };
}

it("skips Discover's USD-only cards but fails a mostly USD page", async () => {
  const canary = (usdCards: number, malformed = false, foreignCurrency = "USD") =>
    discoverCanary(async ({ productUuid }) => {
      if (productUuid) {
        return JSON.stringify({
          sellableProductDetail: {
            productId: productUuid,
            skus: [
              {
                availableCountries: ["DE"],
                pricing: { currency: "EUR", price: 999, finalPrice: 999 },
              },
            ],
          },
        });
      }
      return JSON.stringify({
        totalElements: 600,
        size: 120,
        content: Array.from({ length: 120 }, (_, i) => ({
          alias: `game-${i}`,
          name: malformed && i === 119 ? "" : `Game ${i}`,
          productId: `12345678-0000-4000-8000-${String(i).padStart(12, "0")}`,
          pricing: i < usdCards ? { currency: foreignCurrency, discount: 50 } : { currency: "EUR" },
        })),
      });
    }, t0);

  expect(await canary(5)).toEqual({ failures: [], storeCalls: 4, productsChecked: 120 });
  expect((await canary(65)).failures).not.toEqual([]);
  expect((await canary(5, true)).failures).not.toEqual([]);
  expect((await canary(5, false, "CAD")).failures).toEqual(["5 rejected: currency CAD for EUR"]);
});

describe("runCanary (GOG)", () => {
  it("passes when the listing agrees with GOG's price API", async () => {
    const { page, prices } = canaryFixtures(60);
    const calls: string[] = [];
    const fetcher = respond({ [GOG_CANARY_ENTRY.url]: page, "*": prices }, calls);
    const outcome = await runCanary(
      env,
      gogAdapter,
      { kind: "price.canary", store: "gog", scheduledAt: t0 },
      fetcher,
      () => t0,
    );
    expect(outcome).toMatchObject({
      passed: true,
      failures: [],
      storeCalls: 2,
      productsChecked: 60,
      enabledAt: null,
    });
    expect(calls[1]).toMatch(
      /^https:\/\/api\.gog\.com\/products\/prices\?countryCode=US&ids=1000,1001,/,
    );
    expect(
      await env.DB.prepare(
        "SELECT passes, streak_started_at FROM store_canary WHERE store = 'gog'",
      ).first(),
    ).toEqual({
      passes: 1,
      streak_started_at: t0,
    });
  });

  it("counts an outage shared with a listing read once, and a failure after the back-off again", async () => {
    const { env: queued } = capturingEnv();
    const outage: EntryFetcher = async () => new Response("", { status: 503 });
    const canary = (scheduledAt: number, fetcher: EntryFetcher) =>
      runCanary(
        env,
        gogAdapter,
        { kind: "price.canary", store: "gog", scheduledAt },
        fetcher,
        () => scheduledAt + 1_000,
      );
    const shared = await canary(t0, async (entry) => {
      await refreshListingEntry(queued, gogAdapter, firstPage(), outage, () => t0);
      return outage(entry);
    });
    expect(shared.failures).toEqual(["http_503"]);
    expect(await getStoreHealth(env.DB, "gog")).toMatchObject({
      consecutive_blocks: 1,
      blocked_until: t0 + BLOCK_BACKOFF_MS[0],
      last_signal: "http_503",
    });

    const next = t0 + HOUR_MS;
    expect((await canary(next, outage)).failures).toEqual(["http_503"]);
    expect(await getStoreHealth(env.DB, "gog")).toMatchObject({
      consecutive_blocks: 2,
      blocked_until: next + 1_000 + BLOCK_BACKOFF_MS[1],
      last_signal: "canary_http_503",
    });
  });

  it("fails on a single price disagreement and resets the streak", async () => {
    const { page, prices } = canaryFixtures(60);
    prices._embedded.items[7]._embedded.prices[0].finalPrice = "199 USD";
    const fetcher = respond({ [GOG_CANARY_ENTRY.url]: page, "*": prices });
    const outcome = await runCanary(
      env,
      gogAdapter,
      { kind: "price.canary", store: "gog", scheduledAt: t0 },
      fetcher,
      () => t0,
    );
    expect(outcome.passed).toBe(false);
    expect(outcome.failures).toEqual(["1007: listing 999/249, price API 999/199"]);
  });

  it("records a late failure even after a later pass, and never opens the gate over it", async () => {
    const { page, prices } = canaryFixtures(60);
    const good = respond({ [GOG_CANARY_ENTRY.url]: page, "*": prices });
    const bad = respond({ "*": new Response("oops", { status: 500 }) });
    await env.DB.prepare("DELETE FROM store_canary WHERE store = 'gog'").run();
    for (let run = 0; run < 5; run += 1) {
      const scheduledAt = t0 + run * HOUR_MS;
      await runCanary(
        env,
        gogAdapter,
        { kind: "price.canary", store: "gog", scheduledAt },
        good,
        () => scheduledAt + 60_000,
      );
    }
    const seventh = await runCanary(
      env,
      gogAdapter,
      { kind: "price.canary", store: "gog", scheduledAt: t0 + 6 * HOUR_MS },
      good,
      () => t0 + 6 * HOUR_MS + 60_000,
    );
    expect(seventh.enabledAt).toBeNull();
    const sixth = await runCanary(
      env,
      gogAdapter,
      { kind: "price.canary", store: "gog", scheduledAt: t0 + 5 * HOUR_MS },
      bad,
      () => t0 + 6 * HOUR_MS + 120_000,
    );
    expect(sixth.passed).toBe(false);
    expect(
      await env.DB.prepare(
        "SELECT streak_runs, streak_started_at, enabled_at FROM store_canary WHERE store = 'gog'",
      ).first(),
    ).toEqual({
      streak_runs: 0,
      streak_started_at: null,
      enabled_at: null,
    });
  });

  it("records a blocked canary as a store block", async () => {
    const fetcher = respond({ "*": new Response("busy", { status: 429 }) });
    const outcome = await runCanary(
      env,
      gogAdapter,
      { kind: "price.canary", store: "gog", scheduledAt: t0 },
      fetcher,
      () => t0,
    );
    expect(outcome).toMatchObject({ passed: false, failures: ["http_429"] });
    expect(
      await env.DB.prepare("SELECT state FROM store_health WHERE store = 'gog'").first("state"),
    ).toBe("blocked");
  });
});

describe("dueListingMessages", () => {
  it("takes Steam from six-hour slots to hourly sale slots and back without pausing sweeps", async () => {
    const opens = Date.parse("2026-12-17T18:00:00Z");
    const closes = Date.parse("2027-01-04T18:00:00Z");
    expect(await isStoreSaleActive(env.DB, "steam", opens - 1)).toBe(false);
    expect(await isStoreSaleActive(env.DB, "steam", opens)).toBe(true);
    expect(await isStoreSaleActive(env.DB, "steam", closes - 1)).toBe(true);
    expect(await isStoreSaleActive(env.DB, "steam", closes)).toBe(false);
    expect(await isStoreSaleActive(env.DB, "gog", opens)).toBe(false);

    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('steam', ?1, ?1, 6, 6, ?1)",
    )
      .bind(opens - 12 * HOUR_MS)
      .run();
    const adapter: BatchAdapter = {
      ...steamAdapter,
      regions: [us],
      hotSweepEveryMs: HOUR_MS,
      hotListingPlan: () => [{ key: "steam:hot", url: "https://store.steampowered.com/search/" }],
    };
    const kinds = async (now: number) =>
      (await dueListingMessages(env, adapter, now)).messages.map((message) => message.kind);
    expect(await kinds(opens - 6 * HOUR_MS)).toEqual(["price.canary", "price.listing"]);
    expect(await kinds(opens - HOUR_MS)).toEqual(["price.listing"]);
    expect(await kinds(opens)).toEqual(["price.canary", "price.listing"]);
    expect(await kinds(opens + 30 * 60_000)).toEqual([]);
    expect(await kinds(opens + HOUR_MS)).toEqual(["price.canary", "price.listing"]);
    expect(await kinds(closes - HOUR_MS)).toEqual(["price.canary", "price.listing"]);
    expect(await kinds(closes)).toEqual(["price.canary", "price.listing"]);
    expect(await kinds(closes + HOUR_MS)).toEqual(["price.listing"]);
    expect(await kinds(closes + 6 * HOUR_MS)).toEqual(["price.canary", "price.listing"]);
  });

  it("queues only the canary until the gate opens, then one sweep per region per period", async () => {
    expect((await dueListingMessages(env, gogAdapter, t0)).messages).toEqual([
      { kind: "price.canary", store: "gog", scheduledAt: t0 },
    ]);
    expect((await dueListingMessages(env, gogAdapter, t0 + 30 * 60_000)).messages).toEqual([]);
    expect((await dueListingMessages(env, gogAdapter, t0 + HOUR_MS)).messages).toEqual([
      { kind: "price.canary", store: "gog", scheduledAt: t0 + HOUR_MS },
    ]);

    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, streak_runs, enabled_at) VALUES ('gog', ?1, ?2, ?2, 6, 6, 6, ?2)",
    )
      .bind(t0 - DAY_MS, t0)
      .run();
    const due = await dueListingMessages(env, gogAdapter, t0 + 2 * HOUR_MS);
    expect(due.messages[0]).toEqual({
      kind: "price.canary",
      store: "gog",
      scheduledAt: t0 + 2 * HOUR_MS,
    });
    expect(due.messages.slice(1)).toHaveLength(18);
    expect(due.messages.slice(1).every((m) => m.kind === "price.listing" && m.first)).toBe(true);
    expect((await dueListingMessages(env, gogAdapter, t0 + 3 * HOUR_MS)).messages).toEqual([]);
  });
});

const fakeAdapter: ListingAdapter = {
  store: "fake",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: [us],
  productIdPattern: /^[a-z]+$/,
  productUrl: (id) => `https://store.test/product/${id}`,
  sweepEveryMs: 6 * HOUR_MS,
  listingPlan: () => [{ key: "fake:us:1", url: "https://store.test/list?page=1" }],
  classify: ({ status }) =>
    status === 418 ? "broken" : status === 302 ? "blocked" : status === 204 ? "empty" : "ok",
  parseListing: (body) => JSON.parse(body),
  detailRequest: (id) => ({
    key: `fake:detail:${id}`,
    url: `https://store.test/product/${id}`,
    init: { method: "POST", headers: { "x-locale": "en-US" }, body: `{"id":"${id}"}` },
  }),
  parseDetail: (body) => JSON.parse(body),
  canary: async () => ({ failures: [], storeCalls: 0, productsChecked: 0 }),
};

const priced = (productId: string, finalMinor: number) => ({
  productId,
  status: "priced",
  currency: "USD",
  initialMinor: 1999,
  finalMinor,
  discountPercent: Math.round(((1999 - finalMinor) * 100) / 1999),
});

describe("price_stale_alert", () => {
  async function schedule(now: number) {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());
    await runScheduler(capturingEnv().env, now);
    return error.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.event === "price_stale_alert");
  }

  async function confirm(
    adapter: ListingAdapter | BatchAdapter,
    checkKey: string,
    productId: string,
  ) {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES (?1, ?2, ?2)",
    )
      .bind(adapter.store, t0 - 2 * DAY_MS)
      .run();
    await applyOffers(env, adapter, {
      region: "us",
      checkKey,
      fetchedAt: t0,
      offers: [{ ...priced(productId, 999), status: "priced" }],
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: "confirmed",
    });
  }

  it("stays quiet with a leftover check and a confirmed current price", async () => {
    await confirm(eaAdapter, "ea:list:us:0", "alchemy/alchemy");
    await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at)
      VALUES ('ea', 'us', 'ea:game:us:retired/game', ?1, ?1)`)
      .bind(t0 - 2 * DAY_MS)
      .run();
    expect((await priceHealth(env, t0)).ea.price_freshness).toBe("fresh");
    expect(await schedule(t0)).toEqual([]);
  });

  it("distinguishes dead regions from leftover checks in a fresh region", async () => {
    await confirm(eaAdapter, "ea:list:us:0", "alchemy/alchemy");
    await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at)
      VALUES ('ea', 'us', 'ea:game:us:retired/game', ?1, ?1),
             ('ea', 'de', 'ea:list:de:0', ?1, ?1)`)
      .bind(t0 - 2 * DAY_MS)
      .run();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    expect(await schedule(t0)).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "price_schedule",
        store: "ea",
        priceFreshness: "fresh",
        staleRegions: expect.arrayContaining(["de", "us"]),
        stalePriceRegions: ["de"],
      }),
    );
  });

  it("keeps scheduling other stores when the regional diagnosis hangs", async () => {
    await confirm(eaAdapter, "ea:list:us:0", "alchemy/alchemy");
    await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at)
      VALUES ('ea', 'de', 'ea:list:de:0', ?1, ?1)`)
      .bind(t0 - 2 * DAY_MS)
      .run();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const pending = Promise.withResolvers<{ results: { region: string }[] }>();
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) =>
            sql.includes("SELECT region.value AS region")
              ? { bind: () => ({ all: () => pending.promise }) }
              : target.prepare(sql);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const tick = runScheduler({ ...capturingEnv().env, DB: db }, t0);
    let completed = false;
    void tick.then(() => {
      completed = true;
    });
    try {
      await vi.waitFor(() => expect(completed).toBe(true), { timeout: 2_500 });
      expect(await tick).toEqual(
        expect.arrayContaining([expect.objectContaining({ store: "xbox" })]),
      );
      expect(warn).toHaveBeenCalledWith({
        event: "price_stale_check_degraded",
        store: "ea",
        error_class: "timeout",
      });
    } finally {
      pending.resolve({ results: [] });
      await tick;
    }
  });

  it("does not emit a stale alert without a stale region", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('ea', ?1, ?1)",
    )
      .bind(t0 - 2 * DAY_MS)
      .run();
    expect((await priceHealth(env, t0)).ea.price_freshness).toBe("stale");
    expect(await schedule(t0)).toEqual([]);
  });

  it("stays quiet when Steam has a fresh price and overdue buckets", async () => {
    await confirm(steamAdapter, bucketCheckKey(bucketOf("620")), "620");
    const key = "manifests/steam/top.json";
    await env.DATA.put(
      key,
      JSON.stringify({
        store: "steam",
        generatedAt: t0,
        firstGeneratedAt: t0 - 2 * DAY_MS,
        productIds: ["620", "730"],
        sources: [],
      }),
    );
    onTestFinished(() => env.DATA.delete(key));
    expect((await priceHealth(env, t0)).steam.price_freshness).toBe("fresh");
    expect(await schedule(t0)).toEqual([]);
  });

  it("alerts when prices stop for a day even if an empty page still succeeds", async () => {
    await confirm(eaAdapter, "ea:list:us:0", "alchemy/alchemy");
    const now = t0 + DAY_MS;
    await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at)
      VALUES ('ea', 'us', 'ea:list:us:20', ?1, ?1),
             ('ea', 'retired', 'ea:list:retired:0', ?2, ?2)`)
      .bind(now, t0 - DAY_MS)
      .run();
    expect((await priceHealth(env, now)).ea.price_freshness).toBe("stale");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    expect(await schedule(now)).toEqual([
      { event: "price_stale_alert", store: "ea", regions: ["us"] },
    ]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "price_schedule",
        store: "ea",
        staleRegions: expect.arrayContaining(["us", "retired"]),
        stalePriceRegions: ["us"],
      }),
    );
  });
});

function fakeMessage(): PriceListingMessage {
  return {
    kind: "price.listing",
    store: "fake",
    region: "us",
    entry: fakeAdapter.listingPlan(us)[0],
    sweep: "full",
    sweepAt: t0,
    first: true,
  };
}

function status(code: number, body = ""): EntryFetcher {
  return async () =>
    new Response(code === 204 ? null : body, {
      status: code,
      headers: code === 302 ? { Location: "/login" } : {},
    });
}

describe("refreshListingEntry with classify and detail reads", () => {
  it("queues one detail read per detail key, and none for a detail this read already is or queues", async () => {
    // Every product of game "x" maps to the same detail page, as EA's editions and add-ons do.
    const shared: ListingAdapter = {
      ...fakeAdapter,
      detailRequest: (id) => fakeAdapter.detailRequest!(id.slice(0, 1), us),
    };
    const page = (next: unknown[] = []) =>
      JSON.stringify({
        rejected: [],
        offers: [priced("xa", 999), priced("xb", 999), priced("yc", 999)],
        next,
      });

    const once = capturingEnv();
    await refreshListingEntry(once.env, shared, fakeMessage(), status(200, page()), () => t0);
    expect(once.sent.map((message) => (message as { entry: { key: string } }).entry.key)).toEqual([
      "fake:detail:x",
      "fake:detail:y",
    ]);

    await env.DB.prepare("DELETE FROM price_current").run();
    const viaNext = capturingEnv();
    const nextDetail = shared.detailRequest!("x", us);
    const asDetailPage: PriceListingMessage = {
      ...fakeMessage(),
      entry: shared.detailRequest!("y", us),
      first: false,
    };
    await refreshListingEntry(
      viaNext.env,
      shared,
      asDetailPage,
      status(200, page([nextDetail])),
      () => t0 + 1,
    );
    expect(viaNext.sent).toEqual([{ ...asDetailPage, entry: nextDetail, first: false }]);
  });

  it("queues a detail read with its request options for every changed product, once per sweep", async () => {
    const { env: queued, sent } = capturingEnv();
    const page = JSON.stringify({ rejected: [], offers: [priced("a", 999), priced("b", 1999)] });
    const outcome = await refreshListingEntry(
      queued,
      fakeAdapter,
      fakeMessage(),
      status(200, page),
      () => t0,
    );
    expect(outcome).toMatchObject({ result: "written", changes: 2 });
    expect(sent).toEqual([
      {
        kind: "price.detail",
        store: "fake",
        region: "us",
        entry: fakeAdapter.detailRequest!("a", us),
        sweepAt: t0,
      },
      {
        kind: "price.detail",
        store: "fake",
        region: "us",
        entry: fakeAdapter.detailRequest!("b", us),
        sweepAt: t0,
      },
    ]);

    const seen: unknown[] = [];
    const detail = await refreshListingEntry(
      queued,
      fakeAdapter,
      sent[0] as never,
      async (entry) => {
        seen.push(entry.init);
        return new Response(
          JSON.stringify({
            rejected: [],
            offers: [{ ...priced("a", 999), saleEndsAt: t0 + DAY_MS }],
          }),
          { status: 200 },
        );
      },
      () => t0 + 1,
    );
    expect(seen).toEqual([
      { method: "POST", headers: { "x-locale": "en-US" }, body: '{"id":"a"}' },
    ]);
    expect(detail).toMatchObject({ result: "written", changes: 1, next: [], details: [] });
    expect(
      await env.DB.prepare(
        "SELECT sale_ends_at FROM price_current WHERE store = 'fake' AND product_id = 'a'",
      ).first("sale_ends_at"),
    ).toBe(t0 + DAY_MS);
  });

  it("reads the adapter's detailIds even when unchanged, only for products on the page", async () => {
    const { env: queued, sent } = capturingEnv();
    const page = JSON.stringify({ rejected: [], offers: [priced("c", 999), priced("d", 1999)] });
    await refreshListingEntry(queued, fakeAdapter, fakeMessage(), status(200, page), () => t0);
    sent.length = 0;
    const again = JSON.stringify({
      rejected: [],
      offers: [priced("c", 999), priced("d", 1999)],
      detailIds: ["c", "zz"],
    });
    const later = { ...fakeMessage(), sweepAt: t0 + DAY_MS };
    const outcome = await refreshListingEntry(
      queued,
      fakeAdapter,
      later,
      status(200, again),
      () => t0 + DAY_MS,
    );
    expect(outcome).toMatchObject({ result: "unchanged", changes: 0 });
    expect(sent).toEqual([
      {
        kind: "price.detail",
        store: "fake",
        region: "us",
        entry: fakeAdapter.detailRequest!("c", us),
        sweepAt: t0 + DAY_MS,
      },
    ]);
  });

  it("counts the 304 of every retry when the stored page still fails to parse", async () => {
    const { env: queued } = capturingEnv();
    const page = JSON.stringify({
      rejected: [],
      offers: [priced("e", 999)],
      next: Array.from({ length: 1001 }, (_, index) => ({ key: `n${index}`, url: "https://n" })),
    });
    const at = t0 + 4 * DAY_MS;
    const read = (minute: number) =>
      refreshListingEntry(
        queued,
        fakeAdapter,
        fakeMessage(),
        async (entry) =>
          entry.init?.headers?.["If-None-Match"]
            ? new Response(null, { status: 304 })
            : new Response(page, { headers: { ETag: '"page"' } }),
        () => at + minute * 60_000,
      );
    for (const minute of [0, 2, 6]) expect((await read(minute)).result).toBe("broken");
    expect(
      await env.DB.prepare(
        "SELECT store_calls, not_modified_reads, failures FROM price_refresh_day WHERE store = 'fake' AND day = ?",
      )
        .bind(new Date(at).toISOString().slice(0, 10))
        .first(),
    ).toEqual({ store_calls: 3, not_modified_reads: 2, failures: 3 });
  });

  it("treats a block page too large to read as a block", async () => {
    const { env: queued } = capturingEnv();
    const huge = "x".repeat(MAX_BODY_BYTES + 1);
    const outcome = await refreshListingEntry(
      queued,
      fakeAdapter,
      fakeMessage(),
      status(403, huge),
      () => t0 + 2 * DAY_MS,
    );
    expect(outcome.result).toBe("blocked");
  });

  it("reads bodies up to the adapter's own limit", async () => {
    const { env: queued } = capturingEnv();
    const page =
      JSON.stringify({ rejected: [], offers: [priced("big", 999)] }) + " ".repeat(MAX_BODY_BYTES);
    await expect(
      refreshListingEntry(
        queued,
        fakeAdapter,
        fakeMessage(),
        status(200, page),
        () => t0 + 3 * DAY_MS,
      ),
    ).rejects.toThrow("body_too_large");
    const feedAdapter = { ...fakeAdapter, maxBodyBytes: 2 * MAX_BODY_BYTES };
    const read = await refreshListingEntry(
      queued,
      feedAdapter,
      fakeMessage(),
      status(200, page),
      () => t0 + 3 * DAY_MS + 1,
    );
    expect(read).toMatchObject({ result: "written", changes: 1 });
  });

  it("backs off on blocked, alerts without back-off on broken, and accepts empty", async () => {
    const { env: queued } = capturingEnv();
    expect(
      (await refreshListingEntry(queued, fakeAdapter, fakeMessage(), status(418, "{}"), () => t0))
        .result,
    ).toBe("broken");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM store_health").first("n")).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT last_error FROM price_check WHERE store = 'fake' AND check_key = 'fake:us:1'",
      ).first("last_error"),
    ).toBe("broken_418");

    expect(
      (await refreshListingEntry(queued, fakeAdapter, fakeMessage(), status(204), () => t0 + 1))
        .result,
    ).toBe("unchanged");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM store_health").first("n")).toBe(0);

    expect(
      (await refreshListingEntry(queued, fakeAdapter, fakeMessage(), status(302), () => t0 + 2))
        .result,
    ).toBe("blocked");
    expect(
      await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'fake'").first(
        "last_signal",
      ),
    ).toBe("login_redirect");
  });

  it.each([
    [403, "", undefined, "classified_blocked_403"],
    [429, "", undefined, "classified_blocked_429"],
    [503, "", undefined, "classified_blocked_503"],
    [200, "<html><title>Just a moment...</title></html>", undefined, "challenge_cloudflare"],
    [200, "<html><h1>Access Denied</h1></html>", undefined, "challenge_access_denied"],
    [
      200,
      '<html><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe></html>',
      undefined,
      "challenge_datadome",
    ],
    [200, '<html><div id="px-captcha"></div></html>', undefined, "challenge_perimeterx"],
    [302, "", "/account/sign-in?return=%2Fdeals", "login_redirect"],
  ] as const)(
    "backs off on HTTP %i with body %s and location %s",
    async (code, body, location, signal) => {
      const fetcher = vi.fn<EntryFetcher>().mockImplementation(
        async () =>
          new Response(body, {
            status: code,
            headers: location === undefined ? {} : { Location: location },
          }),
      );
      const warn = vi.spyOn(console, "warn");
      try {
        expect(
          await refreshListingEntry(env, fakeAdapter, fakeMessage(), fetcher, () => t0),
        ).toMatchObject({ result: "blocked", changes: 0 });
        expect(
          await refreshListingEntry(env, fakeAdapter, fakeMessage(), fetcher, () => t0 + 1),
        ).toMatchObject({ result: "skipped_backoff" });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(
          await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'fake'").first(
            "last_signal",
          ),
        ).toBe(signal);
        expect(warn.mock.calls).toEqual([
          [
            expect.objectContaining({
              event: "store_blocked",
              store: "fake",
              step: "direct",
              signal,
            }),
          ],
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("stops queued PSN details when a redirect's body is a challenge page", async () => {
    const fetcher = vi.fn<EntryFetcher>(
      async () =>
        new Response("<html><h1>Access Denied</h1></html>", {
          status: 302,
          headers: { Location: "/moved" },
        }),
    );
    const results: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const message: PriceDetailMessage = {
        kind: "price.detail",
        store: "psn",
        region: "us",
        sweepAt: t0,
        entry: psnAdapter.detailRequest(`UP0001-CUSA0000${index}_00-FIXTURE000000000`, us),
      };
      const at = t0 + index * 60_000;
      results.push((await refreshListingEntry(env, psnAdapter, message, fetcher, () => at)).result);
    }
    expect(results).toEqual(["blocked", ...Array(4).fill("skipped_backoff")]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(
      await env.DB.prepare(
        "SELECT state, consecutive_blocks, blocked_until, last_signal FROM store_health WHERE store = 'psn'",
      ).first(),
    ).toEqual({
      state: "blocked",
      consecutive_blocks: 1,
      blocked_until: t0 + 15 * 60_000,
      last_signal: "challenge_access_denied",
    });
  });

  it.each([
    ["Access Denied", "<html><h1>Access Denied</h1></html>", "challenge_access_denied"],
    ["Cloudflare", "<html><title>Just a moment...</title></html>", "challenge_cloudflare"],
    ["ordinary", "<html><h1>Moved</h1></html>", null],
  ])(
    "reads a removed MacGameStore product's redirect with an %s page",
    async (_name, page, signal) => {
      const region = macGameStoreAdapter.regions[0];
      const message: PriceDetailMessage = {
        kind: "price.detail",
        store: "macgamestore",
        region: region.code,
        sweepAt: t0,
        entry: macGameStoreDetailEntry("1", region),
      };
      const fetcher = vi.fn<EntryFetcher>(
        async () => new Response(page, { status: 302, headers: { Location: "/" } }),
      );
      const read = async (at: number) =>
        (await refreshListingEntry(env, macGameStoreAdapter, message, fetcher, () => at)).result;
      expect([await read(t0), await read(t0 + 60_000)]).toEqual(
        signal === null ? ["unchanged", "unchanged"] : ["blocked", "skipped_backoff"],
      );
      expect(fetcher).toHaveBeenCalledTimes(signal === null ? 2 : 1);
      expect(
        await env.DB.prepare(
          "SELECT last_signal FROM store_health WHERE store = 'macgamestore'",
        ).first("last_signal"),
      ).toBe(signal);
    },
  );

  it.each(
    [
      { store: "PSN", adapter: psnAdapter, location: "/moved" },
      { store: "MacGameStore", adapter: macGameStoreAdapter, location: "/" },
    ].flatMap((target) =>
      ["<html><h1>Moved</h1></html>", "<html><h1>Access Denied</h1></html>"].map((page) => ({
        ...target,
        page,
      })),
    ),
  )(
    "stops queued $store details when the connection drops partway through a redirect with $page",
    async ({ adapter, location, page }) => {
      const region = adapter.regions[0];
      const fetcher = vi.fn<EntryFetcher>(async () => {
        const chunks = [new TextEncoder().encode(page)];
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              const chunk = chunks.shift();
              if (chunk === undefined) controller.error(new Error("connection reset"));
              else controller.enqueue(chunk);
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, {
          status: 302,
          headers: { Location: location, "Content-Length": "5000" },
        });
      });
      const results: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        const message: PriceDetailMessage = {
          kind: "price.detail",
          store: adapter.store,
          region: region.code,
          sweepAt: t0,
          entry: adapter.detailRequest!(String(index + 1), region),
        };
        const at = t0 + index * 60_000;
        results.push((await refreshListingEntry(env, adapter, message, fetcher, () => at)).result);
      }
      expect(results).toEqual(["blocked", ...Array(4).fill("skipped_backoff")]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(
        await env.DB.prepare("SELECT blocked_until, last_signal FROM store_health WHERE store = ?")
          .bind(adapter.store)
          .first(),
      ).toEqual({ blocked_until: t0 + 15 * 60_000, last_signal: "body_read_error" });
    },
  );

  it("keeps reading PSN after an ordinary redirect", async () => {
    const fetcher = vi.fn<EntryFetcher>(
      async () =>
        new Response("<html><h1>Moved</h1></html>", {
          status: 302,
          headers: { Location: "/moved" },
        }),
    );
    const message: PriceDetailMessage = {
      kind: "price.detail",
      store: "psn",
      region: "us",
      sweepAt: t0,
      entry: psnAdapter.detailRequest(psnProduct.data.productRetrieve.id, us),
    };
    for (const at of [t0, t0 + 60_000]) {
      expect((await refreshListingEntry(env, psnAdapter, message, fetcher, () => at)).result).toBe(
        "broken",
      );
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM store_health").first("n")).toBe(0);
  });

  const badBodies = [
    "declares a size over the cap",
    "streams past the cap",
    "fails to read",
  ] as const;

  function badBody(problem: (typeof badBodies)[number]) {
    const cancel = vi.fn();
    const read = vi.fn();
    const chunk = new Uint8Array(MAX_BODY_BYTES);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          read();
          if (problem === "fails to read") controller.error(new Error("connection lost"));
          else controller.enqueue(chunk);
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const headers: Record<string, string> =
      problem === "declares a size over the cap"
        ? { "Content-Length": String(MAX_BODY_BYTES + 1) }
        : {};
    return { body, headers, cancel, read };
  }

  it.each(
    badBodies.flatMap((problem) =>
      (
        [
          ["/account/sign-in", "ok", "blocked", "login_redirect"],
          ["/account/sign-in", "empty", "unchanged", null],
          ["/", "empty", "unchanged", null],
          ["/moved", "broken", "broken", null],
          ["/queue", "blocked", "blocked", "classified_blocked_302"],
        ] as const
      ).map(([location, verdict, result, signal]) => {
        const decided = result === "blocked";
        const interrupted = !decided && problem === "fails to read";
        return {
          problem,
          location,
          verdict,
          decided,
          result: interrupted ? "blocked" : result,
          signal: interrupted ? "body_read_error" : signal,
        };
      }),
    ),
  )(
    "reads a redirect to $location judged $verdict as $result when its body $problem",
    async ({ problem, location, verdict, decided, result, signal }) => {
      const { body, headers, cancel, read } = badBody(problem);
      const outcome = await refreshListingEntry(
        capturingEnv().env,
        { ...fakeAdapter, classify: () => verdict },
        fakeMessage(),
        async () =>
          new Response(body, { status: 302, headers: { ...headers, Location: location } }),
        () => t0,
      );
      expect(outcome).toMatchObject({ result, changes: 0 });
      if (decided) expect(read).not.toHaveBeenCalled();
      if (signal !== "body_read_error") expect(cancel).toHaveBeenCalledTimes(1);
      expect(
        await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'fake'").first(
          "last_signal",
        ),
      ).toBe(signal);
    },
  );

  it("records a challenge header on a redirect without reading its body", async () => {
    const { body, cancel, read } = badBody("fails to read");
    const outcome = await refreshListingEntry(
      capturingEnv().env,
      { ...fakeAdapter, classify: () => "empty" },
      fakeMessage(),
      async () =>
        new Response(body, {
          status: 302,
          headers: { Location: "/", "cf-mitigated": "challenge" },
        }),
      () => t0,
    );
    expect(outcome.result).toBe("blocked");
    expect(read).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(
      await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'fake'").first(
        "last_signal",
      ),
    ).toBe("challenge_cloudflare");
  });

  it("records a login redirect whose body already failed", async () => {
    const body = new ReadableStream({
      start: (controller) => controller.error(new Error("connection lost")),
    });
    const outcome = await refreshListingEntry(
      capturingEnv().env,
      fakeAdapter,
      fakeMessage(),
      async () => new Response(body, { status: 302, headers: { Location: "/login" } }),
      () => t0,
    );
    expect(outcome.result).toBe("blocked");
    expect(
      await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'fake'").first(
        "last_signal",
      ),
    ).toBe("login_redirect");
  });

  it.each(["declares a size over the cap", "streams past the cap"] as const)(
    "cancels a page that is not a redirect when its body %s",
    async (problem) => {
      const { body, headers, cancel } = badBody(problem);
      await expect(
        refreshListingEntry(
          capturingEnv().env,
          fakeAdapter,
          fakeMessage(),
          async () => new Response(body, { headers }),
          () => t0,
        ),
      ).rejects.toThrow("body_too_large");
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM store_health").first("n")).toBe(0);
    },
  );

  it("blocks an unexplained empty parse of a previously priced page", async () => {
    const { env: queued } = capturingEnv();
    const message = fakeMessage();
    const page = JSON.stringify({ rejected: [], offers: [priced("a", 999)] });
    await refreshListingEntry(queued, fakeAdapter, message, status(200, page), () => t0);

    const empty = { rejected: [], offers: [] };
    const explicit = await refreshListingEntry(
      queued,
      fakeAdapter,
      message,
      status(200, JSON.stringify({ ...empty, total: 0 })),
      () => t0 + 1,
    );
    expect(explicit.result).toBe("unchanged");
    await refreshListingEntry(queued, fakeAdapter, message, status(200, page), () => t0 + 2);

    const unexplained = await refreshListingEntry(
      queued,
      fakeAdapter,
      message,
      status(200, JSON.stringify(empty)),
      () => t0 + 3,
    );
    expect(unexplained.result).toBe("blocked");
    expect(
      await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'fake'").first(
        "last_signal",
      ),
    ).toBe("empty_previously_priced_page");
    expect(
      await env.DB.prepare("SELECT last_success_at FROM price_check WHERE store = 'fake'").first(
        "last_success_at",
      ),
    ).toBe(t0 + 2);
  });

  it("queues `next` pages found while reading a page", async () => {
    const { env: queued, sent } = capturingEnv();
    const page = JSON.stringify({
      rejected: [],
      offers: [priced("a", 999)],
      next: [{ key: "fake:us:cursor-x", url: "https://store.test/list?cursor=x" }],
    });
    await refreshListingEntry(queued, fakeAdapter, fakeMessage(), status(200, page), () => t0);
    expect(sent).toContainEqual({
      ...fakeMessage(),
      entry: { key: "fake:us:cursor-x", url: "https://store.test/list?cursor=x" },
      first: false,
    });
  });
});

describe("diagnostic logs", () => {
  function logged(level: "warn" | "error") {
    const log = vi.spyOn(console, level).mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    return log.mock.calls;
  }

  it("counts every rejected row by fixed code and still writes the page's prices", async () => {
    const calls = logged("warn");
    const letters = [..."abcdefghijklmnopqrstuvwxyz"];
    const offers = letters.flatMap((a) => letters.slice(0, 4).map((b) => priced(a + b, 999)));
    const reasons = [
      ...new Array<string>(21).fill("bad_id"),
      "FAKE_UNKNOWN",
      "FAKE text on a region, a price and a duplicate",
    ];
    const rejected = reasons.map((reason) => ({ productId: "FAKE-ID", reason }));
    const outcome = await refreshListingEntry(
      capturingEnv().env,
      fakeAdapter,
      fakeMessage(),
      status(200, JSON.stringify({ offers, rejected })),
      () => t0,
    );
    expect(outcome).toMatchObject({ result: "written", changes: 104, rejected: 23 });
    expect(calls).toEqual([
      [
        {
          event: "price_rejected",
          store: "fake",
          region: "us",
          checkKey: "fake:us:1",
          rejected: { identity: 21, other: 2 },
          count: 23,
        },
      ],
    ]);
  });

  const failures = [
    '2 rejected: unusable url "/games/fake-game/?session=FAKE"',
    'us: 1 rejected (currency "FAKE only 3 prices")',
    "only 3 priced products on page 1",
    ...new Array<string>(20).fill("fake-game: listing 1999/999, product 1999/1499"),
    "fake-game product page: FAKE only 3 prices disagree",
    "FAKE_UNKNOWN",
    "FAKE text with 3 rejected prices that disagree",
  ];
  const thrown = (signal: string) => async () => {
    throw new FetchFailure(signal, false);
  };
  it.each([
    [
      "reported",
      async () => ({ failures, storeCalls: 1, productsChecked: 1 }),
      failures,
      { rejected_offers: 2, too_few_products: 1, price_mismatch: 20, product_page: 1, other: 2 },
    ],
    [
      "thrown Ubisoft",
      thrown("broken_ubisoft:FAKE: only 3 rejected"),
      ["broken_ubisoft:FAKE: only 3 rejected"],
      { read_failed: 1 },
    ],
    [
      "thrown EA",
      thrown("ea:detail_mismatch:ea:us:fake-game/FAKE: 7 rejected"),
      ["ea:detail_mismatch:ea:us:fake-game/FAKE: 7 rejected"],
      { read_failed: 1 },
    ],
  ])(
    "counts %s canary failures by fixed code and keeps their text in the outcome and D1",
    async (_, canary, texts, counts) => {
      const calls = logged("error");
      const outcome = await runCanary(
        env,
        { ...fakeAdapter, canary },
        { kind: "price.canary", store: "fake", scheduledAt: t0 },
        status(200),
        () => t0,
      );
      expect(outcome).toMatchObject({ passed: false, failures: texts });
      expect(
        await env.DB.prepare("SELECT last_failure FROM store_canary WHERE store = 'fake'").first(
          "last_failure",
        ),
      ).toBe(texts.slice(0, 5).join("; "));
      expect(calls).toEqual([
        [{ event: "price_canary_failed", store: "fake", failures: counts, scheduledAt: t0 }],
      ]);
    },
  );

  it.each([
    [{ message: "FAKE ?region=FAKE" }, "broken_ubisoft:FAKE ?region=FAKE", "broken_other"],
    [{ message: "FAKE_UNKNOWN" }, "broken_ubisoft:FAKE_UNKNOWN", "broken_other"],
    [{ message: "currency_mismatch" }, "broken_ubisoft:currency_mismatch", "broken_other"],
    [{ results: [] }, "broken_ubisoft:index_shape", "broken_ubisoft:index_shape"],
    [
      { hits: [{ price: { FAKE: 9.99 } }], nbHits: 1 },
      "broken_ubisoft:currency_mismatch:us/USD",
      "broken_ubisoft:currency_mismatch",
    ],
    [
      { hits: [], nbHits: 1999 },
      "broken_ubisoft:slice_over_cap:0/1999",
      "broken_ubisoft:slice_over_cap",
    ],
  ])(
    "logs a fixed signal for the broken page %j and keeps %s in D1",
    async (body, stored, safe) => {
      const calls = logged("error");
      const [entry] = ubisoftIndexEntries(us, "0".repeat(32));
      const outcome = await refreshListingEntry(
        env,
        ubisoftAdapter,
        { ...fakeMessage(), store: "ubisoft", entry },
        status(200, JSON.stringify(body)),
        () => t0,
      );
      expect(outcome).toMatchObject({ result: "broken", changes: 0 });
      expect(
        await env.DB.prepare("SELECT last_error FROM price_check WHERE check_key = ?")
          .bind(entry.key)
          .first("last_error"),
      ).toBe(stored);
      expect(calls).toEqual([
        [
          {
            event: "price_listing_broken",
            store: "ubisoft",
            region: "us",
            key: entry.key,
            signal: safe,
          },
        ],
      ]);
    },
  );
});

describe("follow-up dispatch", () => {
  it("keeps follow-ups and detail reads through a failed queue send, then sends them once", async () => {
    let fail = true;
    const sent: { kind: string }[] = [];
    const queue = {
      sendBatch: async (batch: { body: { kind: string } }[]) => {
        if (fail) throw new Error("queue unavailable");
        sent.push(...batch.map((m) => m.body));
      },
    };
    const counted: DayCounters[] = [];
    const recordDay: RecordRefreshDay = async (_day, _store, _region, counters) => {
      counted.push(counters);
    };
    const flaky = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
    const page = JSON.stringify({
      rejected: [],
      offers: [priced("a", 999), priced("b", 1999)],
      next: [{ key: "fake:us:2", url: "https://store.test/list?page=2" }],
    });
    await expect(
      refreshListingEntry(flaky, fakeAdapter, fakeMessage(), status(200, page), () => t0, {
        recordDay,
      }),
    ).rejects.toThrow("queue unavailable");
    fail = false;
    const retry = await refreshListingEntry(
      flaky,
      fakeAdapter,
      fakeMessage(),
      status(200, page),
      () => t0 + 60_000,
      { recordDay },
    );
    // The first attempt committed both prices, so it is the one that counts them.
    expect(counted.map(({ storeCalls, changes }) => [storeCalls, changes])).toEqual([
      [1, 2],
      [1, 0],
    ]);
    expect(retry).toMatchObject({ result: "unchanged", next: [{ key: "fake:us:2" }] });
    expect(retry.details).toHaveLength(2);
    expect(sent.map((m) => m.kind)).toEqual(["price.listing", "price.detail", "price.detail"]);
    const again = await refreshListingEntry(
      flaky,
      fakeAdapter,
      fakeMessage(),
      status(200, page),
      () => t0 + 120_000,
    );
    expect(again).toMatchObject({ next: [], details: [] });
    expect(sent).toHaveLength(3);
  });
});

describe("store slugs", () => {
  it("records slugs from listing reads, follows a rename, and builds GOG links from valid ones", async () => {
    const { env: queued } = capturingEnv();
    await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": gamePage1 }),
      () => t0,
    );
    const slugOf = () =>
      env.DB.prepare(
        "SELECT slug FROM store_product_slug WHERE store = 'gog' AND product_id = '1207658787'",
      ).first<string>("slug");
    expect(await slugOf()).toBe("heroes_of_might_and_magic_3_complete_edition");
    const renamed = structuredClone(gamePage1);
    renamed.products[0].slug = "heroes_3_complete";
    await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(t0 + HOUR_MS),
      respond({ "*": renamed }),
      () => t0 + HOUR_MS,
    );
    expect(await slugOf()).toBe("heroes_3_complete");
    expect(gogAdapter.productUrl("1207658787", "us", "heroes_3_complete")).toBe(
      "https://www.gog.com/en/game/heroes_3_complete",
    );
    expect(gogAdapter.productUrl("1207658787", "us", null)).toBe("https://www.gog.com/en/games");
    expect(gogAdapter.productUrl("1207658787", "us", "../../account")).toBe(
      "https://www.gog.com/en/games",
    );
  });
});

const batchWithHot: BatchAdapter = {
  store: "fakebatch",
  mode: "batch",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: [us],
  productIdPattern: /^[a-z]+$/,
  productUrl: (id) => `https://batch.test/${id}`,
  maxBatch: 10,
  batchUrl: (ids) => `https://batch.test/prices?ids=${ids.join(",")}`,
  parseBatch: () => ({ offers: [], rejected: [] }),
  hotListingPlan: () => [{ key: "fakebatch:us:deals:1", url: "https://batch.test/deals?page=1" }],
  hotSweepEveryMs: 4 * HOUR_MS,
  parseHotListing: (body) => JSON.parse(body),
  canary: async () => ({ failures: [], storeCalls: 0, productsChecked: 0 }),
};

describe("HOT and canary hooks on a batch store", () => {
  it("is gated by its canary, then gets HOT sweeps parsed by parseHotListing", async () => {
    expect(await canaryGateOpen(env.DB, batchWithHot)).toBe(false);
    expect(await canaryGateOpen(env.DB, steamLike)).toBe(true);
    expect(await dueListingWork(env, batchWithHot, t0)).toMatchObject({ canary: true, pages: [] });

    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('fakebatch', ?1, ?2, ?2, 5, 5, ?2)",
    )
      .bind(t0 - DAY_MS, t0)
      .run();
    expect(await canaryGateOpen(env.DB, batchWithHot)).toBe(true);
    const work = await dueListingWork(env, batchWithHot, t0 + HOUR_MS);
    expect(work.pages).toEqual([
      { sweep: "hot", region: "us", entry: batchWithHot.hotListingPlan!(us)[0] },
    ]);

    const { env: queued } = capturingEnv();
    const message: PriceListingMessage = {
      kind: "price.listing",
      store: "fakebatch",
      region: "us",
      entry: work.pages[0].entry,
      sweep: "hot",
      sweepAt: t0,
      first: true,
    };
    const page = JSON.stringify({
      rejected: [],
      offers: [
        {
          productId: "abc",
          status: "priced",
          currency: "USD",
          initialMinor: 2000,
          finalMinor: 1000,
          discountPercent: 50,
          saleEndsAt: t0 + DAY_MS,
        },
      ],
    });
    const outcome = await refreshListingEntry(
      queued,
      batchWithHot,
      message,
      async () => new Response(page, { status: 200 }),
      () => t0,
    );
    expect(outcome).toMatchObject({ result: "written", changes: 1 });
    expect(
      await env.DB.prepare(
        "SELECT sale_ends_at FROM price_current WHERE store = 'fakebatch' AND product_id = 'abc'",
      ).first("sale_ends_at"),
    ).toBe(t0 + DAY_MS);
  });

  it("refuses a full-sweep page for a batch store that has no listing parser", async () => {
    const { env: queued } = capturingEnv();
    const message: PriceListingMessage = {
      kind: "price.listing",
      store: "fakebatch",
      region: "us",
      entry: { key: "x", url: "https://batch.test/x" },
      sweep: "full",
      sweepAt: t0,
      first: true,
    };
    const noHot: BatchAdapter = { ...batchWithHot, parseHotListing: undefined };
    await expect(
      refreshListingEntry(
        queued,
        noHot,
        message,
        async () => new Response("{}"),
        () => t0,
      ),
    ).rejects.toThrow(/no parser/);
  });
});

const steamLike: BatchAdapter = { ...batchWithHot, store: "nocanary", canary: undefined };

describe("canary slots and scheduler leases", () => {
  it("runs one canary per scheduled slot: a redelivery or duplicate is a no-op", async () => {
    const { page, prices } = canaryFixtures(60);
    const fetcher = respond({ [GOG_CANARY_ENTRY.url]: page, "*": prices });
    const message = { kind: "price.canary" as const, store: "gog", scheduledAt: t0 };
    expect((await runCanary(env, gogAdapter, message, fetcher, () => t0)).passed).toBe(true);
    const duplicate = await runCanary(env, gogAdapter, message, fetcher, () => t0 + 60_000);
    expect(duplicate).toMatchObject({ passed: false, failures: ["duplicate_slot"], storeCalls: 0 });
    expect(
      await env.DB.prepare("SELECT runs, passes FROM store_canary WHERE store = 'gog'").first(),
    ).toEqual({ runs: 1, passes: 1 });
  });

  it("frees the canary lease when the scheduler cannot send, so the next tick retries", async () => {
    const broken = {
      ...env,
      REFRESH_QUEUE: {
        sendBatch: async () => {
          throw new Error("queue down");
        },
      } as unknown as Queue,
    };
    await expect(runScheduler(broken, t0)).rejects.toThrow(
      /^price scheduling failed for: .*\bgog\b/,
    );
    expect((await dueListingWork(env, gogAdapter, t0 + HOUR_MS)).canary).toBe(true);
  });
});

describe("canary timing", () => {
  it("ignores canaries from past slots, so a drained backlog cannot open the gate", async () => {
    const { page, prices } = canaryFixtures(60);
    const fetcher = respond({ [GOG_CANARY_ENTRY.url]: page, "*": prices });
    for (let slot = 0; slot < 5; slot += 1) {
      const message = {
        kind: "price.canary" as const,
        store: "gog",
        scheduledAt: t0 + slot * 6 * HOUR_MS,
      };
      const outcome = await runCanary(env, gogAdapter, message, fetcher, () => t0 + 31 * HOUR_MS);
      expect(outcome.failures).toEqual(["stale_slot"]);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM store_canary").first("n")).toBe(0);
  });

  it("frees the slot when the result cannot be recorded, so the retry runs it", async () => {
    const { page, prices } = canaryFixtures(60);
    const fetcher = respond({ [GOG_CANARY_ENTRY.url]: page, "*": prices });
    const failingDb = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            if (sql.includes("INSERT INTO store_canary")) throw new Error("D1 unavailable");
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const message = { kind: "price.canary" as const, store: "gog", scheduledAt: t0 };
    await expect(
      runCanary({ ...env, DB: failingDb }, gogAdapter, message, fetcher, () => t0),
    ).rejects.toThrow("D1 unavailable");
    expect((await runCanary(env, gogAdapter, message, fetcher, () => t0 + 60_000)).passed).toBe(
      true,
    );
  });
});

describe("GOG page integrity", () => {
  it("fails a page padded with repeated products", async () => {
    const { env: queued } = capturingEnv();
    const padded = structuredClone(gamePage1);
    padded.products[99] = padded.products[0];
    await expect(
      refreshListingEntry(queued, gogAdapter, firstPage(), respond({ "*": padded }), () => t0),
    ).rejects.toThrow("short_page");
  });

  it("ignores price API records whose fields are not plain values", async () => {
    const { page, prices } = canaryFixtures(60);
    (prices._embedded.items[3]._embedded.prices[0] as { finalPrice: unknown }).finalPrice = [
      "249 USD",
    ];
    const fetcher = respond({ [GOG_CANARY_ENTRY.url]: page, "*": prices });
    const outcome = await runCanary(
      env,
      gogAdapter,
      { kind: "price.canary", store: "gog", scheduledAt: t0 },
      fetcher,
      () => t0,
    );
    expect(outcome.failures).toEqual(["1003: missing from the price API"]);
  });
});

describe("round-3 follow-ups", () => {
  it("keeps a newer slug when an older read arrives late", async () => {
    const { env: queued } = capturingEnv();
    const renamed = structuredClone(gamePage1);
    renamed.products[0].slug = "heroes_3_complete";
    await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(t0 + HOUR_MS),
      respond({ "*": renamed }),
      () => t0 + HOUR_MS,
    );
    await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": gamePage1 }),
      () => t0,
    );
    const slug = await env.DB.prepare(
      "SELECT slug FROM store_product_slug WHERE store = 'gog' AND product_id = '1207658787'",
    ).first("slug");
    expect(slug).toBe("heroes_3_complete");
  });

  it("reads product details again when a listing clears a stored sale end", async () => {
    const { env: queued, sent } = capturingEnv();
    const onSale = { ...priced("a", 999), saleEndsAt: t0 + DAY_MS };
    await refreshListingEntry(
      queued,
      fakeAdapter,
      fakeMessage(),
      status(200, JSON.stringify({ rejected: [], offers: [onSale] })),
      () => t0,
    );
    sent.length = 0;
    const cleared = { ...priced("a", 999), saleEndsAt: null };
    const later = { ...fakeMessage(), sweepAt: t0 + HOUR_MS };
    await refreshListingEntry(
      queued,
      fakeAdapter,
      later,
      status(200, JSON.stringify({ rejected: [], offers: [cleared] })),
      () => t0 + HOUR_MS,
    );
    expect(sent).toEqual([
      expect.objectContaining({
        kind: "price.detail",
        entry: expect.objectContaining({ key: "fake:detail:a" }),
      }),
    ]);
  });

  it("checkpoints accepted batches for legacy and current retries when the second send fails", async () => {
    const sent: string[] = [];
    let calls = 0;
    const queue = {
      sendBatch: async (batch: MessageSendRequest<PriceDetailMessage>[]) => {
        if (++calls === 2) throw new Error("queue unavailable");
        sent.push(...batch.map(({ body }) => body.entry.key));
      },
    };
    const runtime = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
    const offers = Array.from({ length: 201 }, (_, i) => priced(`p${i}`, 999));
    const retry = (at: number) =>
      refreshListingEntry(
        runtime,
        fakeAdapter,
        fakeMessage(),
        status(200, JSON.stringify({ offers, rejected: [] })),
        () => at,
      );
    await expect(retry(t0)).rejects.toThrow("queue unavailable");
    expect(sent).toHaveLength(100);
    // A legacy retry sends every persisted entry without consulting accepted keys.
    const payload = await env.DB.prepare(
      "SELECT payload FROM listing_dispatch WHERE name GLOB 'listing:fake:*' AND sent_at IS NULL",
    ).first<string>("payload");
    const { next, details } = JSON.parse(payload!) as { next: PlanEntry[]; details: PlanEntry[] };
    const legacy = [...sent, ...[...next, ...details].map(({ key }) => key)];
    expect(legacy).toHaveLength(201);
    expect(new Set(legacy).size).toBe(201);
    await retry(t0 + 60_000);
    expect(sent).toHaveLength(201);
    expect(new Set(sent).size).toBe(201);
  });

  it("merges a failed read's follow-ups with its retry's instead of keeping only the first", async () => {
    let fail = true;
    const sent: { entry: { key: string } }[] = [];
    const queue = {
      sendBatch: async (batch: { body: { entry: { key: string } } }[]) => {
        if (fail) throw new Error("queue unavailable");
        sent.push(...batch.map((m) => m.body));
      },
    };
    const flaky = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
    const first = JSON.stringify({ rejected: [], offers: [priced("a", 999)] });
    await expect(
      refreshListingEntry(flaky, fakeAdapter, fakeMessage(), status(200, first), () => t0),
    ).rejects.toThrow("queue unavailable");
    fail = false;
    const second = JSON.stringify({ rejected: [], offers: [priced("a", 999), priced("b", 500)] });
    await refreshListingEntry(
      flaky,
      fakeAdapter,
      fakeMessage(),
      status(200, second),
      () => t0 + 60_000,
    );
    expect(sent.map((m) => m.entry.key).sort()).toEqual(["fake:detail:a", "fake:detail:b"]);
  });
});

describe("PSN detail follow-ups", () => {
  async function enablePsnCanary() {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('psn', ?1, ?2, ?2, 9, 9, ?2)",
    )
      .bind(t0 - 3 * DAY_MS, t0 - HOUR_MS)
      .run();
  }

  it("resumes a staged row at the first unsent byte-limited batch", async () => {
    await enablePsnCanary();
    const details = ["a", "b", "c"].map((key) => ({
      key,
      url: "https://store.test/product",
      init: { body: "x".repeat(101_000) },
    }));
    await env.DB.prepare(
      "INSERT INTO listing_dispatch (name, payload, created_at) VALUES ('psn-detail:large', ?1, ?2)",
    )
      .bind(JSON.stringify({ region: "us", sweepAt: t0, details }), t0)
      .run();
    const accepted: string[] = [];
    let calls = 0;
    const queue = {
      send: async () => {},
      sendBatch: async (batch: MessageSendRequest<PriceDetailMessage>[]) => {
        if (++calls === 2) throw new Error("queue unavailable");
        accepted.push(...batch.map(({ body }) => body.entry.key));
      },
    };
    const runtime = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
    await expect(dispatchListings(runtime, t0)).rejects.toThrow("queue unavailable");
    expect(accepted).toEqual(["a"]);
    expect(await dispatchListings(runtime, t0 + 60_000)).toMatchObject({ sent: 2 });
    expect(accepted).toEqual(["a", "b", "c"]);
  });

  it("persists two simultaneous PSN fan-outs and sends only one bounded detail batch per minute", async () => {
    await enablePsnCanary();
    const sent: MessageSendRequest<PriceListingMessage | PriceDetailMessage>[] = [];
    const wake = vi.fn(async () => {});
    const queue = {
      send: wake,
      sendBatch: async (batch: typeof sent) => {
        sent.push(...batch);
      },
    };
    const runtime = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
    const psn = { ...fakeAdapter, store: "psn" };
    const next = { key: "fake:us:2", url: "https://store.test/list?page=2" };
    const offers = Array.from({ length: 101 }, (_, index) => priced(`product${index}`, 999));
    await refreshListingEntry(
      runtime,
      psn,
      { ...fakeMessage(), store: "psn" },
      status(200, JSON.stringify({ rejected: [], offers, next: [next] })),
      () => t0,
    );
    const more = offers.map((offer) => ({ ...offer, productId: `${offer.productId}-other` }));
    await refreshListingEntry(
      runtime,
      psn,
      { ...fakeMessage(), store: "psn", entry: next },
      status(200, JSON.stringify({ rejected: [], offers: more, next: [] })),
      () => t0,
    );

    expect(sent.map((item) => item.body)).toEqual([
      expect.objectContaining({ kind: "price.listing", entry: next }),
    ]);
    expect(wake).toHaveBeenCalledWith({ kind: LISTING_DISPATCH }, { delaySeconds: 60 });
    const first = await Promise.all([
      dispatchListings(runtime, t0 + 60_000),
      dispatchListings(runtime, t0 + 60_000),
    ]);
    expect(first.map(({ sent }) => sent).sort((a, b) => a - b)).toEqual([0, 24]);
    expect(await dispatchListings(runtime, t0 + 119_999)).toEqual({ sent: 0 });
    for (let minute = 2; minute <= 10; minute += 1) {
      expect((await dispatchListings(runtime, t0 + minute * 60_000)).sent).toBeLessThanOrEqual(24);
    }
    const details = sent.filter(({ body }) => body.kind === "price.detail");
    expect(details).toHaveLength(202);
    expect(new Set(details.map(({ body }) => body.entry.key)).size).toBe(202);
    expect(await dispatchListings(runtime, t0 + 11 * 60_000)).toEqual({ sent: 0 });
  });

  it("retains deferred details after a send failure and restarts the dispatcher from cron", async () => {
    await enablePsnCanary();
    const wake = vi.fn(async () => {});
    const sendBatch = vi.fn<Queue["sendBatch"]>().mockRejectedValueOnce(new Error("queue down"));
    const runtime = { ...env, REFRESH_QUEUE: { send: wake, sendBatch } as unknown as Queue };
    await refreshListingEntry(
      runtime,
      { ...fakeAdapter, store: "psn" },
      { ...fakeMessage(), store: "psn" },
      status(200, JSON.stringify({ rejected: [], offers: [priced("a", 999)] })),
      () => t0,
    );
    await expect(dispatchListings(runtime, t0 + 60_000)).rejects.toThrow("queue down");
    wake.mockClear();
    await wakeListingDispatch(runtime, t0 + HOUR_MS);
    expect(wake).toHaveBeenCalledWith({ kind: LISTING_DISPATCH }, { delaySeconds: 60 });
    expect(await dispatchListings(runtime, t0 + HOUR_MS + 60_000)).toEqual({
      sent: 1,
      waitedMs: HOUR_MS + 60_000,
    });
    expect(sendBatch.mock.calls[0]).toEqual(sendBatch.mock.calls[1]);
  });

  it("sends each changed product's detail read once, however often the page lists it", async () => {
    const { env: queued, sent } = capturingEnv();
    const page = JSON.stringify({
      rejected: [],
      offers: [priced("a", 999), priced("a", 999), priced("b", 1999)],
    });
    await refreshListingEntry(queued, fakeAdapter, fakeMessage(), status(200, page), () => t0);
    expect(
      (sent as { kind: string; entry: { key: string } }[])
        .filter((m) => m.kind === "price.detail")
        .map((m) => m.entry.key),
    ).toEqual(["fake:detail:a", "fake:detail:b"]);
  });

  it("keeps a page's detail reads within one page's budget across a failed send and its retry", async () => {
    let fail = true;
    const sent: { kind: string }[] = [];
    const queue = {
      sendBatch: async (batch: { body: { kind: string } }[]) => {
        if (fail) throw new Error("queue unavailable");
        sent.push(...batch.map((m) => m.body));
      },
    };
    const flaky = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
    const offers = (from: number) =>
      Array.from({ length: 600 }, (_, i) => priced(`p${from + i}`, 999));
    await expect(
      refreshListingEntry(
        flaky,
        fakeAdapter,
        fakeMessage(),
        status(200, JSON.stringify({ rejected: [], offers: offers(0) })),
        () => t0,
      ),
    ).rejects.toThrow("queue unavailable");
    fail = false;
    const retry = await refreshListingEntry(
      flaky,
      fakeAdapter,
      fakeMessage(),
      status(200, JSON.stringify({ rejected: [], offers: offers(600) })),
      () => t0 + 60_000,
    );
    expect(retry.details).toHaveLength(1000);
    expect(sent.filter((m) => m.kind === "price.detail")).toHaveLength(1000);
  });

  it("leaves on-change detail checks out of the stale-region alert", async () => {
    const { env: queued } = capturingEnv();
    await enablePsnCanary();
    const check = (key: string, at: number) =>
      env.DB.prepare(
        "INSERT INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES ('psn', 'us', ?1, ?2, ?2)",
      )
        .bind(key, at)
        .run();
    await check("psn:product:us:UP0000-CUSA00000_00-TESTGAME00000001", t0 - 2 * DAY_MS);
    await check("psn:grid:us:deals:0", t0 - HOUR_MS);
    const psn = (await runScheduler(queued, t0)).find((s) => s.store === "psn")!;
    expect(psn.staleRegions).toEqual([]);
    await check("psn:grid:us:ps5:0", t0 - 2 * DAY_MS);
    expect(
      (await runScheduler(queued, t0 + 1)).find((s) => s.store === "psn")!.staleRegions,
    ).toEqual(["us"]);
  });
});

describe("queued sweep pages", () => {
  it.each([
    { expiredBackoff: false, scenario: "overlaps a healthy PSN read with the previous write" },
    { expiredBackoff: true, scenario: "finishes PSN back-off recovery before the next read" },
  ])("$scenario and observes a new block before reading again", async ({ expiredBackoff }) => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, streak_runs, enabled_at) VALUES ('psn', ?1, ?1, ?1, 6, 6, 6, ?1)",
    )
      .bind(t0)
      .run();
    if (expiredBackoff) {
      await env.DB.prepare(
        "INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, updated_at) VALUES ('psn', 'blocked', 2, ?1, ?2)",
      )
        .bind(t0 - 1, t0 - HOUR_MS)
        .run();
    }
    const body: PriceDetailMessage = {
      kind: "price.detail",
      store: "psn",
      region: "us",
      sweepAt: t0,
      entry: psnAdapter.detailRequest(psnProduct.data.productRetrieve.id, us),
    };
    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    const blockRead = Promise.withResolvers<void>();
    const acked: string[] = [];
    const retried: string[] = [];
    let reads = 0;
    const data = {
      get: async () => null,
      head: async () => null,
      put: async () => {
        writeStarted.resolve();
        await finishWrite.promise;
        return null;
      },
    } as unknown as R2Bucket;
    const queued = handleQueue(
      {
        queue: "test",
        messages: ["success", "block", "backoff"].map((id) => ({
          id,
          body,
          attempts: 1,
          timestamp: new Date(t0),
          ack: () => acked.push(id),
          retry: () => retried.push(id),
        })),
      } as unknown as MessageBatch<unknown>,
      { ...env, DATA: data },
      {
        fetcher: async () => new Response(),
        now: () => t0,
        fetchEntry: async () => {
          if (++reads === 1) return Response.json(psnProduct);
          if (expiredBackoff) expect(acked).toContain("success");
          blockRead.resolve();
          return new Response("blocked", { status: 429 });
        },
      },
    );
    await writeStarted.promise;
    if (!expiredBackoff) {
      await blockRead.promise;
      expect(acked).not.toContain("success");
    }
    finishWrite.resolve();
    await queued;
    expect(reads).toBe(2);
    expect(acked.sort()).toEqual(["backoff", "block", "success"]);
    expect(retried).toEqual([]);
    expect(await count("SELECT COUNT(*) AS n FROM game_price_snapshot WHERE store = 'psn'")).toBe(
      1,
    );
    expect(
      await count("SELECT consecutive_blocks AS n FROM store_health WHERE store = 'psn'"),
    ).toBe(1);
  });

  it("are dropped without a store read once the gate has closed", async () => {
    await env.DB.prepare("DELETE FROM store_canary WHERE store = 'gog'").run();
    const reads: string[] = [];
    const acked: string[] = [];
    const page: PriceListingMessage = {
      kind: "price.listing",
      store: "gog",
      region: "us",
      entry: { key: "gog:us:game:1", url: "https://catalog.gog.com/v1/catalog?page=1" },
      sweep: "full",
      sweepAt: t0,
      first: true,
    };
    await handleQueue(
      {
        queue: "test",
        messages: [
          {
            id: "p",
            body: page,
            attempts: 1,
            timestamp: new Date(),
            ack: () => acked.push("p"),
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<unknown>,
      env,
      {
        fetcher: async () => new Response(),
        now: () => t0,
        fetchEntry: async (entry) => (reads.push(entry.url), new Response("{}")),
      },
    );
    expect(acked).toEqual(["p"]);
    expect(reads).toEqual([]);
  });
});

describe("ship gate, round 2 of #77", () => {
  it("restarts a back-filled 6 h streak instead of opening it with two hourly passes", () => {
    const backfilled = {
      store: "gog",
      streak_started_at: t0,
      last_run_at: t0 + 18 * HOUR_MS,
      last_pass_at: t0 + 18 * HOUR_MS,
      last_failure: null,
      runs: 4,
      passes: 4,
      streak_runs: 4,
      streak_slot: Math.floor((t0 + 18 * HOUR_MS) / HOUR_MS),
      streak_hour: Math.floor((t0 + 18 * HOUR_MS) / HOUR_MS),
      failed_slot: null,
      enabled_at: null,
    };
    let state = nextCanaryState(backfilled, "gog", true, null, t0 + 19 * HOUR_MS);
    expect(state).toMatchObject({
      streak_runs: 1,
      streak_started_at: t0 + 19 * HOUR_MS,
      enabled_at: null,
    });
    state = nextCanaryState(state, "gog", true, null, t0 + 20 * HOUR_MS);
    expect(state).toMatchObject({ streak_runs: 2, enabled_at: null });
  });

  it("surfaces a queued batch failure even if the gate closes before the error reaches refresh", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gog', ?1, ?1)",
    )
      .bind(t0)
      .run();
    await env.DB.prepare(`CREATE TRIGGER reject_price BEFORE INSERT ON price_current
      BEGIN SELECT RAISE(ABORT, 'price write rejected'); END`).run();
    onTestFinished(async () => {
      await env.DB.prepare("DROP TRIGGER reject_price").run();
    });
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch")
          return async (statements: D1PreparedStatement[]) => {
            try {
              return await target.batch(statements);
            } catch (error) {
              await target
                .prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'gog'")
                .run();
              throw error;
            }
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(
      refreshListingEntry(
        { ...capturingEnv().env, DB: db },
        gogAdapter,
        firstPage(),
        respond({ "*": gamePage1 }),
        () => t0,
        {
          requireOpenGate: true,
        },
      ),
    ).rejects.toThrow("price write rejected");
  });

  it("commits no price from a read in flight when the gate closed, on the production paths", async () => {
    const { env: queued } = capturingEnv();
    await expect(
      refreshListingEntry(queued, gogAdapter, firstPage(), respond({ "*": gamePage1 }), () => t0, {
        requireOpenGate: true,
      }),
    ).rejects.toThrow(/canary_gate_closed/);
    expect(await count("SELECT COUNT(*) AS n FROM price_current WHERE store = 'gog'")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM price_check WHERE store = 'gog'")).toBe(0);
    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, streak_runs, enabled_at) VALUES ('gog', ?1, ?1, ?1, 6, 6, 6, ?1)",
    )
      .bind(t0)
      .run();
    const outcome = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": gamePage1 }),
      () => t0,
      { requireOpenGate: true },
    );
    expect(outcome).toMatchObject({ result: "written", changes: 100 });
  });

  it("drops a queued detail read too once the gate has closed", async () => {
    const reads: string[] = [];
    const acked: string[] = [];
    const detail = {
      kind: "price.detail",
      store: "gog",
      region: "us",
      entry: { key: "gog:us:detail:1", url: "https://api.gog.com/products/1" },
      sweepAt: t0,
    };
    await handleQueue(
      {
        queue: "test",
        messages: [
          {
            id: "d",
            body: detail,
            attempts: 1,
            timestamp: new Date(),
            ack: () => acked.push("d"),
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<unknown>,
      env,
      {
        fetcher: async () => new Response(),
        now: () => t0,
        fetchEntry: async (entry) => (reads.push(entry.url), new Response("{}")),
      },
    );
    expect(acked).toEqual(["d"]);
    expect(reads).toEqual([]);
  });
});

describe("GOG product promotion dates", () => {
  function catalog(final: string, size = 1) {
    const product = usGame.products[0];
    return {
      pages: 1,
      productCount: size,
      products: Array.from({ length: size }, (_, i) => ({
        ...product,
        id: String(i + 1),
        slug: "game_" + i,
        price: {
          baseMoney: { amount: "10.00", currency: "USD" },
          finalMoney: { amount: final, currency: "USD" },
        },
      })),
    };
  }

  async function slugScenario(base = t0, pilotDay?: string) {
    const { env: runtime, sent } = capturingEnv();
    const queued = { ...runtime, GOG_US_HOT_PILOT_DAY: pilotDay };
    const page = firstPage(base + 1000);
    const list = (body: ReturnType<typeof catalog>, at: number) =>
      refreshListingEntry(
        queued,
        gogAdapter,
        at === base ? firstPage(base) : page,
        respond({ "*": body }),
        () => at,
      );
    await list(catalog("10", 2), base);
    const failDispatch = async () => {
      vi.spyOn(queued.REFRESH_QUEUE, "sendBatch").mockRejectedValueOnce(new Error("queue down"));
      await expect(list(catalog("5", 2), base + 1000)).rejects.toThrow("queue down");
    };
    const deliver = (detail: PriceDetailMessage, slug: string, at = base + 3000) =>
      refreshListingEntry(
        queued,
        gogAdapter,
        detail,
        respond({
          [`https://www.gog.com/en/game/${slug}`]: pilotDay
            ? promoPage.replace("2026-12-03", "2026-12-05")
            : promoPage,
          "*": "window.productcardData.cardProductPromoEndDate = null;",
        }),
        () => at,
      );
    return { list, failDispatch, deliver, details: sent as PriceDetailMessage[] };
  }

  const renameFirst = () =>
    env.DB.prepare(
      "UPDATE store_product_slug SET slug='new_game' WHERE store='gog' AND product_id='1'",
    ).run();
  const firstPrice = () =>
    env.DB.prepare(
      "SELECT final_minor, sale_ends_at FROM price_current WHERE store='gog' AND product_id='1'",
    ).first();

  it("drops a disappeared GOG product when its slug moves on retry", async () => {
    const { list, failDispatch, deliver, details } = await slugScenario();
    await failDispatch();
    const retry = catalog("4");
    retry.products[0].id = "2";
    await list(retry, t0 + 2000);
    for (const detail of details) await deliver(detail, "game_0");
    expect(await firstPrice()).toEqual({ final_minor: 500, sale_ends_at: null });
    expect(details.filter((d) => d.entry.key === "gog:us:promo:1")).toHaveLength(0);
  });

  it("ignores an in-flight GOG promo when another product shares its slug", async () => {
    const { list, deliver, details } = await slugScenario();
    await list(catalog("5", 2), t0 + 1000);
    const detail = details.find((d) => d.entry.key === "gog:us:promo:1")!;
    expect(detail.entry.gogPromo?.slug).toBe("game_0");
    await env.DB.prepare(
      "UPDATE store_product_slug SET slug='game_0' WHERE store='gog' AND product_id='2'",
    ).run();
    expect((await deliver(detail, "game_0")).result).toBe("unchanged");
    expect(await firstPrice()).toEqual({ final_minor: 500, sale_ends_at: null });
  });

  it("drops staged GOG promos when a retry crosses into the pilot pause", async () => {
    const start = Date.parse("2026-12-02T18:00:00Z");
    const { list, failDispatch, deliver, details } = await slugScenario(start - 2000, "2026-12-03");
    await failDispatch();
    const retry = catalog("4", 2);
    retry.products[0].slug = "new_game";
    retry.products[1].slug = "game_0";
    const planned = await list(retry, start + 1000);
    for (const detail of details)
      await deliver(detail, "game_0", Date.parse("2026-12-04T00:00:00Z"));
    expect(await firstPrice()).toEqual({ final_minor: 400, sale_ends_at: null });
    expect(details.filter((d) => d.entry.gogPromo)).toHaveLength(0);
    expect(planned.details.filter((d) => d.gogPromo)).toHaveLength(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM listing_dispatch WHERE payload LIKE '%gogPromo%'",
      ).first("n"),
    ).toBe(0);
  });

  it("drops conflicting US GOG slugs on retry when game_0 moves to product 2", async () => {
    const { list, failDispatch, deliver, details } = await slugScenario();
    await failDispatch();
    const retry = catalog("4", 2);
    retry.products[0].slug = "new_game";
    retry.products[1].slug = "game_0";
    await list(retry, t0 + 2000);
    for (const detail of details) await deliver(detail, "game_0");
    expect(await firstPrice()).toEqual({ final_minor: 400, sale_ends_at: null });
    expect(details).toHaveLength(0);
  });

  it("rebuilds the GOG promo URL on retry when both slugs change together", async () => {
    const { list, failDispatch, deliver, details } = await slugScenario();
    await failDispatch();
    await renameFirst();
    const retry = catalog("5", 2);
    retry.products[0].slug = "new_game";
    await list(retry, t0 + 2000);
    const detail = details.find((d) => d.entry.key === "gog:us:promo:1")!;
    expect(detail.entry.url).toBe("https://www.gog.com/en/game/new_game");
    await deliver(detail, "new_game");
    expect(await firstPrice()).toEqual({
      final_minor: 500,
      sale_ends_at: Date.parse("2026-12-03T07:59:59Z"),
    });
  });

  it("ignores a GOG promo when the stored slug changes before delivery", async () => {
    const { list, deliver, details } = await slugScenario();
    await list(catalog("5", 2), t0 + 1000);
    await renameFirst();
    const detail = details.find((d) => d.entry.key === "gog:us:promo:1")!;
    expect((await deliver(detail, "game_0")).result).toBe("unchanged");
    expect(await firstPrice()).toEqual({ final_minor: 500, sale_ends_at: null });
  });

  it("delivers the latest GOG discount when the price changes again on dispatch retry", async () => {
    const { env: queued, sent } = capturingEnv();
    const page = firstPage(t0 + 1000);
    const list = (price: string, at: number) =>
      refreshListingEntry(
        queued,
        gogAdapter,
        at === t0 ? firstPage(t0) : page,
        respond({ "*": catalog(price) }),
        () => at,
      );
    await list("10", t0);
    vi.spyOn(queued.REFRESH_QUEUE, "sendBatch").mockRejectedValueOnce(new Error("queue down"));
    await expect(list("5", t0 + 1000)).rejects.toThrow("queue down");
    await list("4", t0 + 2000);

    expect(sent).toHaveLength(1);
    const detail = sent[0] as PriceDetailMessage;
    expect.soft(detail).toMatchObject({
      kind: "price.detail",
      entry: { gogPromo: { offer: { finalMinor: 400 } } },
    });
    const delivery = await refreshListingEntry(
      queued,
      gogAdapter,
      detail,
      respond({ "*": promoPage }),
      () => t0 + 3000,
    );
    expect.soft(delivery.result).toBe("written");
    expect(
      await env.DB.prepare(
        "SELECT final_minor, sale_ends_at FROM price_current WHERE store='gog' AND product_id='1'",
      ).first(),
    ).toEqual({ final_minor: 400, sale_ends_at: Date.parse("2026-12-03T07:59:59Z") });
  });

  it.each([
    { sweep: "none", retryOther: false, changedAt: 1000 },
    { sweep: "different price", retryOther: false, changedAt: 2000 },
    { sweep: "retry price", retryOther: true, changedAt: 1500 },
    { sweep: "return to staged price", retryOther: false, changedAt: 1750 },
  ])(
    "delivers both GOG discounts after a delayed dispatch retry (intervening sweep: $sweep)",
    async ({ sweep, retryOther, changedAt }) => {
      const { env: queued, sent } = capturingEnv();
      const page = firstPage(t0 + 1000);
      const list = (body: ReturnType<typeof catalog>, at: number, entry = firstPage(at)) =>
        refreshListingEntry(queued, gogAdapter, entry, respond({ "*": body }), () => at);
      await list(catalog("10", 2), t0);
      vi.spyOn(queued.REFRESH_QUEUE, "sendBatch").mockRejectedValueOnce(new Error("queue down"));
      await expect(list(catalog("5", 2), t0 + 1000, page)).rejects.toThrow("queue down");
      const other = catalog("10", 2);
      for (const product of other.products) product.price.baseMoney.amount = "20";
      if (sweep !== "none") await list(other, t0 + 1500);
      if (sweep === "return to staged price") await list(catalog("5", 2), t0 + 1750);
      await list(retryOther ? other : catalog("5", 2), t0 + 2000, page);

      expect(sent).toHaveLength(2);
      for (const detail of sent as PriceDetailMessage[]) {
        expect.soft(detail.entry.gogPromo?.listedAt).toBe(t0 + changedAt);
        const delivery = await refreshListingEntry(
          queued,
          gogAdapter,
          detail,
          respond({ "*": promoPage }),
          () => t0 + 3000,
        );
        expect.soft(delivery.result).toBe("written");
      }
      const { results } = await env.DB.prepare(
        "SELECT product_id, final_minor, sale_ends_at FROM price_current WHERE store='gog' AND product_id IN ('1','2') ORDER BY product_id",
      ).all();
      expect(results).toEqual(
        ["1", "2"].map((product_id) => ({
          product_id,
          final_minor: retryOther ? 1000 : 500,
          sale_ends_at: Date.parse("2026-12-03T07:59:59Z"),
        })),
      );
    },
  );

  it("refreshes staged GOG discounts beyond the first two changes on retry", async () => {
    const { env: queued, sent } = capturingEnv();
    const page = firstPage(t0 + 1000);
    const list = (body: ReturnType<typeof catalog>, at: number) =>
      refreshListingEntry(
        queued,
        gogAdapter,
        at === t0 ? firstPage(t0) : page,
        respond({ "*": body }),
        () => at,
      );
    await list(catalog("10", 4), t0);
    const partial = catalog("5", 4);
    partial.products.splice(0, 2, ...catalog("10", 2).products);
    vi.spyOn(queued.REFRESH_QUEUE, "sendBatch").mockRejectedValueOnce(new Error("queue down"));
    await expect(list(partial, t0 + 1000)).rejects.toThrow("queue down");
    await list(catalog("4", 4), t0 + 2000);

    expect.soft(sent).toMatchObject(
      [3, 4].map((id) => ({
        kind: "price.detail",
        entry: {
          key: `gog:us:promo:${id}`,
          gogPromo: { offer: { finalMinor: 400 }, listedAt: t0 + 2000 },
        },
      })),
    );
    for (const detail of sent as PriceDetailMessage[]) {
      const delivery = await refreshListingEntry(
        queued,
        gogAdapter,
        detail,
        respond({ "*": promoPage }),
        () => t0 + 3000,
      );
      expect.soft(delivery.result).toBe("written");
    }
    const { results } = await env.DB.prepare(
      "SELECT product_id, final_minor, sale_ends_at FROM price_current WHERE store='gog' AND product_id IN ('3','4') ORDER BY product_id",
    ).all();
    expect(results).toEqual(
      ["3", "4"].map((product_id) => ({
        product_id,
        final_minor: 400,
        sale_ends_at: Date.parse("2026-12-03T07:59:59Z"),
      })),
    );
  });

  it("drops ended GOG sales and refreshes staged prices even without new percentage changes", async () => {
    const { env: queued, sent } = capturingEnv();
    const page = firstPage(t0 + 1000);
    const list = (body: ReturnType<typeof catalog>, at: number) =>
      refreshListingEntry(
        queued,
        gogAdapter,
        at === t0 ? firstPage(t0) : page,
        respond({ "*": body }),
        () => at,
      );
    await list(catalog("10", 2), t0);
    vi.spyOn(queued.REFRESH_QUEUE, "sendBatch").mockRejectedValueOnce(new Error("queue down"));
    await expect(list(catalog("5", 2), t0 + 1000)).rejects.toThrow("queue down");
    const retry = catalog("10", 2);
    retry.products[1].price.baseMoney.amount = "20";
    await list(retry, t0 + 2000);
    expect(sent).toMatchObject([
      {
        entry: {
          key: "gog:us:promo:2",
          gogPromo: { offer: { initialMinor: 2000, finalMinor: 1000 }, listedAt: t0 + 2000 },
        },
      },
    ]);
  });

  it("caps staged and new GOG details together on dispatch retry", async () => {
    const { env: queued, sent } = capturingEnv();
    const list = (page: ReturnType<typeof catalog>, at: number) =>
      refreshListingEntry(queued, gogAdapter, firstPage(at), respond({ "*": page }), () => at);
    await list(catalog("10", 4), t0);
    const partial = catalog("10", 4);
    partial.products.splice(0, 2, ...catalog("5", 2).products);
    vi.spyOn(queued.REFRESH_QUEUE, "sendBatch").mockRejectedValueOnce(new Error("queue down"));
    await expect(list(partial, t0 + 1000)).rejects.toThrow("queue down");
    await list(catalog("5", 4), t0 + 1000);
    expect(sent).toMatchObject(
      [1, 2].map((id) => ({ kind: "price.detail", entry: { key: `gog:us:promo:${id}` } })),
    );
  });

  it("acks a queued GOG promotion without a read or write during the pilot and resumes after", async () => {
    const { env: queued, sent } = capturingEnv();
    const runtime = { ...queued, GOG_US_HOT_PILOT_DAY: "2026-12-03" };
    const start = Date.parse("2026-12-02T18:00:00Z");
    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, streak_runs, enabled_at) VALUES ('gog', ?1, ?1, ?1, 6, 6, 6, ?1)",
    )
      .bind(t0)
      .run();
    const list = (price: string, at: number) =>
      refreshListingEntry(
        runtime,
        gogAdapter,
        firstPage(at),
        respond({ "*": catalog(price) }),
        () => at,
      );
    await list("10", t0);
    await list("5", start - 1000);
    expect(sent).toHaveLength(1);
    const calls: string[] = [];
    const deliver = async (at: number) => {
      const ack = vi.fn();
      await handleQueue(
        {
          queue: "test",
          messages: [
            {
              id: "promo",
              body: sent[0],
              attempts: 1,
              timestamp: new Date(at),
              ack,
              retry: vi.fn(),
            },
          ],
          ackAll: vi.fn(),
          retryAll: vi.fn(),
        } as unknown as MessageBatch<unknown>,
        runtime,
        {
          now: () => at,
          fetcher: async () => new Response(),
          fetchEntry: respond({ "*": promoPage.replace("2026-12-03", "2026-12-05") }, calls),
        },
      );
      expect(ack).toHaveBeenCalledOnce();
    };
    const current = () =>
      env.DB.prepare("SELECT * FROM price_current WHERE store='gog' AND product_id='1'").first();
    const before = await current();
    await deliver(start);
    expect.soft(calls).toHaveLength(0);
    expect(await current()).toEqual(before);
    await deliver(Date.parse("2026-12-04T00:00:00Z"));
    expect(calls).toHaveLength(1);
    expect(await current()).toMatchObject({ sale_ends_at: Date.parse("2026-12-05T07:59:59Z") });
  });

  it("reads a changed discount by stored slug, preserves the date on replay and clears it at regular price", async () => {
    const { env: queued, sent } = capturingEnv();
    const list = (price: string, at: number) =>
      refreshListingEntry(
        queued,
        gogAdapter,
        firstPage(at),
        respond({ "*": catalog(price) }),
        () => at,
      );
    const current = () =>
      env.DB.prepare(
        "SELECT final_minor, sale_ends_at FROM price_current WHERE store='gog' AND product_id='1'",
      ).first();
    expect((await list("10", t0)).details).toEqual([]);
    await list("5", t0 + 1000);
    expect(sent).toHaveLength(1);
    const detail = sent[0] as PriceDetailMessage;
    expect(detail).toMatchObject({
      kind: "price.detail",
      entry: { url: "https://www.gog.com/en/game/game_0" },
    });
    const read = (at: number) =>
      refreshListingEntry(queued, gogAdapter, detail, respond({ "*": promoPage }), () => at);
    expect((await read(t0 + 2000)).result).toBe("written");
    expect((await list("5", t0 + 3000)).details).toEqual([]);
    expect(await current()).toEqual({
      final_minor: 500,
      sale_ends_at: Date.parse("2026-12-03T07:59:59Z"),
    });
    const changed = await list("4", t0 + 4000);
    expect(changed.details).toHaveLength(1);
    const next = sent[1] as PriceDetailMessage;
    const none = "window.productcardData.cardProductPromoEndDate = null;";
    expect(gogAdapter.parseDetail!(none, us, next.entry).offers[0]).toMatchObject({
      saleEndsAt: null,
    });
    expect(() => gogAdapter.parseDetail!("<html/>", us, next.entry)).toThrow();
    await refreshListingEntry(
      queued,
      gogAdapter,
      next,
      respond({ "*": promoPage.replace("12-03", "12-04") }),
      () => t0 + 5000,
    );
    expect(await current()).toEqual({
      final_minor: 400,
      sale_ends_at: Date.parse("2026-12-04T07:59:59Z"),
    });
    expect((await list("10", t0 + 6000)).details).toEqual([]);
    expect((await read(t0 + 7000)).result).toBe("unchanged");
    expect(await current()).toEqual({ final_minor: 1000, sale_ends_at: null });
  });

  it("ignores price changes at the same percentage and uses a stored slug absent from the listing", async () => {
    const { env: queued, sent } = capturingEnv();
    const list = (price: string, at: number) => {
      const page = catalog(price);
      page.products[0].slug = "";
      return refreshListingEntry(
        queued,
        gogAdapter,
        firstPage(at),
        respond({ "*": page }),
        () => at,
      );
    };
    await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": catalog("5") }),
      () => t0,
    );
    expect((await list("5.01", t0 + 1000)).details).toEqual([]);
    await list("3", t0 + 2000);
    expect(sent).toHaveLength(1);
    const detail = sent[0] as PriceDetailMessage;
    expect(detail.entry.url).toBe("https://www.gog.com/en/game/game_0");
    const result = await refreshListingEntry(
      queued,
      gogAdapter,
      detail,
      respond({ "*": "window.productcardData.cardProductPromoEndDate = null;" }),
      () => t0 + 3000,
    );
    expect(result).toMatchObject({ result: "unchanged", productsChecked: 1, details: [] });
    expect(
      await env.DB.prepare(
        "SELECT final_minor,sale_ends_at FROM price_current WHERE store='gog' AND product_id='1'",
      ).first(),
    ).toEqual({ final_minor: 300, sale_ends_at: null });
  });

  it("skips missing and invalid stored slugs before applying the page limit", async () => {
    const { env: queued } = capturingEnv();
    await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(),
      respond({ "*": catalog("10", 5) }),
      () => t0,
    );
    await env.DB.prepare("DELETE FROM store_product_slug WHERE product_id='1'").run();
    await env.DB.prepare("UPDATE store_product_slug SET slug='../bad' WHERE product_id='2'").run();
    const at = t0 + 1000;
    const { details } = await refreshListingEntry(
      queued,
      gogAdapter,
      firstPage(at),
      respond({ "*": catalog("5", 5) }),
      () => at,
    );
    expect(details.map((d) => d.key)).toEqual(["gog:us:promo:3", "gog:us:promo:4"]);
  });
});
