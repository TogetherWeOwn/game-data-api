import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readIgdbGame } from "../src/catalog/igdb";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { handleQueue } from "../src/queue";
import {
  refreshSubscriptions,
  scheduleSubscriptions,
  SUBSCRIPTION_REFRESH,
} from "../src/subscriptions/refresh";
import { collectMemberships } from "../src/subscriptions/sources";
import { call, createAccount, migrate } from "./helpers";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const START = Date.parse("2026-12-03T00:00:00Z");
const eaId = (id: number) => `fixture/game-${String(id).padStart(3, "0")}`;
const eaItem = (id: number) => ({ franchiseSlug: "fixture", slug: eaId(id).split("/")[1] });
const eaPath = "/v1/subscriptions/ea-play/games?region=US&platform=pc";
const eaMessage = (slot: number) =>
  ({ kind: SUBSCRIPTION_REFRESH, service: "ea-play", slot }) as const;

let key: string;
let paidKey: string;
let gameId: string;

beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "internal" })).key;
  paidKey = (await createAccount({ plan: "business" })).key;
  await importIgdbGames(env.DB, [
    {
      external_id: "1933",
      name: "Fixture IGDB Name",
      metadata: {
        first_release_date: null,
        genres: ["Fixture Genre"],
        platforms: [],
        cover_image_id: "co2fk7",
      },
      external_ids: Array.from({ length: 102 }, (_, index) => ({
        provider: "ea",
        external_id: eaId(index),
      })),
    },
  ]);
  gameId = (await resolveExternalGameId(env.DB, "igdb", 1933))!;
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM subscription_memberships"),
    env.DB.prepare("DELETE FROM subscription_refreshes"),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

async function healthAt(time: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(time);
  return (await call("/v1/health")).json();
}

function eaFeed(ids: number[], respond?: (offset: number) => Response | undefined): typeof fetch {
  return async (input) => {
    const url = new URL(String(input));
    const offset = Number(url.searchParams.get("offset"));
    expect(url.hostname).toBe("drop-api.ea.com");
    expect(url.searchParams.get("override-country-code")).toBe("US");
    const products = url.searchParams.get("subscriptionLevel") === "ea-play" ? ids : [0];
    return (
      respond?.(offset) ??
      Response.json({
        totalItems: products.length,
        items: products.slice(offset, offset + 20).map(eaItem),
      })
    );
  };
}

it("publishes a complete snapshot and projects verified membership facts through both keyed routes", async () => {
  const ids = Array.from({ length: 103 }, (_, i) => i);
  const ack = vi.fn();
  const retry = vi.fn();
  await handleQueue(
    {
      queue: "refresh",
      messages: [{ body: eaMessage(START), id: "ea", attempts: 1, ack, retry }],
    } as unknown as MessageBatch,
    env,
    {
      fetcher: vi.fn(),
      subscriptionFetch: eaFeed(ids),
      now: () => START + 10,
    },
  );
  expect(ack).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  expect((await call(eaPath)).status).toBe(401);
  expect((await call(eaPath, { key: paidKey })).status).toBe(403);
  const firstSeen = new Date(START + 10).toISOString();
  const first = await (
    await call(eaPath, { key })
  ).json<{ data: { store_id: string; plan: string }[]; next: string }>();
  expect(first.data).toHaveLength(100);
  expect(first.data[0]).toEqual({
    game_id: gameId,
    igdb_id: "1933",
    service: "ea-play",
    plan: "ea-play",
    platform: "pc",
    store: "ea",
    store_id: eaId(0),
    region: "US",
    source_url: "https://www.ea.com/ea-play/games",
    first_seen: firstSeen,
    last_verified: firstSeen,
  });
  const cursorPath = `${eaPath}&cursor=${first.next}`;
  const second = await (
    await call(cursorPath, { key })
  ).json<{ data: { store_id: string; plan: string }[]; next: null }>();
  expect(second.data.map(({ plan, store_id }) => [plan, store_id])).toEqual([
    ["ea-play", eaId(100)],
    ["ea-play", eaId(101)],
    ["ea-play-pro", eaId(0)],
  ]);
  expect(second.next).toBeNull();
  const perGame = `/v1/games/${gameId}/subscriptions?region=US`;
  expect(await (await call(perGame, { key })).json()).toEqual({
    data: [...first.data, ...second.data],
  });
  expect((await call(perGame, { key: paidKey })).status).toBe(403);
  expect(
    (await call(eaPath.replace("platform=pc", "platform=ps5") + `&cursor=${first.next}`, { key }))
      .status,
  ).toBe(400);
  expect((await call(eaPath.replace("region=US", "region=GB"), { key })).status).toBe(400);
  expect(
    await env.DB.prepare(
      "SELECT store_id FROM unmapped_subscription_memberships WHERE service = 'ea-play'",
    ).first("store_id"),
  ).toBe(eaId(102));

  await env.DB.prepare("DELETE FROM game_external_ids WHERE provider = 'ea' AND external_id = ?")
    .bind(eaId(0))
    .run();
  const corrected = await (await call(perGame, { key })).json<{ data: { store_id: string }[] }>();
  expect(corrected.data.some(({ store_id }) => store_id === eaId(0))).toBe(false);
});

it("cuts repeat EA Play writes against the full refresh with identical keyed membership and freshness", async () => {
  const ids = Array.from({ length: 100 }, (_, index) => index + 1);
  const detail = `/v1/games/${gameId}/subscriptions`;
  const iso = (time: number) => new Date(time).toISOString();
  const rawVerification = () =>
    env.DB.prepare(`
    SELECT min(last_verified) AS verified FROM subscription_memberships WHERE service = 'ea-play'
  `).first<number>("verified");
  const refresh = (day: number, inputs: number[], pilot: "on" | "off") => {
    const slot = START + day * DAY;
    return refreshSubscriptions(
      { DB: env.DB, EA_SUBSCRIPTION_WRITE_PILOT: pilot },
      eaMessage(slot),
      eaFeed(inputs),
      () => slot + 10,
    );
  };
  const read = async () => {
    const response = await (
      await call(eaPath, { key })
    ).json<{
      data: { store_id: string; first_seen: string; last_verified: string; source_url: string }[];
      next: string | null;
    }>();
    const next = response.next
      ? await (await call(`${eaPath}&cursor=${response.next}`, { key })).json<typeof response>()
      : { data: [] };
    return {
      list: [...response.data, ...next.data],
      detail: await (await call(detail, { key })).json(),
    };
  };
  const replay = async (pilot: "on" | "off") => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM subscription_memberships"),
      env.DB.prepare("DELETE FROM subscription_refreshes"),
    ]);
    await refresh(0, ids, "off");
    const repeat = await refresh(1, [...ids].reverse(), pilot);
    const rawAfterRepeat = await rawVerification();
    const unchanged = await read();
    await env.DB.prepare(`
      UPDATE subscription_memberships SET source_url = 'https://example.com/previous', store_concept_id = 'old',
        streaming_supported = 1 WHERE service = 'ea-play' AND plan = 'ea-play' AND store_id = ?
    `)
      .bind(eaId(2))
      .run();
    const mixed = await refresh(2, [...ids.slice(1), 101], pilot);
    const changed = await read();
    const rollback = await refresh(3, [...ids.slice(1), 101], "off");
    const afterRollback = await read();
    return {
      repeat,
      rawAfterRepeat,
      unchanged,
      mixed,
      changed,
      rollback,
      afterRollback,
      rawAfterRollback: await rawVerification(),
    };
  };
  const full = await replay("off");
  const pilot = await replay("on");
  expect(full.repeat).toMatchObject({
    observed: 101,
    upserted: 101,
    removed: 0,
    d1_rows_written: 102,
  });
  expect(pilot.repeat).toMatchObject({
    observed: 101,
    upserted: 0,
    removed: 0,
    d1_rows_written: 1,
  });
  expect(full.rawAfterRepeat).toBe(START + DAY + 10);
  expect(pilot.rawAfterRepeat).toBe(START + 10);
  expect(pilot.unchanged).toEqual(full.unchanged);
  expect(pilot.unchanged.list.find(({ store_id }) => store_id === eaId(1))).toMatchObject({
    first_seen: iso(START + 10),
    last_verified: iso(START + DAY + 10),
  });
  expect(pilot.mixed).toMatchObject({ observed: 101, upserted: 2, removed: 1 });
  expect(pilot.changed).toEqual(full.changed);
  expect(pilot.changed.list.some(({ store_id }) => store_id === eaId(1))).toBe(false);
  expect(pilot.changed.list.find(({ store_id }) => store_id === eaId(2))).toMatchObject({
    first_seen: iso(START + 10),
    last_verified: iso(START + 2 * DAY + 10),
    source_url: "https://www.ea.com/ea-play/games",
  });
  expect(pilot.changed.list.find(({ store_id }) => store_id === eaId(101))).toMatchObject({
    first_seen: iso(START + 2 * DAY + 10),
    last_verified: iso(START + 2 * DAY + 10),
  });
  expect(pilot.rollback).toMatchObject({ write_mode: "full", upserted: 101 });
  expect(pilot.afterRollback).toEqual(full.afterRollback);
  expect(pilot.rawAfterRollback).toBe(START + 3 * DAY + 10);
});

