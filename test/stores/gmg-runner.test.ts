import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { handleIngest, signIngest } from "../../src/ingest";
import { DAY_MS, HOUR_MS } from "../../src/prices/engine";
import { getStoreHealth, isBackingOff } from "../../src/prices/health";
import {
  dueListingMessages,
  refreshListingEntry,
  type EntryFetcher,
} from "../../src/prices/listing";
import { runScheduler } from "../../src/prices/scheduler";
import { priceHandlers } from "../../src/prices/read";
import type { PriceDetailMessage, PriceListingMessage } from "../../src/prices/types";
import {
  classifyGmg,
  GMG_DETAILS_PER_SLICE,
  gmgAdapter,
  gmgReadsDirectly,
} from "../../src/stores/gmg/adapter";
import { parseGmgSlice } from "../../src/stores/gmg/parse";
import { GMG_REGIONS, gmgDetailEntry, gmgSliceEntry } from "../../src/stores/gmg/plan";
import us from "../fixtures/gmg/algolia-us-58000-60000.json";
import castlevaniaPage from "../fixtures/gmg/pdp-castlevania-belmonts-curse-pc.html?raw";
import dawnwalkerPage from "../fixtures/gmg/pdp-the-blood-of-dawnwalker-pc.html?raw";

const t0 = Date.parse("2026-12-03T12:00:00Z");
const region = GMG_REGIONS[0];
const sliceEntry = gmgSliceEntry(region, 58_000, 60_000);
const CASTLEVANIA = "castlevania-belmonts-curse-pc";
const sliceBody = JSON.stringify(us);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DATA.delete(["ingest/outstanding/gmg.json", "ingest/outstanding-canary/gmg.json"]);
  await clearPrices();
});

async function clearPrices() {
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
      "ingest_followup",
      "listing_signal",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
}

function listing(sweepAt: number): PriceListingMessage {
  return {
    kind: "price.listing",
    store: "gmg",
    region: "us",
    entry: sliceEntry,
    sweep: "full",
    sweepAt,
    first: true,
  };
}

function detail(productId: string, sweepAt: number): PriceDetailMessage {
  return {
    kind: "price.detail",
    store: "gmg",
    region: "us",
    entry: gmgDetailEntry(productId, region),
    sweepAt,
  };
}

const serve =
  (body: string, status = 200): EntryFetcher =>
  async () =>
    new Response(body, { status });

function sliceWithCastlevaniaAt(drp: number): string {
  const changed = structuredClone(us);
  const hit = changed.hits.find((candidate) => candidate.Url === `/games/${CASTLEVANIA}/`)!;
  hit.Regions!.US.Drp = drp;
  return JSON.stringify(changed);
}

function signal(productId: string) {
  return env.DB.prepare(
    "SELECT signal_key, signal_since, read_at, attempts FROM listing_signal WHERE store = 'gmg' AND region = 'us' AND product_id = ?",
  )
    .bind(productId)
    .first<{
      signal_key: string;
      signal_since: number;
      read_at: number | null;
      attempts: number;
    }>();
}

function confirmedBySlice(productId: string) {
  return env.DB.prepare(
    "SELECT json_extract(confirmed, '$.\"' || ?1 || '\"') AS at FROM price_check WHERE store = 'gmg' AND check_key = ?2",
  )
    .bind(productId, sliceEntry.key)
    .first<number | null>("at");
}

describe("gmg responses", () => {
  it("reads the index directly and judges index answers and product pages apart", () => {
    expect(gmgReadsDirectly(sliceEntry)).toBe(true);
    expect(gmgReadsDirectly(gmgDetailEntry(CASTLEVANIA, region))).toBe(false);
    expect(classifyGmg({ status: 200, body: sliceBody })).toBe("ok");
    expect(classifyGmg({ status: 200, body: castlevaniaPage })).toBe("ok");
    expect(classifyGmg({ status: 200, body: "<html><title>Just a moment...</title></html>" })).toBe(
      "blocked",
    );
    expect(classifyGmg({ status: 429, body: "" })).toBe("blocked");
    expect(classifyGmg({ status: 404, body: "<html>Not found</html>" })).toBe("empty");
    expect(
      classifyGmg({ status: 403, body: '{"message":"Invalid Application-ID or API key"}' }),
    ).toBe("blocked");
    expect(classifyGmg({ status: 400, body: '{"message":"Invalid API key"}' })).toBe("broken");
    expect(classifyGmg({ status: 404, body: '{"message":"Index does not exist"}' })).toBe("broken");
  });
});

