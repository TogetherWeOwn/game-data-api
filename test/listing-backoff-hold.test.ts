import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR_MS } from "../src/prices/engine";
import { recordBlock } from "../src/prices/health";
import { FETCH_TIMEOUT_MS, type EntryFetcher } from "../src/prices/listing";
import { LISTING_DISPATCH } from "../src/prices/listing-dispatch";
import { holdPage } from "../src/prices/page-hold";
import { gogAdapter } from "../src/stores/gog/adapter";
import { runScheduler } from "../src/prices/scheduler";
import type { PriceListingMessage } from "../src/prices/types";
import { handleQueue } from "../src/queue";
import gogCatalog from "./fixtures/gog/catalog_us_usd_game.json";
import { migrate } from "./helpers";

/** A listing message, marked if it is the held copy of a page. */
type Page = PriceListingMessage & { held?: true };

const MINUTE = 60_000;
const NOON = Date.parse("2026-12-02T12:00:00Z");
const SWEEP = NOON + 7 * MINUTE;
const NEXT_SWEEP = SWEEP + 6 * HOUR_MS;
const PAGES = 60;
const GOG_US_GAMES = /^gog:us:game:\d+$/;

beforeAll(migrate);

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
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('gog', ?1, ?1, 6, 6, ?1)",
  )
    .bind(NOON - HOUR_MS)
    .run();
});

/** One catalog page of 100 products that no other page lists. */
function catalogPage(url: string): Response {
  const page = Number(new URL(url).searchParams.get("page"));
  return Response.json({
    pages: PAGES,
    currentlyShownProductCount: PAGES * 100,
    productCount: PAGES * 100,
    products: Array.from({ length: 100 }, (_, index) => ({
      ...gogCatalog.products[1],
      id: String(3_000_000_000 + page * 100 + index),
      slug: `game_${page}_${index}`,
    })),
  });
}

interface Delivery {
  body: { kind: string; first?: boolean; held?: true; entry?: { key: string } };
  at: number;
  attempts: number;
}

interface Replay {
  /** Store requests for the US game listing, with the answer the store gave. */
  reads: { key: string; at: number; ok: boolean }[];
  holds: { key: string; at: number; delaySeconds: number }[];
}

/**
 * Runs the real scheduler and queue consumer over a local queue on a fake clock: one consumer, 40 messages a batch and
 * 200 ms per store request. Only GOG's US game listing is delivered.
 */
async function replay(options: {
  blocked: (at: number) => boolean;
  until: number;
  duplicate?: boolean;
}): Promise<Replay> {
  let clock = SWEEP;
  const queue: Delivery[] = [];
  const result: Replay = { reads: [], holds: [] };
  const push = (body: Delivery["body"], delaySeconds = 0) => {
    const listed = body.kind === "price.listing" && GOG_US_GAMES.test(body.entry?.key ?? "");
    if (!listed && body.kind !== LISTING_DISPATCH) return;
    if (body.held) result.holds.push({ key: body.entry!.key, at: clock, delaySeconds });
    const copies = options.duplicate && body.first === false && !body.held ? 2 : 1;
    for (let copy = 0; copy < copies; copy += 1)
      queue.push({ body, at: clock + delaySeconds * 1000, attempts: 1 });
  };
  const runtime = {
    ...env,
    REFRESH_QUEUE: {
      send: async (body: Delivery["body"], opts?: { delaySeconds?: number }) =>
        push(body, opts?.delaySeconds),
      sendBatch: async (batch: { body: Delivery["body"]; delaySeconds?: number }[]) =>
        batch.forEach(({ body, delaySeconds }) => push(body, delaySeconds)),
    } as unknown as Queue,
  };
  const fetchEntry: EntryFetcher = async ({ key, url }) => {
    const ok = !options.blocked(clock);
    result.reads.push({ key, at: clock, ok });
    clock += 200;
    return ok ? catalogPage(url) : new Response("", { status: 429 });
  };
  let tick = SWEEP;
  for (;;) {
    queue.sort((a, b) => a.at - b.at);
    const due = queue[0]?.at ?? Infinity;
    if (Math.min(due, tick) > options.until) return result;
    if (tick <= Math.max(due, clock)) {
      clock = Math.max(clock, tick);
      await runScheduler(runtime, tick);
      tick += HOUR_MS;
      continue;
    }
    clock = Math.max(clock, due);
    const batch: Delivery[] = [];
    while (batch.length < 40 && queue.length > 0 && queue[0].at <= clock)
      batch.push(queue.shift()!);
    await handleQueue(
      {
        queue: "refresh",
        messages: batch.map((message) => ({
          id: "replay",
          body: message.body,
          attempts: message.attempts,
          ack: () => undefined,
          retry: ({ delaySeconds }: { delaySeconds: number }) => {
            queue.push({
              body: message.body,
              at: clock + delaySeconds * 1000,
              attempts: message.attempts + 1,
            });
          },
        })),
      } as unknown as MessageBatch<unknown>,
      runtime,
      { fetcher: async () => new Response(), now: () => clock, fetchEntry },
    );
  }
}