it("keeps a newer published slot when an older refresh finishes later", async () => {
  const pilot = { DB: env.DB, EA_SUBSCRIPTION_WRITE_PILOT: "on" } as const;
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const feed = eaFeed([0, 1]);
  const clock = () => START + DAY + 1;
  const old = refreshSubscriptions(
    pilot,
    eaMessage(START),
    async (url, init) => {
      started.resolve();
      await pending.promise;
      return feed(url, init);
    },
    clock,
  );
  await started.promise;
  try {
    expect(
      await refreshSubscriptions(pilot, eaMessage(START + DAY), eaFeed([0, 2]), clock),
    ).toMatchObject({ result: "published" });
  } finally {
    pending.resolve();
  }
  expect(await old).toMatchObject({ result: "already_current" });
  const active = await env.DB.prepare(
    "SELECT store_id FROM subscription_memberships WHERE plan = 'ea-play' ORDER BY store_id",
  ).all();
  expect(active.results).toEqual([{ store_id: eaId(0) }, { store_id: eaId(2) }]);
});

it("keeps the previous service snapshot when a later page fails or is truncated and removes rows after a complete refresh", async () => {
  const ids = Array.from({ length: 25 }, (_, i) => i);
  const slot = START + DAY;
  await refreshSubscriptions(env, eaMessage(slot), eaFeed(ids), () => slot + 10);
  const before = await (await call(eaPath, { key })).json();
  const next = slot + DAY;
  for (const failed of [
    () => new Response(null, { status: 503 }),
    () => Response.json({ totalItems: 25, items: [] }),
  ]) {
    await expect(
      refreshSubscriptions(
        env,
        eaMessage(next),
        eaFeed(ids, (offset) => (offset > 0 ? failed() : undefined)),
        () => next + 20,
      ),
    ).rejects.toThrow(/upstream_http_503|ea_subscription_page/);
    expect(await (await call(eaPath, { key })).json()).toEqual(before);
  }
  expect(
    await refreshSubscriptions(env, eaMessage(next), eaFeed([1]), () => next + 30),
  ).toMatchObject({ result: "pending_confirmation" });
  expect(await (await call(eaPath, { key })).json()).toEqual(before);
  expect(await healthAt(next + 30)).toMatchObject({
    subscriptions: {
      "ea-play": {
        status: "pending_confirmation",
        last_verified: new Date(slot + 10).toISOString(),
      },
    },
  });

  const updated = next + HOUR;
  await refreshSubscriptions(
    env,
    eaMessage(next),
    eaFeed(ids.filter((id) => id !== 5)),
    () => updated,
  );
  const after = await (
    await call(eaPath, { key })
  ).json<{ data: { store_id: string; first_seen: string; last_verified: string }[] }>();
  expect(after.data.find(({ store_id }) => store_id === eaId(5))).toBeUndefined();
  const prior = (before as typeof after).data.find(({ store_id }) => store_id === eaId(6));
  expect(after.data.find(({ store_id }) => store_id === eaId(6))).toMatchObject({
    first_seen: prior?.first_seen,
    last_verified: new Date(updated).toISOString(),
  });
  const neverFetched = vi.fn();
  expect(
    await refreshSubscriptions(env, eaMessage(slot), neverFetched, () => updated + 1),
  ).toMatchObject({ result: "already_current" });
  expect(neverFetched).not.toHaveBeenCalled();
});

it("accepts a large drop after the same complete membership set is observed on a later refresh", async () => {
  const pilot = { DB: env.DB, EA_SUBSCRIPTION_WRITE_PILOT: "on" } as const;
  await refreshSubscriptions(pilot, eaMessage(START), eaFeed([0, 1, 2, 3, 4]), () => START + 10);
  const next = START + DAY;
  const message = eaMessage(next);
  expect(await refreshSubscriptions(pilot, message, eaFeed([1]), () => next + 10)).toMatchObject({
    result: "pending_confirmation",
  });
  const skipped = vi.fn();
  expect(await refreshSubscriptions(pilot, message, skipped, () => next + 20)).toMatchObject({
    result: "pending_confirmation",
  });
  expect(skipped).not.toHaveBeenCalled();
  expect(await refreshSubscriptions(pilot, message, eaFeed([2]), () => next + HOUR)).toMatchObject({
    result: "pending_confirmation",
  });
  expect(
    await refreshSubscriptions(pilot, message, eaFeed([2]), () => next + 2 * HOUR),
  ).toMatchObject({ result: "published", removed: 4, upserted: 0 });
  expect(
    await env.DB.prepare(
      "SELECT store_id FROM subscription_memberships WHERE plan = 'ea-play'",
    ).first("store_id"),
  ).toBe(eaId(2));
});

it("queues Game Pass on a six-hour boundary and the other catalogs on a daily boundary", async () => {
  const sendBatch = vi.fn().mockResolvedValue(undefined);
  const queue = { sendBatch } as unknown as Queue;
  const now = START + 4 * DAY + 7 * 3_600_000;
  await scheduleSubscriptions({ DB: env.DB, REFRESH_QUEUE: queue }, now);
  const [{ body: xbox }, ...other] = sendBatch.mock.calls[0][0];
  expect(xbox).toEqual({
    kind: SUBSCRIPTION_REFRESH,
    service: "game-pass",
    slot: START + 4 * DAY + 6 * 3_600_000,
  });
  expect(other).toHaveLength(4);
  expect(other.every(({ body }: { body: { slot: number } }) => body.slot === START + 4 * DAY)).toBe(
    true,
  );
});

