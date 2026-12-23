import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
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
  expect(await (await call("/v1/health")).json()).toMatchObject({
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
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "catalog.gamepass.com") {
        return Response.json([{ siglId: url.searchParams.get("id") }, { id: catalog[0] }]);
      }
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
  expect(await (await call("/v1/health")).json()).toMatchObject({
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
  ).toMatchObject({ result: "published", observed: 78 });
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM subscription_memberships WHERE store_id = ?")
      .bind(ids[25])
      .first("n"),
  ).toBe(0);
});

it("reconciles an identical one-ID gap with the scoped Game Pass list and exact Emerald product detail", async () => {
  const candidates = {
    pc: "9NK9K07FDPJV",
    ConsoleGen8: "BZKZFMQG2K2K",
    ConsoleGen9: "BZKZFMQG2K2K",
  } as const;
  const devices = { pc: "PC", ConsoleGen8: "XboxOne", ConsoleGen9: "XboxSeriesX" } as const;
  const previous = Array.from({ length: 27 }, (_, i) => String(i).padStart(12, "0"));
  const current = previous.slice(1);
  const passId = (device: string) => (device === "PC" ? "CFQ7TTC0KGQ8" : "CFQ7TTC0KHS0");
  const product = (productId: string, device: string, entitlement = passId(device)) => ({
    productId,
    productKind: "Game",
    availableOn: [device],
    includedWithPassesProductIds: [entitlement],
  });

  const feed =
    (
      mode:
        | "baseline"
        | "complete"
        | "ambiguous"
        | "wrong-pass"
        | "wrong-id"
        | "changed-total"
        | "churn"
        | "failed-page"
        | "failed-list"
        | "failed-detail"
        | "wrong-platform"
        | "disagreeing-list",
    ): typeof fetch =>
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "catalog.gamepass.com") {
        const context = url.searchParams.get("platformContext") as keyof typeof devices;
        const list = url.searchParams.get("id");
        expect(url.pathname).toBe("/sigls/v3");
        expect(url.searchParams.get("market")).toBe("US");
        expect(url.searchParams.get("language")).toBe("en-us");
        expect(url.searchParams.get("subscriptionContext")).toBe(
          passId(devices[context]).toLowerCase(),
        );
        expect(list).toBe(
          context === "pc"
            ? "609d944c-d395-4c0a-9ea4-e9f39b52c1ad"
            : "97c6c862-d28a-4907-a3d5-c401f2296a53",
        );
        if (mode === "failed-list") return new Response(null, { status: 503 });
        return Response.json([
          { siglId: list },
          { id: current[0] },
          { id: candidates[context] },
          ...(mode === "ambiguous" ? [{ id: previous[0] }] : []),
        ]);
      }
      if (url.pathname.startsWith("/xboxcomfd/products/")) {
        const candidate = url.pathname.split("/").at(-1)!;
        const summaries =
          candidate === candidates.pc
            ? [product(candidate, "PC")]
            : [
                {
                  ...product(candidate, "XboxOne", "CFQ7TTC0K5DH"),
                  availableOn: ["XboxOne", "XboxSeriesX", "XCloud"],
                },
              ];
        expect(url.hostname).toBe("emerald.xboxservices.com");
        expect(url.searchParams.get("locale")).toBe("en-US");
        expect(new Headers(init?.headers).get("x-ms-api-version")).toBe("1.0");
        if (mode === "failed-detail") return new Response(null, { status: 503 });
        if (mode === "wrong-platform") summaries[0].availableOn = [];
        if (mode === "wrong-pass") summaries[0].includedWithPassesProductIds = [];
        if (mode === "wrong-id") summaries[0].productId = previous[0];
        return Response.json({ productSummaries: summaries });
      }
      const { Filters, EncodedCT } = JSON.parse(String(init?.body));
      const filters = JSON.parse(atob(Filters));
      const device = filters.PlayWith.choices[0].id.replace("|S", "");
      const order = filters.orderby.choices[0].id;
      const totalItems = mode === "changed-total" && order === "MostPopular desc" ? 28 : 27;
      const catalog =
        mode === "baseline"
          ? previous
          : mode === "churn" && order === "MostPopular desc"
            ? previous.slice(0, -1)
            : current;
      const products = catalog.slice(EncodedCT ? 25 : 0, EncodedCT ? undefined : 25);
      if (mode === "failed-page" && EncodedCT) return new Response(null, { status: 503 });
      return Response.json({
        channels: {
          BROWSE: {
            totalItems,
            products: products.map((productId) => ({ productId })),
            encodedCT: EncodedCT
              ? undefined
              : btoa(JSON.stringify({ HasMore: true, SkipCount: 25, TotalCount: totalItems })),
          },
        },
        productSummaries: products.map((id) =>
          product(
            id,
            device,
            mode === "disagreeing-list" && id === current[0] ? "UNRELATED" : undefined,
          ),
        ),
      });
    };

  const message = { kind: SUBSCRIPTION_REFRESH, service: "game-pass", slot: START } as const;
  expect(
    await refreshSubscriptions(env, message, feed("baseline"), () => START + 10),
  ).toMatchObject({ result: "published", observed: 81 });
  const next = START + 6 * HOUR;
  const nextMessage = { ...message, slot: next };
  for (const [mode, code] of [
    ["wrong-id", "xbox_subscription_product_detail_identity"],
    ["changed-total", "xbox_subscription_page"],
    ["failed-page", "upstream_http_503"],
  ] as const) {
    await expect(
      refreshSubscriptions(env, nextMessage, feed(mode), () => next + 20),
    ).rejects.toMatchObject({ code });
  }
  expect(
    await env.DB.prepare(
      "SELECT last_verified FROM subscription_refreshes WHERE service = 'game-pass'",
    ).first("last_verified"),
  ).toBe(START + 10);
  const partialModes = [
    "ambiguous",
    "wrong-pass",
    "failed-list",
    "failed-detail",
    "wrong-platform",
    "disagreeing-list",
  ] as const;
  for (const [index, mode] of partialModes.entries()) {
    const slot = next + index * 6 * HOUR;
    expect(
      await refreshSubscriptions(env, { ...message, slot }, feed(mode), () => slot + 20),
    ).toMatchObject({
      result: "published_partial",
      observed: mode === "disagreeing-list" ? 75 : 78,
    });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM subscription_memberships WHERE store_id = ? AND last_verified = ?",
      )
        .bind(previous[0], START + 10)
        .first("n"),
    ).toBe(3);
    expect(await (await call("/v1/health")).json()).toMatchObject({
      subscriptions: { "game-pass": { status: "incomplete" } },
    });
  }
  const slot = next + partialModes.length * 6 * HOUR;
  const churn = vi.fn(feed("churn"));
  expect(
    await refreshSubscriptions(env, { ...message, slot }, churn, () => slot + 20),
  ).toMatchObject({ result: "published_partial", observed: 81 });
  expect(churn).toHaveBeenCalledTimes(18);
  expect(await (await call("/v1/health")).json()).toMatchObject({
    subscriptions: { "game-pass": { status: "incomplete" } },
  });
  const pages = vi.fn(feed("complete"));
  const finalSlot = slot + 6 * HOUR;
  expect(
    await refreshSubscriptions(env, { ...message, slot: finalSlot }, pages, () => finalSlot + 30),
  ).toMatchObject({ result: "published", observed: 81 });
  expect(pages).toHaveBeenCalledTimes(18);
  const { results } = await env.DB.prepare(
    "SELECT platform, store_id, streaming_supported FROM subscription_memberships WHERE store_id IN (?, ?, ?) ORDER BY platform",
  )
    .bind(previous[0], candidates.pc, candidates.ConsoleGen8)
    .all();
  expect(results).toEqual([
    { platform: "pc", store_id: candidates.pc, streaming_supported: null },
    { platform: "xbox-one", store_id: candidates.ConsoleGen8, streaming_supported: 1 },
    { platform: "xbox-series", store_id: candidates.ConsoleGen9, streaming_supported: 1 },
  ]);
  expect(await (await call("/v1/health")).json()).toMatchObject({
    subscriptions: { "game-pass": { status: "ready" } },
  });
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