const between = (from: number, to: number) => (at: number) => at >= from && at < to;
const good = ({ reads }: Replay, before = Infinity) =>
  new Set(reads.filter(({ ok, at }) => ok && at < before).map(({ key }) => key));
const nextSweepStart = ({ reads }: Replay) =>
  reads.find(({ key, at }) => key === "gog:us:game:1" && at >= NOON + 6 * HOUR_MS)?.at;
const busiestMinute = (reads: Replay["reads"]) =>
  Math.max(
    ...reads.map(({ at }) => reads.filter((read) => read.at >= at && read.at < at + MINUTE).length),
  );

describe("later listing pages that arrive while a store backs off", { timeout: 120_000 }, () => {
  it("are read once the back-off ends, at the pace they were sent", async () => {
    const clear = await replay({ blocked: () => false, until: SWEEP + 10 * MINUTE });
    expect(good(clear, NOON + HOUR_MS).size).toBe(PAGES);

    await env.DB.batch(
      ["price_check", "job_lease", "listing_dispatch"].map((table) =>
        env.DB.prepare(`DELETE FROM ${table}`),
      ),
    );
    const run = await replay({
      blocked: between(SWEEP + 90_000, SWEEP + 6 * MINUTE),
      until: NEXT_SWEEP,
    });
    const refused = run.reads.filter((read) => !read.ok);
    expect(refused).toHaveLength(1);
    expect(good(run, NOON + HOUR_MS).size).toBe(PAGES - 1);
    // Nothing reaches the store during the back-off, and each page is asked for once.
    const resumed = refused[0].at + 15 * MINUTE;
    expect(run.reads.filter(({ at }) => at > refused[0].at && at < resumed)).toEqual([]);
    const sweep = run.reads.filter(({ at }) => at < NOON + 6 * HOUR_MS);
    expect(new Set(sweep.map(({ key }) => key)).size).toBe(sweep.length);
    expect(busiestMinute(sweep)).toBeLessThanOrEqual(24 + 1);
    expect(nextSweepStart(run)).toBe(NEXT_SWEEP);
  });

  it("leave the rest to the next sweep when a longer outage extends the back-off", async () => {
    const run = await replay({
      blocked: between(SWEEP + 90_000, NOON + 5 * HOUR_MS),
      until: NEXT_SWEEP + 5 * MINUTE,
    });
    expect(run.reads.filter((read) => !read.ok)).toHaveLength(2);
    expect(new Set(run.holds.map(({ key }) => key)).size).toBe(run.holds.length);
    expect(nextSweepStart(run)).toBe(NEXT_SWEEP);
    expect(good(run).size).toBe(PAGES);
  });

  it("writes each price once when the queue delivers a held page twice", async () => {
    const run = await replay({
      blocked: between(SWEEP + 90_000, SWEEP + 6 * MINUTE),
      until: SWEEP + HOUR_MS - 1,
      duplicate: true,
    });
    expect(good(run).size).toBeGreaterThanOrEqual(PAGES - 1);
    expect(run.reads.length).toBeLessThanOrEqual(2 * PAGES);
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS n, COUNT(DISTINCT product_id) AS products FROM game_price_snapshot",
    ).first<{ n: number; products: number }>();
    expect(rows).toEqual({ n: good(run).size * 100, products: good(run).size * 100 });
  });
});