it("recovers real Xbox games skipped by continuation tokens and retains the snapshot if coverage is incomplete", async () => {
  const ids = Array.from({ length: 27 }, (_, i) => String(i).padStart(12, "0"));
  const feed =
    (recover: boolean, catalog = ids): typeof fetch =>
    async (_url, init) => {
      const total = catalog.length;
      const request = JSON.parse(String(init?.body));
      const { PlayWith, IncludedInSubscription, orderby } = JSON.parse(atob(request.Filters));
      const reversed = recover && orderby.choices[0].id === "MostPopular desc";
      const ordered = reversed ? catalog.toReversed() : catalog;
      const skip = reversed ? 25 : Math.min(26, total - 1);
      const next = btoa(JSON.stringify({ HasMore: true, SkipCount: skip, TotalCount: total }));
      const filter = PlayWith.choices[0].id;
      const platform = filter === "XboxSeriesX|S" ? "XboxSeriesX" : filter;
      expect(IncludedInSubscription.choices[0].id).toBe(
        platform === "PC" ? "CFQ7TTC0KGQ8" : "CFQ7TTC0KHS0",
      );
      if (request.EncodedCT) expect(request.EncodedCT).toBe(next);
      const products = (request.EncodedCT ? ordered.slice(skip) : ordered.slice(0, 25)).map(
        (productId) => ({ productId }),
      );
      return Response.json({
        channels: {
          BROWSE: { products, totalItems: total, encodedCT: request.EncodedCT ? undefined : next },
        },
        productSummaries: products.map((product) => ({
          ...product,
          productKind: "Game",
          availableOn: [platform, "XCloud"],
          includedWithPassesProductIds: platform === "PC" ? ["CFQ7TTC0KGQ8"] : ["CFQ7TTC0P85B"],
          passMetadataByPassProductId: { CFQ7TTC0KHS0: {} },
        })),
      });
    };
  const pages = vi.fn(feed(true));
  const { rows, complete } = await collectMemberships("game-pass", pages);
  expect(complete).toBe(true);
  expect(pages).toHaveBeenCalledTimes(12);
  expect(rows).toHaveLength(81);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ storeId: ids[25], plan: "pc", platform: "pc" }),
      expect.objectContaining({
        storeId: ids[25],
        plan: "ultimate",
        platform: "xbox-one",
        streamingSupported: true,
      }),
      expect.objectContaining({
        storeId: ids[25],
        plan: "ultimate",
        platform: "xbox-series",
        streamingSupported: true,
      }),
    ]),
  );
  const message = { kind: SUBSCRIPTION_REFRESH, service: "game-pass", slot: START } as const;
  await refreshSubscriptions(env, message, feed(true), () => START + 10);
  const streaming = await env.DB.prepare(
    "SELECT DISTINCT platform, streaming_supported FROM subscription_memberships ORDER BY platform",
  ).all();
  expect(streaming.results).toEqual([
    { platform: "pc", streaming_supported: null },
    { platform: "xbox-one", streaming_supported: 1 },
    { platform: "xbox-series", streaming_supported: 1 },
  ]);
  const next = START + 6 * HOUR;
  expect(
    await refreshSubscriptions(env, { ...message, slot: next }, feed(false), () => next + 20),
  ).toMatchObject({ result: "published_partial", observed: 78 });
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM subscription_memberships WHERE last_verified = ?",
    )
      .bind(START + 10)
      .first("n"),
  ).toBe(3);
  const counts = await env.DB.prepare(
    "SELECT counts FROM subscription_refreshes WHERE service = 'game-pass'",
  ).first<string>("counts");
  expect(JSON.parse(counts!)).toEqual({
    "pc/pc": 27,
    "ultimate/xbox-one": 27,
    "ultimate/xbox-series": 27,
  });
  expect(await healthAt(next + 20)).toMatchObject({
    subscriptions: { "game-pass": { status: "incomplete" } },
  });
  const finalSlot = next + 6 * HOUR;
  const remaining = ids.filter((id) => id !== ids[25]);
  expect(
    await refreshSubscriptions(
      env,
      { ...message, slot: finalSlot },
      feed(true, remaining),
      () => finalSlot + 30,
    ),
  ).toMatchObject({ result: "published_partial", observed: 78 });
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM subscription_memberships WHERE store_id = ? AND last_verified = ?",
    )
      .bind(ids[25], START + 10)
      .first("n"),
  ).toBe(3);
});

it("keeps every unconfirmed Game Pass row when Xbox counts a product it never returns", async () => {
  const returned = Array.from({ length: 25 }, (_, i) => String(i).padStart(12, "0"));
  const hidden = "9NK9K07FDPJV";
  type Listing = { ids: string[]; total: number; failed?: boolean };
  const feed =
    (listing: Listing, others: Record<string, Listing> = {}): typeof fetch =>
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "catalog.gamepass.com") {
        const list = [returned[0], "BZKZFMQG2K2K", "9N77PDNB7CWZ"].map((id) => ({ id }));
        return Response.json([{ siglId: url.searchParams.get("id") }, ...list]);
      }
      if (url.pathname.startsWith("/xboxcomfd/products/")) {
        const productId = url.pathname.split("/").at(-1)!;
        return Response.json({ productSummaries: [summary(productId)] });
      }
      const { Filters, EncodedCT } = JSON.parse(String(init?.body));
      const order = JSON.parse(atob(Filters)).orderby.choices[0].id;
      const { ids, total, failed } = others[order] ?? listing;
      if (failed && EncodedCT) return new Response(null, { status: 503 });
      const products = EncodedCT ? ids.slice(25) : ids.slice(0, 25);
      return Response.json({
        channels: {
          BROWSE: {
            totalItems: total,
            products: products.map((productId) => ({ productId })),
            encodedCT: EncodedCT
              ? undefined
              : btoa(JSON.stringify({ HasMore: true, SkipCount: 25, TotalCount: total })),
          },
        },
        productSummaries: products.map(summary),
      });
    };
  const summary = (productId: string) => ({
    productId,
    productKind: productId === "9N77PDNB7CWZ" ? "Durable" : "Game",
    availableOn: ["PC", "XboxOne", "XboxSeriesX"],
    includedWithPassesProductIds: ["CFQ7TTC0KGQ8", "CFQ7TTC0KHS0"],
  });
  const games = await Promise.all(
    [hidden, returned[0]].map(async (external_id, index) => {
      const id = 406 + index;
      await importIgdbGames(env.DB, [
        {
          ...readIgdbGame({ id, name: `Game Pass fixture ${id}` }),
          external_ids: [{ provider: "xbox", external_id }],
        },
      ]);
      return resolveExternalGameId(env.DB, "igdb", id);
    }),
  );
  const times = async () => {
    type Page = { data: { store_id: string; last_verified: string }[] };
    const read = async (path: string) =>
      (await (await call(path, { key })).json<Page>()).data.map(
        ({ store_id, last_verified }) => `${store_id} ${last_verified}`,
      );
    const list = await read("/v1/subscriptions/game-pass/games");
    const detail = (
      await Promise.all(games.map((id) => read(`/v1/games/${id}/subscriptions`)))
    ).flat();
    expect(detail.toSorted()).toEqual(list.toSorted());
    return [...new Set(list)].toSorted();
  };
  const refresh = (slot: number, source: typeof fetch) =>
    refreshSubscriptions(
      env,
      { kind: SUBSCRIPTION_REFRESH, service: "game-pass", slot },
      source,
      () => slot + 10,
    );
  const verified = (seen: number, retained: number) => [
    `${returned[0]} ${new Date(seen + 10).toISOString()}`,
    `${hidden} ${new Date(retained + 10).toISOString()}`,
  ];

  await refresh(START, feed({ ids: [...returned, hidden], total: 26 }));
  expect(await times()).toEqual(verified(START, START));

  const next = START + 6 * HOUR;
  const gap = vi.fn(feed({ ids: returned, total: 26 }));
  expect(await refresh(next, gap)).toMatchObject({ result: "published_partial", observed: 75 });
  expect(gap).toHaveBeenCalledTimes(12);
  expect(await times()).toEqual(verified(next, START));
  expect(await healthAt(next + 10)).toMatchObject({
    subscriptions: {
      "game-pass": { status: "incomplete", last_verified: new Date(next + 10).toISOString() },
    },
  });

  const later = next + 6 * HOUR;
  for (const [source, code] of [
    [feed({ ids: returned, total: 27 }), "xbox_subscription_incomplete"],
    [feed({ ids: returned, total: 30 }), "xbox_subscription_truncated"],
    [feed({ ids: returned, total: 26, failed: true }), "upstream_http_503"],
    [
      feed({ ids: returned, total: 26 }, { "MostPopular desc": { ids: returned, total: 27 } }),
      "xbox_subscription_page",
    ],
  ] as const) {
    await expect(refresh(later, source)).rejects.toMatchObject({ code });
    expect(await times()).toEqual(verified(next, START));
  }

  const swapped = [...returned.slice(0, -1), hidden];
  const churn = vi.fn(
    feed({ ids: returned, total: 26 }, { "MostPopular desc": { ids: swapped, total: 26 } }),
  );
  expect(await refresh(later, churn)).toMatchObject({ result: "published_partial", observed: 78 });
  expect(churn).toHaveBeenCalledTimes(18);

  const full = { ids: [...returned, "000000000025", "000000000026"], total: 27 };
  const skippedTwice = { ids: returned, total: 27 };
  const skippedOnce = { ids: full.ids.slice(0, -1), total: 27 };
  for (const [index, [first, second]] of [
    [skippedTwice, skippedTwice],
    [skippedOnce, skippedTwice],
  ].entries()) {
    const slot = later + (index + 1) * 6 * HOUR;
    const source = feed(first, { "MostPopular desc": second, "Title Asc": full });
    expect(await refresh(slot, source)).toMatchObject({
      result: "published_partial",
      observed: 81,
    });
    expect(await times()).toEqual(verified(slot, later));
    expect(await healthAt(slot + 10)).toMatchObject({
      subscriptions: { "game-pass": { status: "incomplete" } },
    });
  }
});