describe("gmg signal-only sweeps", () => {
  const slice = (from: number, count = GMG_DETAILS_PER_SLICE + 1) => {
    const hits = Array.from({ length: count }, (_, i) => ({
      GameVariantId: from + i,
      Url: `/games/game-${from + i}/`,
      Regions: { US: { CurrencyCode: "USD", Rrp: 10, Drp: 9 } },
    }));
    return serve(JSON.stringify({ hits, nbHits: hits.length, exhaustiveNbHits: true }));
  };
  const requests = (from: number, count = GMG_DETAILS_PER_SLICE) =>
    Array.from({ length: count }, (_, i) => gmgDetailEntry(`game-${from + i}`, region));
  const dispatch = () =>
    env.DB.prepare("SELECT payload, planned, sent_at FROM listing_dispatch").first();

  // Accounting runs after staging and committing signals, before claiming the dispatch.
  async function interrupt(fetch: EntryFetcher, at = t0, adapter = gmgAdapter, sweepAt = t0) {
    await expect(
      refreshListingEntry(env, adapter, listing(sweepAt), fetch, () => at, {
        recordDay: async () => {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
  }

  it.each(["changed", "unchanged"])(
    "replays the staged slice once with %s candidates after an interruption",
    async (candidates) => {
      const message = listing(t0);
      const expected = requests(58_000);
      await interrupt(slice(58_000));
      const staged = await dispatch();
      expect(staged).toEqual({
        payload: JSON.stringify({ next: [], details: expected }),
        planned: GMG_DETAILS_PER_SLICE,
        sent_at: null,
      });

      const retry = await refreshListingEntry(
        env,
        gmgAdapter,
        message,
        slice(candidates === "changed" ? 59_000 : 58_000),
        () => t0 + 1000,
      );
      expect(retry.details).toHaveLength(GMG_DETAILS_PER_SLICE);
      expect(retry.details).toEqual(expected);
      const accepted = { ...staged, sent_at: t0 + 1000 };
      expect(await dispatch()).toEqual(accepted);

      const again = await refreshListingEntry(
        env,
        gmgAdapter,
        message,
        slice(59_000),
        () => t0 + 2000,
      );
      expect(again.details).toEqual([]);
      expect(await dispatch()).toEqual(accepted);
      expect((await signal("game-58000"))?.attempts).toBe(1);
      expect((await signal("game-59000"))?.attempts).toBe(0);
    },
  );

  it.each(["empty", "superseded"])(
    "caps a legacy unsent dispatch on %s input and leaves the rest for the next sweep",
    async (retry) => {
      const count = 2 * GMG_DETAILS_PER_SLICE;
      await interrupt(slice(58_000, count), t0 + 1000);
      // Before the per-slice cap, two interrupted reads could stage both sets of details.
      const legacy = requests(58_000, count);
      await env.DB.prepare("UPDATE listing_dispatch SET payload = ?1, planned = ?2")
        .bind(JSON.stringify({ next: [], details: legacy }), count)
        .run();

      const empty = retry === "empty";
      const at = empty ? t0 + HOUR_MS : t0;
      const body = empty ? slice(58_000, 0) : slice(59_000);
      const result = await refreshListingEntry(env, gmgAdapter, listing(t0), body, () => at);
      const kept = legacy.slice(0, GMG_DETAILS_PER_SLICE);
      expect(result.details).toHaveLength(GMG_DETAILS_PER_SLICE);
      expect(result.details).toEqual(kept);
      expect(await dispatch()).toEqual({
        payload: JSON.stringify({ next: [], details: kept }),
        planned: kept.length,
        sent_at: at,
      });
      const { results } = await env.DB.prepare(
        "SELECT product_id, attempts FROM listing_signal ORDER BY product_id",
      ).all();
      expect(results).toEqual(
        legacy.map((_, i) => ({
          product_id: `game-${58000 + i}`,
          attempts: i < kept.length ? 1 : 0,
        })),
      );

      const later = t0 + gmgAdapter.sweepEveryMs;
      const next = await refreshListingEntry(
        env,
        gmgAdapter,
        listing(later),
        slice(58_000, count),
        () => later,
      );
      expect(next.details).toEqual(legacy.slice(kept.length));
    },
  );

  it("drains staged details omitted from later listings once per sweep across interruptions", async () => {
    const legacy = requests(58_000, 24);
    await interrupt(slice(58_000, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    expect(await dispatch()).toMatchObject({ planned: 24, sent_at: null });
    await interrupt(slice(59_000), t0 + 1000);
    const run = (sweep: number, at = sweep) =>
      refreshListingEntry(env, gmgAdapter, listing(sweep), slice(59_000, 0), () => at);
    expect((await run(t0, t0 + 2000)).details).toEqual(legacy.slice(0, 12));
    expect((await run(t0, t0 + 3000)).details).toEqual([]);
    const later = t0 + gmgAdapter.sweepEveryMs;
    expect((await run(later)).details).toEqual(legacy.slice(12));
    expect((await run(later, later + 1000)).details).toEqual([]);
    expect((await run(later + gmgAdapter.sweepEveryMs)).details).toEqual([]);
    const { results } = await env.DB.prepare(
      "SELECT planned FROM listing_dispatch WHERE sent_at IS NOT NULL ORDER BY created_at",
    ).all();
    expect(results).toEqual([{ planned: 12 }, { planned: 12 }]);
    expect((await signal("game-58023"))?.attempts).toBe(1);
    expect((await signal("game-59000"))?.attempts).toBe(0);
  });

  it("replays the accepted relay reply without advancing the deferred slice", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gmg', ?1, ?1)",
    )
      .bind(t0)
      .run();
    const empty = slice(58_000, 0);
    const due = await ingest({ type: "due" }, empty);
    const { ticket } = (due.body.pages as Issued[]).find(
      (page) => page.entry.key === sliceEntry.key,
    )!;
    await interrupt(slice(58_000, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    const relay = (at: number) => ingest({ type: "page", ticket }, empty, at);
    const accepted = await relay(t0 + 1000);
    expect((accepted.body.next as Issued[]).map((page) => page.entry)).toEqual(requests(58_000));
    // The response was lost after acceptance. The collector repeats the same ticket.
    expect(await relay(t0 + 2000)).toEqual(accepted);
    expect((await signal("game-58000"))?.attempts).toBe(1);
    expect((await signal("game-58012"))?.attempts).toBe(0);
  });

  it("recovers an unsent relay after repeated reply failures and parent expiry", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gmg', ?1, ?1)",
    )
      .bind(t0)
      .run();
    const empty = slice(58_000, 0);
    const due = async (at: number) => {
      const pages = (await ingest({ type: "due" }, empty, at)).body.pages as Issued[];
      return pages.find((page) => page.entry.key === sliceEntry.key)?.ticket;
    };
    const first = await due(t0);
    await interrupt(slice(58_100, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    const relay = async (ticket: string | undefined, at: number) => {
      const reply = await ingest({ type: "page", ticket }, empty, at);
      return (reply.body.next as Issued[]).map((page) => page.entry);
    };
    expect(await relay(first, t0 + 1000)).toEqual(requests(58_100));
    const later = t0 + gmgAdapter.sweepEveryMs;
    const ticket = await due(later);
    const failing = new Proxy(env.DATA, {
      get: (target, property) =>
        property === "put"
          ? (key: string, ...rest: unknown[]) =>
              key.startsWith("ingest/replies/")
                ? Promise.reject(new Error("reply interrupted"))
                : target.put(key, ...(rest as [string]))
          : Reflect.get(target, property).bind(target),
    });
    for (const delay of [1000, 2000]) {
      await expect(ingest({ type: "page", ticket }, empty, later + delay, failing)).rejects.toThrow(
        "reply interrupted",
      );
    }
    const expired = later + 31 * 60_000;
    expect(await due(expired)).toBeUndefined();
    expect((await ingest({ type: "page", ticket }, empty, expired)).status).toBe(400);
    expect(
      await env.DB.prepare(
        "SELECT settled_at FROM ingest_followup WHERE store = 'gmg' AND job ->> '$.entry.key' = ?",
      )
        .bind(sliceEntry.key)
        .first("settled_at"),
    ).toBe(later + 1000);
    expect.soft((await signal("game-58112"))?.attempts).toBe(0);
    const next = later + gmgAdapter.sweepEveryMs;
    expect(await relay(await due(next), next + 1000)).toEqual(requests(58_112));
    expect((await signal("game-58112"))?.attempts).toBe(1);
    expect(
      await env.DB.prepare("SELECT count(*) n FROM listing_dispatch WHERE sent_at IS NULL").first(
        "n",
      ),
    ).toBe(0);
  });

  it("drains a retired slice after backoff without repeating a newer cross-page read", async () => {
    await interrupt(slice(58_200, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    const empty = slice(58_000, 0);
    await refreshListingEntry(env, gmgAdapter, listing(t0), empty, () => t0 + 1000);
    const other = (at: number) => ({
      ...listing(at),
      entry: gmgSliceEntry(region, 58_000, 59_000),
    });
    const at = t0 + 2000;
    const overlap = await refreshListingEntry(
      env,
      gmgAdapter,
      other(t0),
      slice(58_212, 2),
      () => at,
    );
    expect(overlap.details).toEqual(requests(58_212, 2));
    const page = detail("game-58212", t0);
    await refreshListingEntry(
      env,
      gmgAdapter,
      { ...page, requestedAt: at },
      serve(castlevaniaPage.replaceAll(CASTLEVANIA, "game-58212")),
      () => at + 1000,
    );
    await refreshListingEntry(
      env,
      gmgAdapter,
      { ...page, requestedAt: at - 1 },
      serve("gone", 404),
      () => at + 2000,
    );
    expect((await signal("game-58212"))?.read_at).toBe(at);
    const run = async (when: number, body = empty) =>
      (await refreshListingEntry(env, gmgAdapter, other(when), body, () => when)).details;
    const later = t0 + gmgAdapter.sweepEveryMs;
    expect(await run(later, slice(58_300, 12))).toEqual([
      ...requests(58_214, 10),
      ...requests(58_300, 2),
    ]);
    const ledger = () => env.DB.prepare("SELECT * FROM listing_dispatch ORDER BY name").all();
    const before = (await ledger()).results;
    expect(await run(later + gmgAdapter.sweepEveryMs)).toEqual([]);
    expect((await ledger()).results).toEqual(before);
    expect(await run(at + DAY_MS)).toEqual(requests(58_213, 1));
    expect(await run(at + 9 * DAY_MS)).toEqual([]);
    expect(
      await env.DB.prepare("SELECT count(*) n FROM listing_dispatch WHERE sent_at IS NULL").first(
        "n",
      ),
    ).toBe(0);
  });

  it("retains deferred weekly reads behind pending changes, then drains them", async () => {
    await interrupt(slice(58_400, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    await env.DB.prepare("UPDATE listing_signal SET signal_since = ?1, read_at = ?1")
      .bind(t0 - 8 * DAY_MS)
      .run();
    await refreshListingEntry(env, gmgAdapter, listing(t0), slice(58_000, 0), () => t0 + 1000);
    await env.DB.prepare(
      "UPDATE listing_signal SET signal_since = ? WHERE product_id BETWEEN 'game-58400' AND 'game-58411'",
    )
      .bind(t0 + 2000)
      .run();
    const later = t0 + 2 * DAY_MS;
    const due = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(later),
      slice(58_400, 12),
      () => later,
    );
    expect(due.details).toEqual(requests(58_400));
    const next = later + gmgAdapter.sweepEveryMs;
    const rest = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(next),
      slice(58_000, 0),
      () => next,
    );
    expect(rest.details).toEqual(requests(58_412));
  });

  async function interruptWeekly() {
    const start = t0 - 7 * DAY_MS;
    const products = slice(58_000, 12);
    await refreshListingEntry(env, gmgAdapter, listing(start), products, () => start);
    await env.DB.prepare(
      "UPDATE listing_signal SET read_at = ?1, attempts = 0, attempted_at = NULL",
    )
      .bind(start)
      .run();
    await interrupt(products);
  }

  it("shares the first due sweep and later sweeps with staged weekly reads", async () => {
    await interruptWeekly();
    const run = (at: number, from: number) =>
      refreshListingEntry(env, gmgAdapter, listing(at), slice(from), () => at);
    const later = t0 + gmgAdapter.sweepEveryMs;
    const first = await run(later, 59_000);
    expect(first.details).toHaveLength(12);
    expect(first.details).toEqual(
      expect.arrayContaining([...requests(58_000, 8), ...requests(59_000, 4)]),
    );
    const second = await run(later + gmgAdapter.sweepEveryMs, 59_100);
    expect(second.details).toHaveLength(12);
    expect(second.details).toEqual(
      expect.arrayContaining([...requests(58_008, 4), ...requests(59_100, 8)]),
    );
  });

  it("bounds expired dispatches across interruptions without losing a one-sweep arrival", async () => {
    await interruptWeekly();
    const restart = (i: number) => t0 + i * 31 * 60_000;
    const counts = [];
    for (let i = 1; i <= 8; i++) {
      const at = restart(i);
      await interrupt(slice(59_000 + 12 * i, 12), at, gmgAdapter, at);
      counts.push(
        await env.DB.prepare(
          `SELECT count(*) AS batches, sum(json_array_length(payload, '$.details')) AS products
         FROM listing_dispatch WHERE sent_at IS NULL`,
        ).first(),
      );
    }
    expect(counts).toEqual(Array(8).fill({ batches: 2, products: 16 }));
    expect((await signal("game-59012"))?.attempts).toBe(0);
    const resume = (i: number) => {
      const at = restart(i);
      return refreshListingEntry(
        env,
        gmgAdapter,
        listing(at),
        slice(59_000 + 12 * i, 12),
        () => at,
      );
    };
    const first = await resume(9);
    expect(first.details).toHaveLength(12);
    expect(first.details).toEqual(
      expect.arrayContaining([...requests(58_000, 8), ...requests(59_012, 4)]),
    );
    expect((await resume(9)).details).toEqual([]);
    expect((await signal("game-59012"))?.attempts).toBe(1);
    const second = await resume(10);
    expect(second.details).toHaveLength(12);
    expect(second.details).toEqual(expect.arrayContaining(requests(58_008, 4)));
  });

  it("leaves a live batch available to its ticket until expiry", async () => {
    await interruptWeekly();
    const empty = slice(58_000, 0);
    const run = (at: number) => refreshListingEntry(env, gmgAdapter, listing(at), empty, () => at);
    expect((await run(t0 + 30 * 60_000 - 1)).details).toEqual([]);
    expect((await run(t0 + 30 * 60_000)).details).toEqual(requests(58_000));
  });

  it("bounds dispatch cleanup and keeps an expired unsent batch until it drains", async () => {
    await interrupt(slice(58_500, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    await env.DB.prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at, sent_at)
       SELECT 'listing:gmg:done:' || key, '{}', ?1, ?1 FROM json_each(?2)`,
    )
      .bind(t0, JSON.stringify(Array(1001).fill(0)))
      .run();
    const at = t0 + 3 * DAY_MS;
    const queue = { send: async () => undefined, sendBatch: async () => undefined };
    const cleanup = () =>
      runScheduler({ ...env, REFRESH_QUEUE: queue as unknown as Queue }, at, null);
    const count = () => env.DB.prepare("SELECT count(*) n FROM listing_dispatch").first("n");
    await cleanup();
    expect(await count()).toBe(2);
    await cleanup();
    expect(await count()).toBe(1);
    const run = async (when: number) =>
      (await refreshListingEntry(env, gmgAdapter, listing(when), slice(58_000, 0), () => when))
        .details;
    expect(await run(at)).toEqual(requests(58_500));
    expect(await run(at + gmgAdapter.sweepEveryMs)).toEqual(requests(58_512));
    expect(await count()).toBe(2);
  });

  it("honors fresh reads and backoff as a smaller budget drains the remaining keys", async () => {
    await interrupt(slice(58_000, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    const run = async (at: number) =>
      (
        await refreshListingEntry(
          env,
          { ...gmgAdapter, detailsPerPage: 8 },
          listing(at),
          slice(58_000, 0),
          () => at + 1000,
        )
      ).details;
    expect(await run(t0)).toEqual(requests(58_000, 8));
    await env.DB.batch([
      env.DB.prepare("UPDATE listing_signal SET read_at = ? WHERE product_id = 'game-58008'").bind(
        t0 + 2000,
      ),
      env.DB.prepare(
        "UPDATE listing_signal SET attempts = 1, attempted_at = ? WHERE product_id = 'game-58009'",
      ).bind(t0 + 2000),
    ]);
    expect(await run(t0 + gmgAdapter.sweepEveryMs)).toEqual(requests(58_010, 8));
    expect(await run(t0 + 2 * gmgAdapter.sweepEveryMs)).toEqual(requests(58_018, 6));
    expect((await signal("game-58008"))?.attempts).toBe(0);
    expect((await signal("game-58009"))?.attempts).toBe(1);
  });

  it("refreshes a deferred request in place and ignores older observations", async () => {
    const old = {
      ...gmgAdapter,
      detailsPerPage: 24,
      detailRequest: (id: string) => ({
        ...gmgDetailEntry(id, region),
        url: "https://example.test/old",
        known: { old: { id: "old" } },
      }),
    };
    const empty = slice(58_000, 0);
    await interrupt(slice(58_000, 24), t0, old);
    await interrupt(empty, t0 + 1000);
    await interrupt(slice(58_023, 1), t0 + 3000);
    await interrupt(slice(58_023, 1), t0 + 2000, { ...old, detailsPerPage: 12 });
    const run = (at: number) =>
      refreshListingEntry(env, gmgAdapter, listing(at), empty, () => at + 4000);
    expect((await run(t0)).details).toHaveLength(12);
    const later = t0 + gmgAdapter.sweepEveryMs;
    const tail = await run(later);
    expect(tail.details).toHaveLength(12);
    expect(tail.details.at(-1)).toEqual(gmgDetailEntry("game-58023", region));
  });

  it("keeps overflow pending through stale, gated and over-budget sweeps", async () => {
    const empty = slice(58_000, 0);
    await interrupt(slice(58_000, 24), t0, { ...gmgAdapter, detailsPerPage: 24 });
    await refreshListingEntry(env, gmgAdapter, listing(t0), empty, () => t0 + 1000);
    const later = t0 + gmgAdapter.sweepEveryMs;
    const run = (sweep: number, at: number) =>
      refreshListingEntry(env, gmgAdapter, listing(sweep), empty, () => at, {
        gateOpenedBy: sweep,
      });
    await expect(run(later, later)).rejects.toThrow("canary_gate_closed");
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gmg', ?1, ?1)",
    )
      .bind(t0)
      .run();
    expect((await run(later, t0)).details).toEqual([]);
    await env.DB.prepare(
      "INSERT INTO listing_dispatch (name, payload, created_at, sweep, planned) VALUES ('other', '{}', ?1, ?2, 2989)",
    )
      .bind(later, `gmg:us:full:${later}`)
      .run();
    expect(await run(later, later)).toMatchObject({ result: "broken", details: [] });
    expect((await signal("game-58012"))?.attempts).toBe(0);
    const next = later + gmgAdapter.sweepEveryMs;
    expect((await run(next, next)).details).toEqual(requests(58_012));
  });

  it("refreshes matching staged entries in place before a delayed claim", async () => {
    await interrupt(slice(58_001));
    // The first staged key ranks just outside the retry's top 12, the second is in both.
    const expected = requests(58_001).reverse();
    const outdated = expected.map((entry) => ({
      ...entry,
      url: "https://example.test/old",
      init: { method: "POST" },
      known: { old: { id: "old" } },
    }));
    await env.DB.prepare("UPDATE listing_dispatch SET payload = ?")
      .bind(JSON.stringify({ next: [], details: outdated }))
      .run();

    await interrupt(slice(58_000), t0 + 1000);
    expect(await dispatch()).toEqual({
      payload: JSON.stringify({ next: [], details: expected }),
      planned: expected.length,
      sent_at: null,
    });
    const claim = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(t0),
      slice(58_000, 0),
      () => t0 + HOUR_MS,
    );
    expect(claim.details).toEqual(expected);
  });

  it("writes no price from the index and asks for product pages within the budget, Steam-linked first", async () => {
    const outcome = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(t0),
      serve(sliceBody),
      () => t0,
    );
    expect(outcome.result).toBe("unchanged");
    expect(outcome.priceRowsWritten).toBe(0);
    const prices = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM price_current WHERE store = 'gmg'",
    ).first<number>("n");
    expect(prices).toBe(0);

    const offers = parseGmgSlice(sliceBody, region, sliceEntry).offers;
    const expected = [...offers]
      .sort(
        (a, b) =>
          Number(!a.meta?.steamAppId) - Number(!b.meta?.steamAppId) ||
          (a.productId < b.productId ? -1 : 1),
      )
      .slice(0, GMG_DETAILS_PER_SLICE)
      .map((offer) => gmgDetailEntry(offer.productId, region).key);
    expect(offers.length).toBeGreaterThan(GMG_DETAILS_PER_SLICE);
    expect(outcome.details.map((entry) => entry.key)).toEqual(expected);
    expect(outcome.details.map((entry) => entry.key)).toContain(
      gmgDetailEntry(CASTLEVANIA, region).key,
    );
    const signals = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM listing_signal WHERE store = 'gmg' AND read_at IS NULL",
    ).first<number>("n");
    expect(signals).toBe(offers.length);
  });

  it("logs rejected hits by fixed code whatever their url quotes, and keeps the other hits' signals", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const broken = structuredClone(us);
    broken.hits[0].Url = "/games/fake-game/?session=FAKE";
    broken.hits[1].Url = "/games/fake-game/?region=FAKE";
    broken.hits[2].Url = "/games/fake-game/?price=currency_mismatch";
    broken.hits[3].Regions!.US.CurrencyCode = "FAKE region";
    const { offers } = parseGmgSlice(sliceBody, region, sliceEntry);
    const kept = parseGmgSlice(JSON.stringify(broken), region, sliceEntry);
    expect(kept.offers).toEqual(offers.slice(4));
    expect(kept.rejected.map(({ reason }) => reason)).toEqual([
      'unusable url "/games/fake-game/?session=FAKE"',
      'unusable url "/games/fake-game/?region=FAKE"',
      'unusable url "/games/fake-game/?price=currency_mismatch"',
      'currency "FAKE region"',
    ]);

    const outcome = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(t0),
      serve(JSON.stringify(broken)),
      () => t0,
    );
    expect(outcome).toMatchObject({ productsChecked: us.hits.length, rejected: 4 });
    expect(warn.mock.calls).toEqual([
      [
        {
          event: "price_rejected",
          store: "gmg",
          region: "us",
          checkKey: sliceEntry.key,
          rejected: { identity: 3, currency: 1 },
          count: 4,
        },
      ],
    ]);
    const signals = await env.DB.prepare(
      "SELECT product_id FROM listing_signal WHERE store = 'gmg' ORDER BY product_id",
    ).all<{ product_id: string }>();
    expect(signals.results.map((row) => row.product_id)).toEqual(
      kept.offers.map((offer) => offer.productId).sort(),
    );
  });

  it("writes the page's price, confirms it from an unchanged index, and reads the page again only on change", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    const page = await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, t0),
      serve(castlevaniaPage),
      () => t0 + 60_000,
    );
    expect(page).toMatchObject({ result: "written", changes: 1 });
    const row = await env.DB.prepare(
      "SELECT status, final_minor, initial_minor, source_route FROM price_current WHERE store = 'gmg' AND product_id = ?",
    )
      .bind(CASTLEVANIA)
      .first();
    expect(row).toMatchObject({
      status: "priced",
      final_minor: 2249,
      initial_minor: 2999,
      source_route: "scrape",
    });
    expect((await signal(CASTLEVANIA))?.read_at).toBe(t0 + 60_000);
    const pageRows = await env.DB.prepare(
      "SELECT check_key FROM price_check WHERE store = 'gmg' ORDER BY check_key",
    ).all<{ check_key: string }>();
    expect(pageRows.results.map((r) => r.check_key)).toEqual(["gmg:us:ids:58000-60000"]);

    const unchanged = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(t0 + 6 * HOUR_MS),
      serve(sliceBody),
      () => t0 + 6 * HOUR_MS,
    );
    expect(unchanged.details.map((entry) => entry.key)).not.toContain(
      gmgDetailEntry(CASTLEVANIA, region).key,
    );
    expect(await confirmedBySlice(CASTLEVANIA)).toBe(t0 + 6 * HOUR_MS);

    const changedAt = t0 + 12 * HOUR_MS;
    const changed = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(changedAt),
      serve(sliceWithCastlevaniaAt(19.99)),
      () => changedAt,
    );
    expect(changed.details[0].key).toBe(gmgDetailEntry(CASTLEVANIA, region).key);
    expect(await confirmedBySlice(CASTLEVANIA)).toBeNull();
    const stillListed = await env.DB.prepare(
      "SELECT final_minor FROM price_current WHERE store = 'gmg' AND product_id = ?",
    )
      .bind(CASTLEVANIA)
      .first<number>("final_minor");
    expect(stillListed).toBe(2249);
    expect((await signal(CASTLEVANIA))?.signal_since).toBe(changedAt);
  });

  it("keeps a newer index read when an older one of the same slice arrives late", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    const newer = t0 + 12 * HOUR_MS;
    await refreshListingEntry(
      env,
      gmgAdapter,
      listing(newer),
      serve(sliceWithCastlevaniaAt(19.99)),
      () => newer,
    );
    const before = await signal(CASTLEVANIA);
    const late = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(t0 + 6 * HOUR_MS),
      serve(sliceBody),
      () => newer - 1000,
    );
    expect(late.details).toEqual([]);
    expect(await signal(CASTLEVANIA)).toEqual(before);
  });

  it("writes each product page whatever order their relays commit in", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    await refreshListingEntry(
      env,
      gmgAdapter,
      detail("the-blood-of-dawnwalker-pc", t0),
      serve(dawnwalkerPage),
      () => t0 + 3000,
    );
    const earlier = await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, t0),
      serve(castlevaniaPage),
      () => t0 + 2000,
    );
    expect(earlier).toMatchObject({ result: "written", changes: 1 });
    expect((await signal(CASTLEVANIA))?.read_at).toBe(t0 + 2000);
  });

  it("reads an unchanged product's page again after the adapter's own revalidation interval", async () => {
    const often = { ...gmgAdapter, signalRevalidateAfterMs: 2 * DAY_MS };
    await refreshListingEntry(env, often, listing(t0), serve(sliceBody), () => t0);
    await refreshListingEntry(
      env,
      often,
      detail(CASTLEVANIA, t0),
      serve(castlevaniaPage),
      () => t0 + 60_000,
    );
    const key = gmgDetailEntry(CASTLEVANIA, region).key;
    const day = t0 + DAY_MS + HOUR_MS;
    expect(
      (
        await refreshListingEntry(env, often, listing(day), serve(sliceBody), () => day)
      ).details.map((entry) => entry.key),
    ).not.toContain(key);
    const due = t0 + 2 * DAY_MS + HOUR_MS;
    expect(
      (await refreshListingEntry(env, often, listing(due), serve(sliceBody), () => due)).details[0]
        .key,
    ).toBe(key);
  });

  it("spends a saturated page budget on pending price changes before weekly revalidation", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    await env.DB.prepare(
      "UPDATE listing_signal SET read_at = ?1, attempts = 0, attempted_at = NULL WHERE store = 'gmg'",
    )
      .bind(t0)
      .run();
    await env.DB.prepare(
      "UPDATE listing_signal SET signal_since = ?1 WHERE store = 'gmg' AND product_id = ?2",
    )
      .bind(t0 + HOUR_MS, CASTLEVANIA)
      .run();
    const due = t0 + 7 * DAY_MS + HOUR_MS;
    const result = await refreshListingEntry(
      env,
      { ...gmgAdapter, detailsPerPage: 1 },
      listing(due),
      serve(sliceBody),
      () => due,
    );
    expect(result.details.map((entry) => entry.key)).toEqual([
      gmgDetailEntry(CASTLEVANIA, region).key,
    ]);
    expect(await confirmedBySlice(CASTLEVANIA)).toBeNull();
  });

  it("stops confirming a page price once its sale has ended or its read is five weeks old, and reads it again", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, t0),
      serve(castlevaniaPage),
      () => t0 + 60_000,
    );
    const key = gmgDetailEntry(CASTLEVANIA, region).key;

    const justBefore = t0 + 7 * DAY_MS;
    expect(
      (
        await refreshListingEntry(
          env,
          gmgAdapter,
          listing(justBefore),
          serve(sliceBody),
          () => justBefore,
        )
      ).details.map((entry) => entry.key),
    ).not.toContain(key);
    const aging = t0 + 7 * DAY_MS + HOUR_MS;
    const revalidate = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(aging),
      serve(sliceBody),
      () => aging,
    );
    expect(revalidate.details[0].key).toBe(key);
    expect(await confirmedBySlice(CASTLEVANIA)).toBe(aging);

    const old = t0 + 36 * DAY_MS;
    await refreshListingEntry(env, gmgAdapter, listing(old), serve(sliceBody), () => old);
    expect(await confirmedBySlice(CASTLEVANIA)).toBeNull();

    await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, old),
      serve(castlevaniaPage),
      () => old + 1000,
    );
    await env.DB.prepare(
      "UPDATE price_current SET sale_ends_at = ?1 WHERE store = 'gmg' AND product_id = ?2",
    )
      .bind(old + HOUR_MS, CASTLEVANIA)
      .run();
    const ended = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(old + 6 * HOUR_MS),
      serve(sliceBody),
      () => old + 6 * HOUR_MS,
    );
    expect(ended.details[0].key).toBe(key);
    expect(await confirmedBySlice(CASTLEVANIA)).toBeNull();
  });

  it("leaves a product pending without backing off the store when its page is gone or does not validate, and asks again later", async () => {
    const alone = JSON.stringify({
      ...us,
      hits: us.hits.filter((hit) => hit.Url === `/games/${CASTLEVANIA}/`),
      nbHits: 1,
    });
    const key = gmgDetailEntry(CASTLEVANIA, region).key;
    const first = await refreshListingEntry(env, gmgAdapter, listing(t0), serve(alone), () => t0);
    expect(first.details.map((entry) => entry.key)).toEqual([key]);
    const gone = await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, t0),
      serve("<html>Not found</html>", 404),
      () => t0 + 1000,
    );
    expect(gone.result).toBe("unchanged");
    const elsewhere = await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, t0),
      serve(dawnwalkerPage),
      () => t0 + 2000,
    );
    expect(elsewhere).toMatchObject({ result: "unchanged", rejected: 1 });
    expect(isBackingOff(await getStoreHealth(env.DB, "gmg"), t0 + 3000)).toBe(false);
    expect(await signal(CASTLEVANIA)).toMatchObject({ read_at: null, attempts: 1 });
    const rows = await env.DB.prepare("SELECT check_key FROM price_check WHERE store = 'gmg'").all<{
      check_key: string;
    }>();
    expect(rows.results.map((row) => row.check_key)).toEqual([sliceEntry.key]);

    const at = (ms: number) =>
      refreshListingEntry(env, gmgAdapter, listing(t0 + ms), serve(alone), () => t0 + ms);
    expect((await at(6 * HOUR_MS)).details).toEqual([]);
    expect((await at(DAY_MS + HOUR_MS)).details.map((entry) => entry.key)).toEqual([key]);
    expect((await at(2 * DAY_MS + HOUR_MS)).details).toEqual([]);
    expect((await at(3 * DAY_MS + 2 * HOUR_MS)).details.map((entry) => entry.key)).toEqual([key]);
  });

  it("keeps a third of a page's reads for never-read products while products due again fill the rest", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    const offers = parseGmgSlice(sliceBody, region, sliceEntry).offers;
    const read = offers.slice(0, Math.ceil(offers.length / 2)).map((offer) => offer.productId);
    await env.DB.prepare(
      "UPDATE listing_signal SET read_at = ?1, attempts = 0, attempted_at = NULL WHERE store = 'gmg' AND product_id IN (SELECT value FROM json_each(?2))",
    )
      .bind(t0, JSON.stringify(read))
      .run();
    await env.DB.prepare(
      "UPDATE listing_signal SET attempts = 0, attempted_at = NULL WHERE store = 'gmg'",
    ).run();
    const later = t0 + 29 * DAY_MS;
    const outcome = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(later),
      serve(sliceBody),
      () => later,
    );
    const asked = outcome.details.map((entry) => entry.key.replace(/^gmg:us:product:/, ""));
    expect(asked).toHaveLength(GMG_DETAILS_PER_SLICE);
    expect(asked.filter((id) => !read.includes(id))).toHaveLength(
      Math.ceil(GMG_DETAILS_PER_SLICE / 3),
    );
  });

  it("does not let a page read asked for before the index changed validate the new entry", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    const changedAt = t0 + 6 * HOUR_MS;
    await refreshListingEntry(
      env,
      gmgAdapter,
      listing(changedAt),
      serve(sliceWithCastlevaniaAt(19.99)),
      () => changedAt,
    );
    const slow = { ...detail(CASTLEVANIA, t0), requestedAt: t0 + 1000 };
    await refreshListingEntry(
      env,
      gmgAdapter,
      slow,
      serve(castlevaniaPage),
      () => changedAt + 1000,
    );
    expect((await signal(CASTLEVANIA))?.read_at).toBe(t0 + 1000);
    const next = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(changedAt + 6 * HOUR_MS),
      serve(sliceWithCastlevaniaAt(19.99)),
      () => changedAt + 6 * HOUR_MS,
    );
    expect(await confirmedBySlice(CASTLEVANIA)).toBeNull();
    expect(next.details[0].key).toBe(gmgDetailEntry(CASTLEVANIA, region).key);
    await refreshListingEntry(
      env,
      gmgAdapter,
      { ...detail(CASTLEVANIA, t0), requestedAt: changedAt + 2 * HOUR_MS },
      serve(castlevaniaPage),
      () => changedAt + 3 * HOUR_MS,
    );
    const stale = await refreshListingEntry(
      env,
      gmgAdapter,
      { ...detail(CASTLEVANIA, t0), requestedAt: changedAt + HOUR_MS },
      serve(castlevaniaPage.replace(/"Price": 22\.49/g, '"Price": 9.99')),
      () => changedAt + 4 * HOUR_MS,
    );
    expect(stale).toMatchObject({ result: "unchanged", changes: 0 });
    expect((await signal(CASTLEVANIA))?.read_at).toBe(changedAt + 2 * HOUR_MS);
    const price = await env.DB.prepare(
      "SELECT final_minor FROM price_current WHERE store = 'gmg' AND product_id = ?",
    )
      .bind(CASTLEVANIA)
      .first<number>("final_minor");
    expect(price).toBe(2249);
  });

  it("withdraws a validated page price when a newer read of the page finds it gone", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, t0),
      serve(castlevaniaPage),
      () => t0 + 60_000,
    );
    await refreshListingEntry(
      env,
      gmgAdapter,
      listing(t0 + 6 * HOUR_MS),
      serve(sliceBody),
      () => t0 + 6 * HOUR_MS,
    );
    expect(await confirmedBySlice(CASTLEVANIA)).toBe(t0 + 6 * HOUR_MS);
    const goneAt = t0 + DAY_MS + 2 * HOUR_MS;
    await refreshListingEntry(
      env,
      gmgAdapter,
      { ...detail(CASTLEVANIA, goneAt), requestedAt: goneAt },
      serve("<html>Not found</html>", 404),
      () => goneAt + 1000,
    );
    const next = await refreshListingEntry(
      env,
      gmgAdapter,
      listing(goneAt + 6 * HOUR_MS),
      serve(sliceBody),
      () => goneAt + 6 * HOUR_MS,
    );
    expect(await confirmedBySlice(CASTLEVANIA)).toBeNull();
    expect(next.details.map((entry) => entry.key)).toContain(
      gmgDetailEntry(CASTLEVANIA, region).key,
    );
    await refreshListingEntry(
      env,
      gmgAdapter,
      { ...detail(CASTLEVANIA, goneAt), requestedAt: goneAt + 7 * HOUR_MS },
      serve(castlevaniaPage),
      () => goneAt + 7 * HOUR_MS,
    );
    await refreshListingEntry(
      env,
      gmgAdapter,
      listing(goneAt + 12 * HOUR_MS),
      serve(sliceBody),
      () => goneAt + 12 * HOUR_MS,
    );
    expect(await confirmedBySlice(CASTLEVANIA)).toBe(goneAt + 12 * HOUR_MS);
  });

  describe.each([
    { product: "a validated product", validated: true },
    { product: "a product no page has validated", validated: false },
  ])("an unreadable page of $product asked for after a readable one", ({ validated }) => {
    const asked = t0 + 6 * HOUR_MS;
    const minute = 60_000;
    const readable = (body: string, arrives: number) => () =>
      refreshListingEntry(
        env,
        gmgAdapter,
        { ...detail(CASTLEVANIA, t0), requestedAt: asked },
        serve(body),
        () => asked + arrives * minute,
      );
    const unreadable = (arrives: number) => () =>
      refreshListingEntry(
        env,
        gmgAdapter,
        { ...detail(CASTLEVANIA, t0), requestedAt: asked + 10 * minute },
        serve(dawnwalkerPage),
        () => asked + arrives * minute,
      );
    const served = async (now: number) => {
      vi.useFakeTimers({ toFake: ["Date"], now });
      try {
        const url = new URL(`https://game-data-api.test/v1/prices/gmg/${CASTLEVANIA}?region=us`);
        const response = await priceHandlers.product({
          request: new Request(url),
          env,
          ctx: {} as ExecutionContext,
          url,
          params: { store: "gmg", productId: CASTLEVANIA },
          requestId: "test",
        });
        const { prices } = await response.json<{
          prices: { status: string; price: { finalMinor: number } | null }[];
        }>();
        return { status: prices[0].status, finalMinor: prices[0].price?.finalMinor ?? null };
      } finally {
        vi.useRealTimers();
      }
    };

    it.each([
      { price: "a new price", body: castlevaniaPage.replaceAll("22.49", "19.99"), minor: 1999 },
      { price: "the same price", body: castlevaniaPage, minor: 2249 },
    ])(
      "keeps $price from the readable page and stops confirming it, in either arrival order",
      async ({ body, minor }) => {
        for (const [order, pages] of Object.entries({
          "readable first": [readable(body, 1), unreadable(11)],
          "unreadable first": [unreadable(11), readable(body, 20)],
        })) {
          await clearPrices();
          await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
          if (validated)
            await refreshListingEntry(
              env,
              gmgAdapter,
              detail(CASTLEVANIA, t0),
              serve(castlevaniaPage),
              () => t0 + minute,
            );
          for (const relay of pages) await relay();
          expect(await served(asked + 21 * minute), order).toEqual({
            status: "priced",
            finalMinor: minor,
          });

          const later = t0 + 4 * DAY_MS;
          const next = await refreshListingEntry(
            env,
            gmgAdapter,
            listing(later),
            serve(sliceBody),
            () => later,
          );
          expect(await served(later), order).toEqual({ status: "stale", finalMinor: null });
          expect(
            next.details.map((entry) => entry.key),
            order,
          ).toContain(gmgDetailEntry(CASTLEVANIA, region).key);
        }
      },
    );
  });

  it("serves a discount past its stored end without an amount, on both price endpoints", async () => {
    // The fixture's sale ends on 2026-12-31.
    const now = t0;
    vi.useFakeTimers({ toFake: ["Date"], now });
    onTestFinished(() => void vi.useRealTimers());
    await refreshListingEntry(
      env,
      gmgAdapter,
      listing(now - HOUR_MS),
      serve(sliceBody),
      () => now - HOUR_MS,
    );
    await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, now - HOUR_MS),
      serve(castlevaniaPage),
      () => now - HOUR_MS + 1000,
    );
    const call = (handler: "list" | "product", path: string) =>
      priceHandlers[handler]({
        request: new Request(`https://game-data-api.test${path}`),
        env,
        ctx: {} as ExecutionContext,
        url: new URL(`https://game-data-api.test${path}`),
        params: { store: "gmg", productId: CASTLEVANIA },
        requestId: "test",
      });
    const product = async () =>
      (
        await (
          await call("product", `/v1/prices/gmg/${CASTLEVANIA}?region=us`)
        ).json<{ prices: { status: string; price: unknown }[] }>()
      ).prices[0];
    const listed = async () =>
      (
        await (
          await call("list", "/v1/prices/gmg?region=us")
        ).json<{ items: { productId: string; status: string; price: unknown }[] }>()
      ).items[0];
    expect(await product()).toMatchObject({ status: "priced", price: { finalMinor: 2249 } });
    expect(await listed()).toMatchObject({ productId: CASTLEVANIA, status: "priced" });
    await env.DB.prepare(
      "UPDATE price_current SET sale_ends_at = ?1 WHERE store = 'gmg' AND product_id = ?2",
    )
      .bind(now - 1000, CASTLEVANIA)
      .run();
    expect(await product()).toMatchObject({ status: "stale", price: null });
    expect(await listed()).toMatchObject({ productId: CASTLEVANIA, status: "stale", price: null });
  });

  it("backs the store off on a block page", async () => {
    await refreshListingEntry(env, gmgAdapter, listing(t0), serve(sliceBody), () => t0);
    const challenge = await refreshListingEntry(
      env,
      gmgAdapter,
      detail(CASTLEVANIA, t0),
      serve("<html><title>Just a moment...</title></html>"),
      () => t0 + 1000,
    );
    expect(challenge.result).toBe("blocked");
    expect(isBackingOff(await getStoreHealth(env.DB, "gmg"), t0 + 2000)).toBe(true);
  });
});

const collectorKey = "test-gmg-collector-key";
const ingestEnv = {
  ...env,
  INGEST_KEY_GMG: collectorKey,
  INGEST_TICKET_SECRET: "test-ticket-secret",
};
let clock = 0;

async function ingest(body: unknown, direct: EntryFetcher, at = t0, DATA = ingestEnv.DATA) {
  const text = JSON.stringify(body);
  const signedAt = at + (clock += 1);
  const headers = {
    "X-GDA-Timestamp": String(signedAt),
    "X-GDA-Signature": await signIngest(collectorKey, signedAt, "gmg", text),
  };
  const request = new Request("https://game-data-api.test/v1/ingest/gmg", {
    method: "POST",
    headers,
    body: text,
  });
  const response = await handleIngest(request, { ...ingestEnv, DATA }, "gmg", at, direct);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

type Issued = { ticket: string; entry: { key: string; url: string }; direct?: true };

describe("gmg through the home-line collector", () => {
  const indexReads: string[] = [];
  const direct: EntryFetcher = async (entry) => {
    indexReads.push(entry.key);
    if (!gmgReadsDirectly(entry)) throw new Error(`the Worker must not read ${entry.url}`);
    return new Response(
      entry.key === sliceEntry.key ? sliceBody : JSON.stringify({ ...us, hits: [], nbHits: 0 }),
      { status: 200 },
    );
  };

  it("is not queued by the scheduler: its collector asks for the work", async () => {
    expect(await dueListingMessages(env, gmgAdapter, t0)).toEqual({ messages: [], leases: [] });
  });

  it("asks the home line for a product page after reading the index itself in the canary", async () => {
    const due = await ingest({ type: "due" }, direct);
    const ticket = (due.body.canary as { ticket: string }).ticket;
    const reply = await ingest({ type: "canary", ticket, responses: {} }, direct);
    const need = reply.body.need as { url: string; init?: unknown };
    expect(new URL(need.url).hostname).toBe("www.greenmangaming.com");
    expect(need.init).toBeUndefined();
  });

  it("hands index pages out as direct, reads them itself, and relays product pages as tickets", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('gmg', ?1, ?2, ?2, 5, 5, ?2)",
    )
      .bind(t0 - DAY_MS, t0 - 6 * HOUR_MS)
      .run();
    const due = await ingest({ type: "due" }, direct);
    const pages = due.body.pages as Issued[];
    expect(pages.length).toBe(gmgAdapter.listingPlan(region).length);
    expect(pages.every((page) => page.direct === true)).toBe(true);

    const slicePage = pages.find((page) => page.entry.key === sliceEntry.key)!;
    const relayed = await ingest(
      { type: "page", ticket: slicePage.ticket, status: 200, body: '{"hits":[]}' },
      direct,
    );
    expect(relayed.status).toBe(200);
    expect(indexReads).toContain(sliceEntry.key);
    const next = relayed.body.next as Issued[];
    expect(next).toHaveLength(GMG_DETAILS_PER_SLICE);
    expect(next.some((page) => page.direct)).toBe(false);

    const castlevania = next.find(
      (page) => page.entry.key === gmgDetailEntry(CASTLEVANIA, region).key,
    )!;
    expect((await ingest({ type: "page", ticket: castlevania.ticket }, direct)).status).toBe(400);
    const written = await ingest(
      { type: "page", ticket: castlevania.ticket, status: 200, body: castlevaniaPage },
      direct,
    );
    expect(written.body).toMatchObject({ result: "written", changes: 1 });
  });
});