function page(number: number, overrides: Partial<Page> = {}): Page {
  return {
    kind: "price.listing",
    store: "gog",
    region: "us",
    sweep: "full",
    sweepAt: SWEEP,
    first: false,
    entry: {
      key: `gog:us:game:${number}`,
      url: `https://catalog.gog.com/v1/catalog?page=${number}`,
    },
    ...overrides,
  };
}

const refuse: EntryFetcher = async () => new Response("", { status: 429 });
const serve: EntryFetcher = async ({ url }) => catalogPage(url);

/** Delivers one message and returns what the consumer did with it. */
async function consume(
  body: Page,
  at: number,
  { attempts = 1, fetchEntry = refuse, sendFails = false, now = () => at } = {},
) {
  const ack = vi.fn();
  const retry = vi.fn<(options: { delaySeconds: number }) => void>();
  const sent: { body: Page; delaySeconds: number }[] = [];
  const send = async (copy: Page, options: { delaySeconds: number }) => {
    expect(ack).not.toHaveBeenCalled();
    if (sendFails) throw new Error("queue down");
    sent.push({ body: JSON.parse(JSON.stringify(copy)), delaySeconds: options.delaySeconds });
  };
  const sendBatch = async (batch: { body: Page }[]) => {
    for (const { body: next } of batch) await send(next, { delaySeconds: 0 });
  };
  await handleQueue(
    {
      queue: "refresh",
      messages: [{ id: "page", body, attempts, ack, retry }],
    } as unknown as MessageBatch<unknown>,
    { ...env, REFRESH_QUEUE: { send, sendBatch } as unknown as Queue },
    { fetcher: async () => new Response(), now, fetchEntry },
  );
  expect(ack.mock.calls.length + retry.mock.calls.length).toBe(1);
  return { sent, retrySeconds: retry.mock.calls[0]?.[0].delaySeconds ?? null };
}

/** Delivers a message that must be acked, and returns the delay of its held copy if there is one. */
async function deliver(body: Page, at: number, attempts = 1, fetchEntry: EntryFetcher = refuse) {
  const { sent, retrySeconds } = await consume(body, at, { attempts, fetchEntry });
  expect(retrySeconds).toBeNull();
  return sent.find(({ body: copy }) => copy.held)?.delaySeconds ?? null;
}

const heldPage = (number: number) => page(number, { held: true });

const blockedAt = SWEEP + MINUTE;
const until = blockedAt + 15 * MINUTE;

/** GOG listing messages the real scheduler queues at a tick. */
async function sweepQueuedAt(tick: number): Promise<number> {
  const sent: { kind: string; store?: string }[] = [];
  const queue = {
    send: async (body: (typeof sent)[number]) => void sent.push(body),
    sendBatch: async (batch: { body: (typeof sent)[number] }[]) =>
      void sent.push(...batch.map(({ body }) => body)),
  } as unknown as Queue;
  await runScheduler({ ...env, REFRESH_QUEUE: queue }, tick);
  return sent.filter(({ kind, store }) => kind === "price.listing" && store === "gog").length;
}

const gogHealth = () =>
  env.DB.prepare(
    "SELECT state, consecutive_blocks, blocked_until FROM store_health WHERE store = 'gog'",
  ).first<{ state: string; consecutive_blocks: number; blocked_until: number }>();

const health = () => env.DB.prepare("SELECT * FROM store_health WHERE store = 'gog'").first();

/** Refuses reads that are all in flight before any is answered, then answers them in the given order. */
async function refuseOverlapping(
  reads: { number: number; held?: true; startedAt: number; refusedAt: number }[],
) {
  const inFlight = reads.map(() => Promise.withResolvers<void>());
  const answers = reads.map(() => Promise.withResolvers<void>());
  const done = reads.map(({ number, held, startedAt, refusedAt }, index) => {
    let clock = startedAt;
    return handleQueue(
      {
        queue: "refresh",
        messages: [
          { id: "page", body: page(number, { held }), attempts: 1, ack: () => {}, retry: () => {} },
        ],
      } as unknown as MessageBatch<unknown>,
      env,
      {
        fetcher: async () => new Response(),
        now: () => clock,
        fetchEntry: async () => {
          inFlight[index].resolve();
          await answers[index].promise;
          clock = refusedAt;
          return new Response("", { status: 429 });
        },
      },
    );
  });
  await Promise.all(inFlight.map(({ promise }) => promise));
  for (const [index, answer] of answers.entries()) {
    answer.resolve();
    await done[index];
  }
}