type XboxPages = { pages: string[][]; total: number };

async function seedGamePass(ids: string[]) {
  const stable = { pages: [ids], total: ids.length };
  expect(await refreshGamePass(START, stable)).toMatchObject({ result: "published" });
}

async function refreshGamePass(slot: number, { pages, total }: XboxPages, now = slot + 10) {
  const facts = { productKind: "Game", availableOn: ["PC", "XboxOne", "XboxSeriesX"] };
  const fetcher: typeof fetch = async (input, init) => {
    expect(new URL(String(input)).pathname).toBe("/xboxcomfd/browse");
    const { EncodedCT } = JSON.parse(String(init?.body));
    const skip = EncodedCT ? JSON.parse(atob(EncodedCT)).SkipCount : 0;
    const starts = pages.map((_, index) => pages.slice(0, index).flat().length);
    const page = pages[starts.indexOf(skip)];
    const next = skip + page.length;
    const more = pages.flat().length > next;
    return Response.json({
      channels: {
        BROWSE: {
          totalItems: total,
          products: page.map((id) => ({ productId: id })),
          encodedCT: more
            ? btoa(JSON.stringify({ HasMore: true, SkipCount: next, TotalCount: total }))
            : undefined,
        },
      },
      productSummaries: page.map((id) => ({
        ...facts,
        productId: id,
        includedWithPassesProductIds: ["CFQ7TTC0KGQ8", "CFQ7TTC0KHS0"],
      })),
    });
  };
  const source = vi.fn(fetcher);
  const message = { kind: SUBSCRIPTION_REFRESH, service: "game-pass", slot } as const;
  const outcome = await refreshSubscriptions(env, message, source, () => now);
  return { ...outcome, requests: source.mock.calls.length };
}

async function gamePassRows() {
  const { results } = await env.DB.prepare(
    `SELECT store_id, platform, first_seen, last_verified FROM subscription_memberships
     ORDER BY store_id, platform`,
  ).all();
  return results;
}

const gamePassRow = (storeId: string, firstSeen: number, verified: number) =>
  ["pc", "xbox-one", "xbox-series"].map((platform) => ({
    store_id: storeId,
    platform,
    first_seen: firstSeen,
    last_verified: verified,
  }));

const [A, B, D, H, X] = [..."ABDHX"].map((letter) => letter.padStart(12, "0"));

it.each([
  ["matches", 4, 6],
  ["counts one more product", 5, 12],
])(
  "keeps a hidden Game Pass game when the listing changes between pages and the total %s",
  async (_name, total, requests) => {
    await seedGamePass([A, B, D, H]);
    const next = START + 6 * HOUR;
    const drifted = {
      pages: [
        [A, D],
        [B, X],
      ],
      total,
    };
    const outcome = await refreshGamePass(next, drifted);
    expect(await gamePassRows()).toEqual([
      ...[A, B, D].flatMap((id) => gamePassRow(id, START + 10, next + 10)),
      ...gamePassRow(H, START + 10, START + 10),
      ...gamePassRow(X, next + 10, next + 10),
    ]);
    expect(outcome).toMatchObject({ result: "published_partial", observed: 12, requests });
    const last_verified = new Date(next + 10).toISOString();
    expect(await healthAt(next + 10)).toMatchObject({
      subscriptions: { "game-pass": { status: "incomplete", last_verified } },
    });

    const later = next + 6 * HOUR;
    const everything = {
      pages: [
        [A, B, D],
        [H, X],
      ],
      total: 5,
    };
    expect(await refreshGamePass(later, everything)).toMatchObject({ result: "published" });
    expect(await gamePassRows()).toEqual([
      ...[A, B, D, H].flatMap((id) => gamePassRow(id, START + 10, later + 10)),
      ...gamePassRow(X, next + 10, later + 10),
    ]);
    expect(await healthAt(later + 10)).toMatchObject({
      subscriptions: { "game-pass": { status: "ready" } },
    });
  },
);

it("confirms a large Game Pass drop before it advances any game, and still removes nothing", async () => {
  await seedGamePass([A, B, D, H, X]);
  const next = START + 6 * HOUR;
  const dropped = { pages: [[A, B]], total: 2 };
  const before = await gamePassRows();
  expect(await refreshGamePass(next, dropped)).toMatchObject({ result: "pending_confirmation" });
  expect(await gamePassRows()).toEqual(before);
  expect(await healthAt(next + 10)).toMatchObject({
    subscriptions: { "game-pass": { status: "pending_confirmation" } },
  });

  const confirmed = next + HOUR;
  expect(await refreshGamePass(next, dropped, confirmed)).toMatchObject({
    result: "published_partial",
  });
  const later = next + 6 * HOUR;
  expect(await refreshGamePass(later, dropped)).toMatchObject({ result: "published_partial" });
  expect(await gamePassRows()).toEqual([
    ...[A, B].flatMap((id) => gamePassRow(id, START + 10, later + 10)),
    ...[D, H, X].flatMap((id) => gamePassRow(id, START + 10, START + 10)),
  ]);
  expect(await healthAt(later + 10)).toMatchObject({
    subscriptions: { "game-pass": { status: "incomplete" } },
  });
});

const gamePassBaseline = async () => {
  const state = await env.DB.prepare(
    "SELECT slot, last_verified, counts FROM subscription_refreshes WHERE service = 'game-pass'",
  ).first<{ slot: number; last_verified: number; counts: string }>();
  const { "pc/pc": pc, ...consoles } = JSON.parse(state!.counts);
  expect(consoles).toEqual({ "ultimate/xbox-one": pc, "ultimate/xbox-series": pc });
  return { slot: state!.slot, verified: state!.last_verified, games: pc };
};

async function queuedGamePassSlot(now: number) {
  const sendBatch = vi.fn().mockResolvedValue(undefined);
  const queue = { sendBatch } as unknown as Queue;
  await scheduleSubscriptions({ DB: env.DB, REFRESH_QUEUE: queue }, now);
  const messages: { body: { service: string; slot: number } }[] = sendBatch.mock.calls[0][0];
  return messages.find(({ body }) => body.service === "game-pass")?.body.slot;
}

const allGames = { pages: [[A, B, D, H, X]], total: 5 };
const partial = (...ids: string[]) => ({ pages: [ids], total: ids.length + 1 });
const full = (...ids: string[]) => ({ pages: [ids], total: ids.length });

it("holds a large partial Game Pass drop until a full refresh returns the same games", async () => {
  await seedGamePass([A, B, D, H, X]);
  const rows = await gamePassRows();
  const next = START + 6 * HOUR;
  for (const at of [next + 10, next + HOUR, next + 2 * HOUR]) {
    expect(await refreshGamePass(next, partial(A, B), at)).toMatchObject({
      result: "pending_confirmation",
      requests: 6,
    });
    expect(await gamePassRows()).toEqual(rows);
    expect(await gamePassBaseline()).toEqual({ slot: START, verified: START + 10, games: 5 });
  }
  const confirmed = next + 3 * HOUR;
  expect(await refreshGamePass(next, full(A, B), confirmed)).toMatchObject({
    result: "published_partial",
    requests: 3,
  });
  expect(await gamePassRows()).toEqual([
    ...[A, B].flatMap((id) => gamePassRow(id, START + 10, confirmed)),
    ...[D, H, X].flatMap((id) => gamePassRow(id, START + 10, START + 10)),
  ]);

  for (const slot of [next + 6 * HOUR, next + 12 * HOUR]) {
    expect(await refreshGamePass(slot, partial(A, B))).toMatchObject({
      result: "published_partial",
    });
    expect(await gamePassBaseline()).toEqual({ slot, verified: slot + 10, games: 2 });
  }
});

it("keeps first_seen on both keyed routes when a Game Pass game returns after eight full reads", async () => {
  await importIgdbGames(env.DB, [
    {
      ...readIgdbGame({ id: 409, name: "Returning Game Pass fixture" }),
      external_ids: [{ provider: "xbox", external_id: H }],
    },
  ]);
  const id = await resolveExternalGameId(env.DB, "igdb", 409);
  const read = async (path: string) => {
    type Page = { data: { platform: string; first_seen: string; last_verified: string }[] };
    const { data } = await (await call(path, { key })).json<Page>();
    return data.map(({ platform, first_seen, last_verified }) => ({
      platform,
      first_seen,
      last_verified,
    }));
  };
  const expectTimes = async (verified: number) => {
    const times = ["pc", "xbox-one", "xbox-series"].map((platform) => ({
      platform,
      first_seen: new Date(START + 10).toISOString(),
      last_verified: new Date(verified).toISOString(),
    }));
    expect(await read("/v1/subscriptions/game-pass/games")).toEqual(times);
    expect(await read(`/v1/games/${id}/subscriptions`)).toEqual(times);
  };
  const others = [A, B, D, X, "00000000000Z"];
  await seedGamePass([...others, H]);
  let slot = START;
  for (let reads = 0; reads < 8; reads++) {
    slot += 6 * HOUR;
    expect(await refreshGamePass(slot, full(...others))).toMatchObject({
      result: "published_partial",
    });
    expect(await gamePassBaseline()).toEqual({ slot, verified: slot + 10, games: 5 });
  }
  await expectTimes(START + 10);
  slot += 6 * HOUR;
  expect(await refreshGamePass(slot, full(...others, H))).toMatchObject({ result: "published" });
  await expectTimes(slot + 10);
});

it("restarts a Game Pass drop confirmation whenever the games change", async () => {
  await seedGamePass([A, B, D, H, X]);
  const rows = await gamePassRows();
  const next = START + 6 * HOUR;
  const sets = [partial(A, B), partial(A, D), full(A, B), full(A, D)];
  for (const [hour, set] of sets.entries()) {
    const at = next + hour * HOUR + 10;
    expect(await refreshGamePass(next, set, at)).toMatchObject({ result: "pending_confirmation" });
    expect(await refreshGamePass(next, set, at + HOUR / 2 - 1)).toMatchObject({
      result: "pending_confirmation",
      requests: 0,
    });
    expect(await gamePassRows()).toEqual(rows);
  }
  const at = next + 3 * HOUR + 10 + HOUR / 2;
  expect(await refreshGamePass(next, full(A, D), at)).toMatchObject({
    result: "published_partial",
  });
  expect(await gamePassBaseline()).toEqual({ slot: next, verified: at, games: 2 });
});

it("does not let two overlapping full reads confirm a Game Pass drop", async () => {
  await seedGamePass([A, B, D, H, X]);
  const rows = await gamePassRows();
  const next = START + 6 * HOUR;
  const reads = [refreshGamePass(next, full(A, B)), refreshGamePass(next, full(A, B))];
  for (const outcome of await Promise.all(reads)) {
    expect(outcome).toMatchObject({ result: "pending_confirmation", requests: 3 });
  }
  expect(await gamePassRows()).toEqual(rows);
});

it("publishes small partial Game Pass drops without lowering the large drop baseline", async () => {
  await seedGamePass([A, B, D, H, X]);
  const next = START + 6 * HOUR;
  expect(await refreshGamePass(next, partial(A, B, D))).toMatchObject({
    result: "published_partial",
  });
  const rows = [
    ...[A, B, D].flatMap((id) => gamePassRow(id, START + 10, next + 10)),
    ...[H, X].flatMap((id) => gamePassRow(id, START + 10, START + 10)),
  ];
  expect(await gamePassRows()).toEqual(rows);
  expect(await gamePassBaseline()).toEqual({ slot: next, verified: next + 10, games: 5 });
  expect(await refreshGamePass(next + 6 * HOUR, partial(A, B))).toMatchObject({
    result: "pending_confirmation",
  });
  expect(await gamePassRows()).toEqual(rows);
});

it("retries a held partial Game Pass drop each hour and publishes when normal coverage resumes", async () => {
  await seedGamePass([A, B, D, H, X]);
  const next = START + 6 * HOUR;
  await refreshGamePass(next, partial(A, B));
  expect(await queuedGamePassSlot(next + 20 * 60_000)).toBeUndefined();
  expect(await queuedGamePassSlot(next + HOUR)).toBe(next);
  await refreshGamePass(next, partial(A, B), next + HOUR);
  const later = next + 6 * HOUR;
  expect(await queuedGamePassSlot(later)).toBe(later);
  await refreshGamePass(later, partial(A, B));
  const resumed = later + HOUR;
  expect(await queuedGamePassSlot(resumed)).toBe(later);
  expect(await refreshGamePass(later, allGames, resumed)).toMatchObject({ result: "published" });
  expect(await gamePassBaseline()).toEqual({ slot: later, verified: resumed, games: 5 });
  expect(await healthAt(resumed)).toMatchObject({
    subscriptions: { "game-pass": { status: "ready" } },
  });
  expect(await queuedGamePassSlot(resumed + HOUR)).toBeUndefined();
  expect(await queuedGamePassSlot(later + 6 * HOUR)).toBe(later + 6 * HOUR);
});