it("backs the store off when an ordinary error retry is refused", async () => {
  const at = SWEEP + 3 * MINUTE;
  const reads = vi.fn<EntryFetcher>(async ({ url }) => catalogPage(url));
  // The first delivery got an HTTP 404. No page has been held.
  await deliver(page(5), at, 2);
  expect(await gogHealth()).toMatchObject({
    state: "blocked",
    consecutive_blocks: 1,
    blocked_until: at + 15 * MINUTE,
  });
  await deliver(page(6), at + 1000, 1, reads);
  expect(reads).not.toHaveBeenCalled();
});

describe("a held page that is refused", () => {
  beforeEach(async () => {
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    expect(await deliver(page(2), blockedAt + 1000)).toBe(15 * 60 - 1);
  });

  const held = { number: 2, held: true } as const;
  const ordinary = { number: 3 };
  it.each([
    ["at the same moment, held page first", held, ordinary, 0],
    ["at the same moment, ordinary page first", ordinary, held, 0],
    ["5 seconds after the held page", held, ordinary, 5_000],
    ["5 seconds before the held page", ordinary, held, 5_000],
    ["19 seconds after the held page", held, ordinary, 19_000],
    ["19 seconds before the held page", ordinary, held, 19_000],
  ])("keeps the next sweep when an ordinary page is refused %s", async (_, one, two, gap) => {
    await refuseOverlapping([
      { ...one, startedAt: until, refusedAt: until + 500 },
      { ...two, startedAt: until + Math.min(gap, 400), refusedAt: until + 500 + gap },
    ]);
    expect(await sweepQueuedAt(NEXT_SWEEP)).toBeGreaterThan(0);
    expect(await gogHealth()).toMatchObject({ state: "blocked", consecutive_blocks: 2 });
  });

  it("leaves the store's back-off exactly as it was", async () => {
    const before = await health();
    expect(await deliver(heldPage(2), until, 1)).toBeNull();
    expect(await health()).toEqual(before);
    expect(
      await env.DB.prepare(
        "SELECT last_error FROM price_check WHERE check_key = 'gog:us:game:2'",
      ).first("last_error"),
    ).toBe("http_429");
  });

  it("stops the other held pages for an hour, but no ordinary page", async () => {
    await deliver(heldPage(2), until, 1);
    const reads = vi.fn<EntryFetcher>(async ({ url }) => catalogPage(url));
    expect(await deliver(heldPage(3), until + MINUTE, 1, reads)).toBeNull();
    expect(await deliver(heldPage(3), until + HOUR_MS - 1, 1, reads)).toBeNull();
    expect(reads).not.toHaveBeenCalled();
    expect(await deliver(page(4), until + 2 * MINUTE, 1, reads)).toBeNull();
    expect(await deliver(heldPage(3), until + HOUR_MS, 1, reads)).toBeNull();
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("waits a full hour after the last of two overlapping held refusals", async () => {
    const start = until + 70_000;
    const last = start + 11_000;
    await refuseOverlapping([
      { ...held, startedAt: start, refusedAt: start + 1000 },
      { number: 3, held: true, startedAt: start, refusedAt: last },
    ]);
    const reads = vi.fn<EntryFetcher>(serve);
    await deliver(heldPage(4), last + HOUR_MS - 1, 1, reads);
    expect(reads).not.toHaveBeenCalled();
    await deliver(heldPage(5), last + HOUR_MS, 1, reads);
    expect(reads).toHaveBeenCalledOnce();
  });

  it("leaves the ladder for ordinary refusals at 15 minutes, 1 hour and 6 hours", async () => {
    await deliver(heldPage(2), until, 1);
    expect(await deliver(page(3), until)).toBeNull();
    expect(await gogHealth()).toMatchObject({ blocked_until: until + HOUR_MS });
    const third = until + HOUR_MS;
    expect(await deliver(page(4), third)).toBeNull();
    expect(await gogHealth()).toMatchObject({ blocked_until: third + 6 * HOUR_MS });
  });
});

it("treats an ordinary error retry as ordinary while another page's hold is refused", async () => {
  await recordBlock(env.DB, "gog", "http_429", blockedAt);
  expect(await deliver(heldPage(2), until)).toBeNull();
  const missing: EntryFetcher = async () => new Response("", { status: 404 });
  const { retrySeconds } = await consume(page(5), until + 1000, { fetchEntry: missing });
  expect(retrySeconds).toBeGreaterThan(0);
  const at = until + 1000 + retrySeconds! * 1000;
  const reads = vi.fn<EntryFetcher>(refuse);
  await deliver(page(5), at, 2, reads);
  expect(reads).toHaveBeenCalledOnce();
  expect(await gogHealth()).toMatchObject({ consecutive_blocks: 2, blocked_until: at + HOUR_MS });
});

describe("the next sweep after a held page is refused", () => {
  const refused = vi.fn<EntryFetcher>(async () => new Response("", { status: 429 }));
  const canary = async (at: number) => {
    const body = { kind: "price.canary", store: "gog", scheduledAt: at };
    expect(await deliver(body as unknown as Page, at)).toBeNull();
  };

  beforeEach(async () => {
    refused.mockClear();
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    expect(await deliver(page(2), blockedAt + 1000)).toBe(15 * 60 - 1);
    expect(await deliver(page(3), blockedAt + 2000)).toBe(16 * 60);
  });

  const recover = async () => {
    await deliver(heldPage(2), until, 1, async ({ url }) => catalogPage(url));
    expect(await gogHealth()).toMatchObject({ state: "ok" });
  };

  it("reads an on-time page once the store has recovered", async () => {
    await recover();
    const reads = vi.fn<EntryFetcher>(async ({ url }) => catalogPage(url));
    expect(await deliver(heldPage(3), until + MINUTE, 1, reads)).toBeNull();
    expect(reads).toHaveBeenCalledOnce();
  });

  it.each(
    [true, false].flatMap((recovered) =>
      [
        ["17:45:00", NOON + 5.75 * HOUR_MS],
        ["17:45:00.001", NOON + 5.75 * HOUR_MS + 1],
        ["18:01", NEXT_SWEEP - 6 * MINUTE],
        ["18:06:59.999", NEXT_SWEEP - 1],
        ["18:07", NEXT_SWEEP],
      ].map(([time, at]) => [recovered ? "recovered" : "blocked", time, at as number] as const),
    ),
  )("still starts with the store %s and the page refused at %s", async (state, _, at) => {
    if (state === "recovered") await recover();
    expect(await deliver(heldPage(3), at, 1, refused)).toBeNull();
    expect(refused).toHaveBeenCalledOnce();
    expect(await sweepQueuedAt(NEXT_SWEEP)).toBeGreaterThan(0);
  });

  it("keeps its first page when a late held page is refused after the 18:07 cron", async () => {
    await recover();
    expect(await sweepQueuedAt(NEXT_SWEEP)).toBeGreaterThan(0);
    await deliver(heldPage(3), NEXT_SWEEP + 1000, 1, refused);
    const reads = vi.fn<EntryFetcher>(async ({ url }) => catalogPage(url));
    await deliver(page(1, { first: true, sweepAt: NEXT_SWEEP }), NEXT_SWEEP + 2000, 1, reads);
    expect(reads).toHaveBeenCalledOnce();
  });

  it("still starts when canaries are refused later, on the same ladder as without the hold", async () => {
    await recover();
    await deliver(heldPage(3), until + MINUTE, 1, refused);
    for (const [hours, pause] of [
      [1, 15 * MINUTE],
      [2, HOUR_MS],
    ]) {
      const at = SWEEP + hours * HOUR_MS;
      await canary(at);
      expect(await gogHealth()).toMatchObject({ blocked_until: at + pause });
    }
    expect(await sweepQueuedAt(NEXT_SWEEP)).toBeGreaterThan(0);
  });

  it("still starts when the held refusal comes just before a refused canary", async () => {
    await recover();
    await deliver(heldPage(3), SWEEP + 3 * HOUR_MS - 7 * MINUTE, 1, refused);
    for (const hours of [3, 4]) await canary(SWEEP + hours * HOUR_MS + 500);
    expect(await gogHealth()).toMatchObject({ blocked_until: SWEEP + 5 * HOUR_MS + 500 });
    expect(await sweepQueuedAt(NEXT_SWEEP)).toBeGreaterThan(0);
  });
});

describe("holding one listing page", () => {
  it("schedules one page well ahead of the others", async () => {
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    const at = blockedAt + 1000;
    const releases: number[] = [];
    for (const number of [2, 3, 4]) releases.push(at + (await deliver(page(number), at))! * 1000);
    releases.sort((a, b) => a - b);
    expect(releases[0]).toBe(until);
    expect(releases[1] - releases[0]).toBeGreaterThan(FETCH_TIMEOUT_MS);
  });

  it("holds a page only if it can be sent before its own sweep's slot ends", async () => {
    // 1 second after the block, a page would be sent 16 minutes and 1 second after it.
    const lastBlock = NOON + 6 * HOUR_MS - 16 * MINUTE - 1000;
    for (const [at, held] of [
      [lastBlock - 1, true],
      [lastBlock, false],
      [NEXT_SWEEP + MINUTE, false],
    ] as const) {
      await env.DB.prepare("DELETE FROM store_health").run();
      await recordBlock(env.DB, "gog", "http_429", at);
      expect((await deliver(page(2), at + 1000)) !== null).toBe(held);
    }
    expect(
      await deliver(page(2, { sweepAt: NEXT_SWEEP }), NEXT_SWEEP + MINUTE + 1000),
    ).not.toBeNull();
  });

  it.each([
    ["just before the slot ends", -1, 0],
    ["when the slot ends", 0, null],
    ["after the slot ends", 1, null],
  ] as const)("handles a back-off that expires %s during consumption", async (_, offset, delay) => {
    const expires = NOON + 6 * HOUR_MS + offset;
    await recordBlock(env.DB, "gog", "http_429", expires - 15 * MINUTE);
    // The alert check and the listing health check run before the back-off expires.
    const now = vi
      .fn(() => expires)
      .mockReturnValueOnce(expires - 1)
      .mockReturnValueOnce(expires - 1);
    const fetchEntry = vi.fn<EntryFetcher>(serve);
    const { sent, retrySeconds } = await consume(page(2), expires, { now, fetchEntry });
    expect(fetchEntry).not.toHaveBeenCalled();
    expect(retrySeconds).toBeNull();
    expect(sent).toEqual(delay === null ? [] : [{ body: heldPage(2), delaySeconds: delay }]);
  });

  it("drops the page when the slot ends while reading store health", async () => {
    const slotEndsAt = NOON + 6 * HOUR_MS;
    await recordBlock(env.DB, "gog", "http_429", slotEndsAt - 15 * MINUTE);
    // Alert check, listing health check, and holdPage entry all see slotEndsAt - 1;
    // by the time getStoreHealth returns, the slot cutoff has been reached and back-off has expired.
    const now = vi
      .fn(() => slotEndsAt)
      .mockReturnValueOnce(slotEndsAt - 1)
      .mockReturnValueOnce(slotEndsAt - 1)
      .mockReturnValueOnce(slotEndsAt - 1);
    const fetchEntry = vi.fn<EntryFetcher>(serve);
    const { sent, retrySeconds } = await consume(page(2), slotEndsAt, { now, fetchEntry });
    expect(fetchEntry).not.toHaveBeenCalled();
    expect(retrySeconds).toBeNull();
    expect(sent).toEqual([]);
  });

  it.each([
    ["keeps the first page due at back-off expiry", false, 2000, 897],
    ["keeps a later page due before the slot ends", true, 1000, 959],
    ["drops a page if rounding the delay would miss the cutoff", true, 500, null],
  ] as const)("%s after the lease lookup", async (_, reserved, elapsed, delay) => {
    const slotEndsAt = NOON + 6 * HOUR_MS;
    const at = slotEndsAt - 16 * MINUTE - 1;
    await recordBlock(env.DB, "gog", "http_429", at - 1000);
    if (reserved) expect(await deliver(page(3), at - 1000)).toBe(15 * 60);
    // The health check still allows the hold. Time advances during the lease lookup.
    const now = vi
      .fn(() => at + elapsed)
      .mockReturnValueOnce(at)
      .mockReturnValueOnce(at)
      .mockReturnValueOnce(at)
      .mockReturnValueOnce(at);
    const fetchEntry = vi.fn<EntryFetcher>(serve);
    const { sent, retrySeconds } = await consume(page(2), at, { now, fetchEntry });
    expect(fetchEntry).not.toHaveBeenCalled();
    expect(retrySeconds).toBeNull();
    expect(sent).toEqual(delay === null ? [] : [{ body: heldPage(2), delaySeconds: delay }]);
  });

  it("acks the page once its marked copy is queued, and never holds the copy again", async () => {
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    const { sent } = await consume(page(2), blockedAt + 1000);
    expect(sent).toEqual([{ body: heldPage(2), delaySeconds: 15 * 60 - 1 }]);
    for (const attempts of [1, 2, 3, 4])
      expect(await deliver(sent[0].body, blockedAt + 2000, attempts)).toBeNull();
  });

  it("retries the page when its copy cannot be queued, then holds it", async () => {
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    const failed = await consume(page(2), blockedAt + 1000, { sendFails: true });
    expect(failed.sent).toEqual([]);
    expect(failed.retrySeconds).toBeGreaterThan(0);
    const at = blockedAt + 1000 + failed.retrySeconds! * 1000;
    expect(await deliver(page(2), at, 2)).toBeGreaterThan(0);
  });

  it("keeps one page due at back-off expiry after a failed send", async () => {
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    const failed = await consume(page(2), blockedAt + 1000, { sendFails: true });
    expect(failed.retrySeconds).toBeGreaterThan(0);
    expect(await deliver(page(3), blockedAt + 2000)).toBe(15 * 60 - 2);
    await consume(page(4), blockedAt + 3000, { sendFails: true });
    const retryAt = blockedAt + 1000 + failed.retrySeconds! * 1000;
    expect(await deliver(page(2), retryAt, 2)).toBe(16 * 60);
  });

  it("writes prices once when the page is delivered again after its copy was queued", async () => {
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    const copies = [
      ...(await consume(page(2), blockedAt + 1000)).sent,
      ...(await consume(page(2), blockedAt + 2000, { attempts: 2 })).sent,
    ];
    expect(copies).toHaveLength(2);
    const reads = vi.fn<EntryFetcher>(serve);
    for (const [index, { body }] of copies.entries())
      await deliver(body, until + index * MINUTE, 1, reads);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM game_price_snapshot").first("n")).toBe(
      100,
    );
  });

  it("does not mark the pages that a held page plans", async () => {
    const plans: EntryFetcher = async ({ url }) => {
      const body: { pages: number; productCount: number } = await catalogPage(url).json();
      return Response.json({ ...body, pages: 3, productCount: 300 });
    };
    const first = page(1, { held: true });
    const { sent } = await consume(first, SWEEP, { fetchEntry: plans });
    expect(sent.map(({ body }) => body)).toEqual(
      [page(2), page(3)].map((next) => ({
        ...next,
        entry: { ...next.entry, url: expect.any(String) },
      })),
    );
  });

  it("still drops first pages, which would plan the whole sweep again", async () => {
    await recordBlock(env.DB, "gog", "http_429", blockedAt);
    expect(await deliver(page(1, { first: true }), blockedAt + 1000)).toBeNull();
  });
});

it("rounds up to expiry and caps a long sweep's single held copy at twelve hours", async () => {
  await recordBlock(env.DB, "gog", "http_429", blockedAt);
  expect(await deliver(page(2), blockedAt + 999)).toBe(900);
  const at = NOON + 12 * HOUR_MS;
  await env.DB.prepare("UPDATE store_health SET updated_at=?1, blocked_until=?2 WHERE store='gog'")
    .bind(at, at + 13 * HOUR_MS)
    .run();
  const send = vi.fn();
  await holdPage(
    { ...env, REFRESH_QUEUE: { send } as unknown as Queue },
    { ...gogAdapter, sweepEveryMs: 24 * HOUR_MS },
    page(3, { sweepAt: at }),
    at,
  );
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ held: true }), {
    contentType: "json",
    delaySeconds: 43200,
  });
  expect(await consume(send.mock.calls[0][0], at + 12 * HOUR_MS)).toEqual({
    sent: [],
    retrySeconds: null,
  });
});