it("reports a snapshot as stale once it is two refresh intervals old and keeps its verification time", async () => {
  const at = START + 10;
  await env.DB.batch(
    (
      [
        ["game-pass", 1, null],
        ["ps-plus", 0, null],
        ["ea-play", 1, null],
        ["ubisoft-plus", 1, at],
      ] as const
    ).map(([service, complete, pendingAt]) =>
      env.DB.prepare(`
        INSERT INTO subscription_refreshes (service, region, slot, run_token, counts, last_verified, complete, pending_at)
        VALUES (?, 'US', ?, 'fixture', '{}', ?, ?, ?)
      `).bind(service, START, at, complete, pendingAt),
    ),
  );
  const last_verified = new Date(at).toISOString();
  const statuses = async (time: number, expected: string[]) => {
    const [xbox, psn, ea, ubisoft] = expected.map((status) => ({ status, last_verified }));
    expect(await healthAt(time)).toMatchObject({
      subscriptions: {
        "game-pass": xbox,
        "ps-plus": psn,
        "ea-play": ea,
        "ubisoft-plus": ubisoft,
        "apple-arcade": { status: "pending", last_verified: null },
      },
    });
  };
  await statuses(at + 12 * HOUR, ["ready", "incomplete", "ready", "pending_confirmation"]);
  await statuses(at + 12 * HOUR + 1, ["stale", "incomplete", "ready", "pending_confirmation"]);
  await statuses(at + 2 * DAY + 1, ["stale", "stale", "stale", "stale"]);
});

it("keeps explicit Ultimate and bundled EA Play entitlements and rejects an unfiltered Xbox catalog", async () => {
  const feed =
    (unverified: number, totalItems = unverified + 1): typeof fetch =>
    async (_url, init) => {
      const { Filters } = JSON.parse(String(init?.body));
      const { PlayWith } = JSON.parse(atob(Filters));
      const device = PlayWith.choices[0].id.replace("|S", "");
      const products = Array.from({ length: unverified + 1 }, (_, index) => ({
        productId: String(index).padStart(12, "0"),
      }));
      return Response.json({
        channels: { BROWSE: { products, totalItems } },
        productSummaries: products.map((product, index) => ({
          ...product,
          productKind: "Game",
          availableOn: [device],
          includedWithPassesProductIds: index === 0 ? ["CFQ7TTC0K5DH"] : [],
        })),
      });
    };
  expect((await collectMemberships("game-pass", feed(1))).rows).toHaveLength(3);
  await expect(collectMemberships("game-pass", feed(3))).rejects.toMatchObject({
    code: "xbox_subscription_membership_mismatch",
  });
  await expect(collectMemberships("game-pass", feed(1, 1001))).rejects.toMatchObject({
    code: "xbox_subscription_page",
  });
});

it("accepts exact App Store links and tracks unmatched Arcade editions without title matching", async () => {
  const app = readIgdbGame({
    id: 67210,
    name: "Arcade fixture+",
    websites: [
      { url: "https://apps.apple.com/us/app/arcade-fixture/id90001" },
      { url: "https://example.com/us/app/arcade-fixture/id90003" },
    ],
  });
  expect(app.external_ids).toEqual([]);
  expect(app.app_store_ids).toEqual(["90001"]);
  await importIgdbGames(env.DB, [app]);
  const slot = START + 7 * DAY;
  const feed =
    (count: number): typeof fetch =>
    async (input) => {
      const platform = new URL(String(input)).searchParams.get("platform");
      const family = platform === "appletv" ? "tvos" : platform;
      return Response.json({
        results: {
          contents: Array.from({ length: count }, (_, index) => ({
            id: String(90001 + index),
            type: "apps",
            attributes: { supportsArcade: true, deviceFamilies: [family], name: "Arcade fixture+" },
          })),
        },
      });
    };
  await expect(collectMemberships("apple-arcade", feed(1000))).rejects.toMatchObject({
    code: "apple_subscription_page",
  });
  await refreshSubscriptions(
    env,
    { kind: SUBSCRIPTION_REFRESH, service: "apple-arcade", slot },
    feed(50),
    () => slot + 1,
  );
  const list = "/v1/subscriptions/apple-arcade/games?platform=mac";
  const response = await (await call(list, { key })).json();
  expect(response).toMatchObject({
    data: [{ store: "appstore", store_id: "90001", igdb_id: "67210", platform: "mac" }],
    next: null,
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM unmapped_subscription_memberships WHERE service = 'apple-arcade'",
    ).first("n"),
  ).toBe(196);
  expect((await call("/v1/games/external/appstore/90001", { key: paidKey })).status).toBe(400);
  const id = await resolveExternalGameId(env.DB, "igdb", 67210);
  const detail = `/v1/games/${id}/subscriptions`;
  expect(await (await call(detail, { key })).json()).toMatchObject({
    data: Array(4).fill({ store_id: "90001" }),
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM game_external_ids WHERE provider = 'appstore'",
    ).first("n"),
  ).toBe(0);
  const game = await call(`/v1/games/${id}`, { key: paidKey });
  expect(game.status).toBe(200);
  expect((await game.json<{ data: { external_ids: object } }>()).data.external_ids).toEqual({});

  const duplicate = { ...app, external_id: "67211" };
  await importIgdbGames(env.DB, [duplicate]);
  expect(await (await call(list, { key })).json()).toEqual({ data: [], next: null });
  expect(await (await call(detail, { key })).json()).toEqual({ data: [] });
  await importIgdbGames(env.DB, [{ ...duplicate, app_store_ids: [] }]);
  await importIgdbGames(env.DB, [{ ...app, app_store_ids: [] }], {}, { metadataOnly: true });
  expect(await (await call(list, { key })).json()).toEqual(response);
});

it("uses Ubisoft's exhaustive US PC index to distinguish Premium and Classics", async () => {
  const premium = "678a6d7b5d3e5372206a0640";
  const classics = "695cd59129730d39d87baf09";
  const catalog = [
    { id: premium, Platform: "PC (Digital)", partofSubscriptionOffer: ["Ubisoft+ Premium"] },
    { id: classics, Platform: "PC (Digital)", partofSubscriptionOffer: ["Ubisoft+ Classics"] },
  ];
  const fetcher =
    (nbPages: number, hits = catalog): typeof fetch =>
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "store.ubisoft.com") {
        return new Response(
          JSON.stringify({ ALGOLIA_APP_ID: "XELY3U4LOD", ALGOLIA_API_KEY: "a".repeat(32) }),
        );
      }
      expect(url.pathname).toContain("production__us_ubisoft");
      expect(new Headers(init?.headers).get("X-Algolia-API-Key")).toBe("a".repeat(32));
      return Response.json({ hits, nbHits: hits.length, nbPages, exhaustiveNbHits: true });
    };
  expect((await collectMemberships("ubisoft-plus", fetcher(1))).rows).toEqual([
    expect.objectContaining({ plan: "premium", platform: "pc", storeId: premium }),
    expect.objectContaining({ plan: "classics", platform: "pc", storeId: classics }),
  ]);
  await expect(collectMemberships("ubisoft-plus", fetcher(2))).rejects.toThrow(
    "ubisoft_subscription_page",
  );
  await expect(
    collectMemberships(
      "ubisoft-plus",
      fetcher(1, [{ ...catalog[0], Platform: "Xbox" }, catalog[1]]),
    ),
  ).rejects.toThrow("ubisoft_subscription_product");
});

it("builds PS Plus tiers from all three validated lists and rejects missing groups and conflicting concepts", async () => {
  const groupKeys = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "0-9"];
  const ids = [
    "UP0001-PPSA04716_00-ANNO1800PS000000",
    "UP0001-CUSA00339_00-CHILDOFLIGHT0001",
    "UP4133-PPSA04452_00-SPACEMARINESII00",
  ];
  const catalogs = ["plus-games-list", "ubisoft-classics-list", "plus-classics-list"];
  const feed =
    (variant?: "missing" | "short" | "conflict"): typeof fetch =>
    async (input) => {
      const url = new URL(String(input));
      const i = catalogs.indexOf(url.searchParams.get("categoryList") ?? "");
      expect(url.searchParams.get("locale")).toBe("en-us");
      expect(i).toBeGreaterThanOrEqual(0);
      const games = [
        {
          productId: ids[variant === "conflict" ? 0 : i],
          conceptId: i + 1,
          device: ["PS5"],
          streamingSupported: i !== 0,
        },
      ];
      const groups = groupKeys.map((catalogKey, group) => ({
        catalogKey,
        count: group === 0 ? (variant === "short" && i === 1 ? 2 : 1) : 0,
        games: group === 0 ? games : [],
      }));
      return Response.json(variant === "missing" && i === 2 ? groups.slice(0, -1) : groups);
    };
  const { rows: memberships } = await collectMemberships("ps-plus", feed());
  expect(
    memberships.map(({ plan, storeId, conceptId, streamingSupported }) => [
      plan,
      storeId,
      conceptId,
      streamingSupported,
    ]),
  ).toEqual([
    ["extra", ids[0], "1", false],
    ["premium", ids[0], "1", false],
    ["extra", ids[1], "2", true],
    ["premium", ids[1], "2", true],
    ["premium", ids[2], "3", true],
  ]);
  await expect(collectMemberships("ps-plus", feed("missing"))).rejects.toThrow(
    "psn_subscription_groups",
  );
  await expect(collectMemberships("ps-plus", feed("short"))).rejects.toThrow(
    "psn_subscription_group",
  );
  await expect(
    refreshSubscriptions(
      env,
      { kind: SUBSCRIPTION_REFRESH, service: "ps-plus", slot: START },
      feed("conflict"),
      () => START + 10,
    ),
  ).rejects.toThrow("subscription_conflicting_concept");
});

interface PsnProduct {
  productId: string;
  conceptId: number;
  name?: string;
  device: string[];
}
const psnSku = (title: string, edition = 0) =>
  `UP0001-${title}_00-FIXTURE${String(edition).padStart(9, "0")}`;
const psnGame = (external_id: string, name: string, ...ids: string[]) => ({
  external_id,
  name,
  metadata: { first_release_date: null, genres: [], platforms: [] },
  external_ids: ids.map((id) => ({ provider: "psn" as const, external_id: id })),
});

function refreshPsPlus(games: PsnProduct[], classics: PsnProduct[] = games, slot = START) {
  return refreshSubscriptions(
    env,
    { kind: SUBSCRIPTION_REFRESH, service: "ps-plus", slot },
    async (input) => {
      const list = new URL(String(input)).searchParams.get("categoryList");
      const rows = list === "plus-classics-list" ? classics : games;
      return Response.json(
        [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "0-9"].map((catalogKey, group) => ({
          catalogKey,
          count: group === 0 ? rows.length : 0,
          games: group === 0 ? rows.map((row) => ({ ...row, streamingSupported: true })) : [],
        })),
      );
    },
    () => slot + 10,
  );
}

interface PsnRow {
  store_id: string;
  igdb_id: string;
  plan: string;
  platform: string;
}

async function psPlusPages(platform: string) {
  const rows: PsnRow[] = [];
  const pages: number[] = [];
  let cursor = "";
  do {
    const response = await call(
      `/v1/subscriptions/ps-plus/games?platform=${platform}${cursor && `&cursor=${cursor}`}`,
      { key },
    );
    const page = await response.json<{ data: PsnRow[]; next: string | null }>();
    rows.push(...page.data);
    pages.push(page.data.length);
    cursor = page.next ?? "";
  } while (cursor);
  return { rows, pages };
}

async function psPlusOf(igdbId: string) {
  const id = await resolveExternalGameId(env.DB, "igdb", igdbId);
  const response = await call(`/v1/games/${id}/subscriptions`, { key });
  return (await response.json<{ data: PsnRow[] }>()).data;
}

it("pages PS Plus SKUs by concept and follows catalog merges on both keyed routes", async () => {
  await importIgdbGames(env.DB, [
    psnGame("76001", "Paging Fixture", "8800001"),
    psnGame("76002", "Paging Fixture Two"),
  ]);
  // An unrelated store may use a concept's number as its own product ID.
  await env.DB.prepare(`INSERT INTO subscription_memberships (service, region, platform, plan, provider,
    store_id, source_url, store_concept_id, title_key, first_seen, last_verified, slot)
    VALUES ('game-pass', 'US', 'pc', 'pc', 'xbox', '8800001', 'https://example.com', '8800001', 'pagingfixture', 1, 1, 1)`).run();
  const products = Array.from({ length: 101 }, (_, n) => ({
    productId: psnSku("PPSA00001", n),
    conceptId: 8800001,
    name: "Paging Fixture",
    device: ["PS5"],
  }));
  await refreshPsPlus(products);

  const { rows, pages } = await psPlusPages("ps5");
  expect(pages).toEqual([100, 100, 2]);
  expect(rows.map(({ plan, store_id, igdb_id }) => [plan, store_id, igdb_id])).toEqual(
    ["extra", "premium"].flatMap((plan) =>
      products.map(({ productId }) => [plan, productId, "76001"]),
    ),
  );
  expect(await psPlusOf("76001")).toEqual(rows);
  expect(await (await call("/v1/subscriptions/game-pass/games", { key })).json()).toEqual({
    data: [],
    next: null,
  });

  // The title is compared with the game that the merge leads to.
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE games SET merged_into = (SELECT game_id FROM game_external_ids WHERE provider = 'igdb' AND external_id = '76002') WHERE display_name = 'Paging Fixture'",
    ),
  ]);
  expect(await psPlusOf("76001")).toEqual([]);
  await env.DB.prepare(
    "UPDATE games SET display_name = 'Paging Fixture', search_name = 'paging fixture' WHERE display_name = 'Paging Fixture Two'",
  ).run();
  const merged = await psPlusOf("76001");
  expect(merged).toHaveLength(202);
  expect(merged.every(({ igdb_id }) => igdb_id === "76002")).toBe(true);
});

it("maps a PS Plus SKU only to the edition that its title or its own link proves", async () => {
  await importIgdbGames(env.DB, [
    psnGame("76101", "Orbit Strange: Ultimate Edition", "8800101"),
    psnGame("76102", "Spider Fixture Remastered", "8800102"),
    psnGame("76103", "Zone Fixture: First Chapter", "8800103"),
    psnGame("76104", "Zone Fixture: Legends Trilogy", "8800104"),
    psnGame("76105", "Split Fixture", "8800105"),
    psnGame("76106", "Rally Fixture: The Official Game", "8800106"),
    psnGame("76107", "Own Link Fixture", psnSku("PPSA00107")),
    psnGame("76108", "Own Link Fixture: Gold Edition", "8800108", "8800208"),
    psnGame("76109", "Contested Fixture", "8800109"),
    psnGame("76110", "Contested Fixture II", psnSku("PPSA00110")),
    psnGame("76111", "Two Concept Fixture", "8800111", "8800211"),
    psnGame("76112", "Untitled Fixture", "8800112"),
  ]);
  // A store-only placeholder has no IGDB identity, so TWO web cannot join it.
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES ('00000000-0000-4000-8000-000000000076', 'ps-plus-placeholder', 'Placeholder', 'placeholder', 'igdb')`),
    env.DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('psn', '8800113', '00000000-0000-4000-8000-000000000076')`),
  ]);
  const product = (
    title: string,
    conceptId: number,
    name: string | undefined,
    device = ["PS5"],
  ): PsnProduct => ({ productId: psnSku(title), conceptId, name, device });
  const cases: [PsnProduct, igdbId: string | null][] = [
    // The concept's game is the premium edition.
    [product("PPSA00101", 8800101, "Orbit Strange"), null],
    [product("PPSA00201", 8800101, "Orbit Strange – Standard Edition"), null],
    [product("PPSA00301", 8800101, "Orbit Strange™ - Ultimate Edition PS4 & PS5"), "76101"],
    // The concept's game is the remaster.
    [product("CUSA00102", 8800102, "Spider Fixture: Game of the Year Edition", ["PS4"]), null],
    [product("PPSA00102", 8800102, "Spider Fixture Remastered"), "76102"],
    // A bundle is not one of its games.
    [product("PPSA00103", 8800103, "Zone Fixture: Legends Trilogy PS4 & PS5"), null],
    [product("PPSA00104", 8800104, "Zone Fixture: Legends Trilogy PS4 & PS5"), "76104"],
    // One concept can cover a whole series.
    [product("PPSA00105", 8800105, "Split Fixture"), "76105"],
    [product("PPSA00205", 8800105, "Split Fixture 2"), null],
    // Punctuation, platform tags and "Standard Edition" do not name another edition.
    [product("PPSA00106", 8800106, "Rally Fixture – The Official Game"), "76106"],
    [product("CUSA00106", 8800106, "RALLY FIXTURE The Official Game (PS4®)", ["PS4"]), "76106"],
    [
      product("PPSA00206", 8800106, "Rally Fixture: The Official Game Standard Edition PS4 & PS5"),
      "76106",
    ],
    [product("PPSA00306", 8800106, "Rally Fixture: The Official Game [PS1 Emulation]"), "76106"],
    // A year can mark another release.
    [product("PPSA00406", 8800106, "Rally Fixture: The Official Game (2001)"), null],
    // The SKU's own link decides, also when the concept's game is another edition.
    [product("PPSA00107", 8800108, "Own Link Fixture"), "76107"],
    // Two exact matches that disagree.
    [product("PPSA00110", 8800109, "Contested Fixture"), null],
    [product("PPSA00112", 8800112, undefined), null],
    [product("PPSA00113", 8800113, "Placeholder"), null],
    [product("PPSA00114", 8899999, "Unlinked Fixture"), null],
  ];
  // PlayStation lists these SKUs under one concept on PS5 and another on PS4.
  const twice = (conceptId: number, device: string[]): PsnProduct[] => [
    product("PPSA00111", conceptId, "Two Concept Fixture", device),
    product("PPSA00107", conceptId === 8800111 ? 8800108 : 8800208, "Own Link Fixture", device),
  ];
  const single = cases.map(([row]) => row).filter((row) => row.productId !== psnSku("PPSA00107"));
  await refreshPsPlus([...single, ...twice(8800111, ["PS5"])], twice(8800211, ["PS4"]));

  const rows = [...(await psPlusPages("ps4")).rows, ...(await psPlusPages("ps5")).rows];
  const mapped = new Map(rows.map(({ store_id, igdb_id }) => [store_id, igdb_id]));
  expect(
    [...cases, [product("PPSA00111", 8800111, ""), null] as const].map(([{ productId }]) => [
      productId,
      mapped.get(productId) ?? null,
    ]),
  ).toEqual([
    ...cases.map(([{ productId }, igdbId]) => [productId, igdbId]),
    [psnSku("PPSA00111"), null],
  ]);
  const ownLink = rows.filter(({ igdb_id }) => igdb_id === "76107");
  expect(ownLink.map(({ platform, plan }) => [platform, plan])).toEqual([
    ["ps4", "premium"],
    ["ps5", "extra"],
    ["ps5", "premium"],
  ]);
  for (let igdbId = 76101; igdbId <= 76112; igdbId++) {
    expect(await psPlusOf(String(igdbId))).toEqual(
      rows.filter(({ igdb_id }) => igdb_id === String(igdbId)),
    );
  }
  const unmapped = await env.DB.prepare(
    "SELECT DISTINCT store_id FROM unmapped_subscription_memberships WHERE service = 'ps-plus' ORDER BY store_id",
  ).all<{ store_id: string }>();
  expect(unmapped.results.map(({ store_id }) => store_id)).toEqual(
    [
      ...cases.filter(([, igdbId]) => igdbId === null).map(([row]) => row.productId),
      psnSku("PPSA00111"),
    ].sort(),
  );

  // Rows stored before the title column existed map after the next refresh.
  await env.DB.prepare("UPDATE subscription_memberships SET title_key = NULL").run();
  expect(await psPlusOf("76105")).toEqual([]);
  await refreshPsPlus(single, single, START + DAY);
  expect(await psPlusOf("76105")).toHaveLength(2);
});

it("matches a PS Plus sequel written in digits or Roman numerals and keeps other titles apart", async () => {
  const numerals: [string, number][] = [
    ["II", 2],
    ["III", 3],
    ["IV", 4],
    ["VI", 6],
    ["VII", 7],
    ["VIII", 8],
    ["IX", 9],
    ["XI", 11],
    ["XII", 12],
    ["XIII", 13],
    ["XIV", 14],
    ["XV", 15],
    ["XVI", 16],
    ["XVII", 17],
    ["XVIII", 18],
    ["XIX", 19],
    ["XX", 20],
  ];
  // [PlayStation's title, the title of the concept's game, whether they are one game]
  const pairs: [string, string, boolean][] = [
    ...numerals.flatMap(([roman, digits]): [string, string, boolean][] => [
      [`Numeral Fixture ${digits}`, `Numeral Fixture ${roman}`, true],
      [`Numeral Fixture ${roman}™ PS4 & PS5`, `Numeral Fixture ${digits}`, true],
      [`Numeral Fixture ${roman}`, `Numeral Fixture ${roman}`, true],
      [`Numeral Fixture ${digits + 1}`, `Numeral Fixture ${roman}`, false],
    ]),
    ["Death fixture reQuest", "Death Fixture Re;Quest", true],
    ["Numeral Fixture", "Numeral Fixture II", false],
    ["Numeral Fixture 2: Gold Edition", "Numeral Fixture II", false],
    // Letters inside a word are not a numeral.
    ["Pirate Fixture in Hawaii", "Pirate Fixture in Hawaii", true],
    ["Pirate Fixture in Hawa 2", "Pirate Fixture in Hawaii", false],
    ["Pirate Fixture in Hawaii", "Pirate Fixture in Hawa 2", false],
    // A single letter can be part of the name.
    ["Mega Fixture 10", "Mega Fixture X", false],
    ["Mega Fixture X", "Mega Fixture X", true],
    ["Fixture Fighter 5", "Fixture Fighter V", false],
    // Two numbers do not join into another one.
    ["Mega Fixture 2 II", "Mega Fixture 22", false],
    ["Mega Fixture 22", "Mega Fixture 2 II", false],
  ];
  await importIgdbGames(
    env.DB,
    pairs.map(([, name], n) => psnGame(String(77000 + n), name, String(8810000 + n))),
  );
  const products = pairs.map(([name], n) => ({
    productId: psnSku(`PPSA${String(n).padStart(5, "0")}`),
    conceptId: 8810000 + n,
    name,
    device: ["PS5"],
  }));
  await refreshPsPlus(products);

  const { rows } = await psPlusPages("ps5");
  const found = new Set(rows.map(({ store_id, igdb_id }) => `${store_id} ${igdb_id}`));
  for (const [n, [title, game, same]] of pairs.entries()) {
    const igdbId = String(77000 + n);
    expect(found.has(`${products[n].productId} ${igdbId}`), `${title} / ${game}`).toBe(same);
    expect(await psPlusOf(igdbId), `${title} / ${game}`).toEqual(
      rows.filter((row) => row.igdb_id === igdbId),
    );
  }
});
