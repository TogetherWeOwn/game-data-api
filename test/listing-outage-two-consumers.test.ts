import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HOUR_MS } from "../src/prices/engine";
import { getStoreHealth } from "../src/prices/health";
import type { EntryFetcher } from "../src/prices/listing";
import { LISTING_DISPATCH } from "../src/prices/listing-dispatch";
import { runScheduler } from "../src/prices/scheduler";
import type { PriceListingMessage } from "../src/prices/types";
import { handleQueue } from "../src/queue";
import gogCatalog from "./fixtures/gog/catalog_us_usd_game.json";
import { migrate } from "./helpers";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const NOON = Date.parse("2026-12-02T12:00:00Z");
const SWEEP = NOON + 7 * MINUTE;
const NEXT_SWEEP = SWEEP + 6 * HOUR_MS;
const PAGES = 60;
const GOG_US_GAMES = /^gog:us:game:\d+$/;
const ALL_KEYS = Array.from({ length: PAGES }, (_, index) => `gog:us:game:${index + 1}`).sort();

beforeAll(migrate);

beforeEach(async () => {
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "price_refresh_day",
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

type Answer = (url: string) => Response | Promise<Response>;
interface Body {
  kind: string;
  store?: string;
  held?: true;
  entry?: { key: string };
}
interface Delivery {
  body: Body;
  at: number;
  attempts: number;
}
interface Read {
  key: string;
  held: boolean;
  consumer: number;
  startedAt: number;
  answeredAt: number;
  ok: boolean;
}
interface Block {
  at: number;
  consecutive: number;
  until: number;
}
interface Consumer {
  id: number;
  busy: boolean;
  handling: Delivery | null;
  waiting: { until: number; resume: () => void } | null;
  paused: () => void;
}

/**
 * Two consumers share one local queue and one fake clock, as `max_concurrency: 2` allows. Free consumers split the
 * messages that are due, and each reads one page at a time.
 * A consumer runs until its store request is in flight, and the clock then moves to whatever is due next.
 */
async function simulate(options: {
  /** The store's failure for a request started at this time, or null when it is well. */
  failure: (startedAt: number) => Answer | null;
  failureTakes: number;
  until: number;
  queue?: Delivery[];
  sweeps?: boolean;
  /** Times at which the queue also delivers this acked message again. */
  redeliver?: (delivery: Delivery, ackedAt: number) => number[];
  /** Extra time before a held copy arrives. */
  heldLate?: (key: string) => number;
  onBlock?: (block: Block, queue: Delivery[], acked: Delivery[]) => void;
}) {
  let clock = SWEEP;
  let tick = options.sweeps === false ? Infinity : SWEEP;
  const queue = [...(options.queue ?? [])];
  const acked: Delivery[] = [];
  const reads: Read[] = [];
  const holds: { key: string; at: number }[] = [];
  const blocks: Block[] = [];
  const retries: Delivery[] = [];
  const redelivered = new Set<Delivery>();

  const warn = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
    const event = line as {
      event?: string;
      store?: string;
      consecutive: number;
      backoffMs: number;
    };
    if (event.event !== "store_blocked" || event.store !== "gog") return;
    const block = { at: clock, consecutive: event.consecutive, until: clock + event.backoffMs };
    blocks.push(block);
    options.onBlock?.(block, queue, acked);
  });
  onTestFinished(() => warn.mockRestore());

  const push = (body: Body, delaySeconds = 0) => {
    const listed = body.kind === "price.listing" && GOG_US_GAMES.test(body.entry?.key ?? "");
    if (!listed && body.kind !== LISTING_DISPATCH) return;
    let at = clock + delaySeconds * SECOND;
    if (body.held) {
      holds.push({ key: body.entry!.key, at: clock });
      at += options.heldLate?.(body.entry!.key) ?? 0;
    }
    queue.push({ body, at, attempts: 1 });
  };
  const runtime = {
    ...env,
    REFRESH_QUEUE: {
      send: async (body: Body, opts?: { delaySeconds?: number }) => push(body, opts?.delaySeconds),
      sendBatch: async (batch: { body: Body; delaySeconds?: number }[]) =>
        batch.forEach(({ body, delaySeconds }) => push(body, delaySeconds)),
    } as unknown as Queue,
  };

  const consumers = [0, 1].map((id): Consumer => ({
    id,
    busy: false,
    handling: null,
    waiting: null,
    paused: () => {},
  }));
  const run = async (consumer: Consumer, start: () => void) => {
    const paused = Promise.withResolvers<void>();
    consumer.paused = paused.resolve;
    start();
    await paused.promise;
  };
  const fetchAs =
    (consumer: Consumer): EntryFetcher =>
    async ({ key, url }) => {
      const failure = options.failure(clock);
      const startedAt = clock;
      const held = consumer.handling?.body.held === true;
      await new Promise<void>((resume) => {
        consumer.waiting = { until: clock + (failure ? options.failureTakes : 200), resume };
        consumer.paused();
      });
      const ok = failure === null;
      reads.push({ key, held, consumer: consumer.id, startedAt, answeredAt: clock, ok });
      return failure === null ? catalogPage(url) : failure(url);
    };
  const deliver = (consumer: Consumer, batch: Delivery[]) => {
    consumer.busy = true;
    const messages = batch.map((delivery) => ({
      id: "replay",
      get body() {
        consumer.handling = delivery;
        return delivery.body;
      },
      attempts: delivery.attempts,
      ack: () => {
        acked.push(delivery);
        if (redelivered.has(delivery)) return;
        for (const at of options.redeliver?.(delivery, clock) ?? []) {
          const again = { body: delivery.body, at, attempts: delivery.attempts + 1 };
          redelivered.add(again);
          queue.push(again);
        }
      },
      retry: ({ delaySeconds }: { delaySeconds: number }) => {
        const again = {
          body: delivery.body,
          at: clock + delaySeconds * SECOND,
          attempts: delivery.attempts + 1,
        };
        retries.push(again);
        // The refresh queues set max_retries to 3.
        if (delivery.attempts <= 3) queue.push(again);
      },
    }));
    void handleQueue({ queue: "refresh", messages } as unknown as MessageBatch<unknown>, runtime, {
      fetcher: async () => new Response(),
      now: () => clock,
      fetchEntry: fetchAs(consumer),
    }).finally(() => {
      consumer.busy = false;
      consumer.paused();
    });
  };

  for (;;) {
    queue.sort((a, b) => a.at - b.at);
    const [sleeper] = consumers
      .filter(({ waiting }) => waiting !== null)
      .sort((a, b) => a.waiting!.until - b.waiting!.until);
    const wakeAt = sleeper?.waiting?.until ?? Infinity;
    const free = consumers.filter(({ busy }) => !busy);
    const [idle] = free;
    const dueAt = idle && queue.length > 0 ? Math.max(queue[0].at, clock) : Infinity;
    const next = Math.min(wakeAt, tick, dueAt);
    if (next === Infinity || (next > options.until && sleeper === undefined)) break;
    clock = Math.max(clock, next);
    if (wakeAt === next) {
      const { resume } = sleeper.waiting!;
      sleeper.waiting = null;
      await run(sleeper, resume);
    } else if (tick === next) {
      await runScheduler(runtime, tick);
      tick += HOUR_MS;
    } else {
      const due = queue.filter(({ at }) => at <= clock).length;
      const batch = queue.splice(0, Math.min(40, Math.ceil(due / free.length)));
      await run(idle, () => deliver(idle, batch));
    }
  }
  return { reads, holds, blocks, retries, queue, redelivered: redelivered.size };
}

type Run = Awaited<ReturnType<typeof simulate>>;

const status = (code: number) => (): Response => new Response("", { status: code });
const during =
  (from: number, to: number, answer: Answer = status(503)) =>
  (at: number) =>
    at >= from && at < to ? answer : null;
const refusedReads = ({ reads }: Run) => reads.filter(({ ok }) => !ok);
const pagesRead = ({ reads }: Run, before = Infinity) =>
  [
    ...new Set(
      reads.filter(({ ok, answeredAt }) => ok && answeredAt < before).map(({ key }) => key),
    ),
  ].sort();
const isPage = ({ body }: Delivery) => body.kind === "price.listing" && !body.held;

function expectOverlap([one, two]: Read[]) {
  expect(one.consumer).not.toBe(two.consumer);
  expect(Math.max(one.startedAt, two.startedAt)).toBeLessThan(
    Math.min(one.answeredAt, two.answeredAt),
  );
}

describe("two consumers that meet one four-minute outage", { timeout: 120_000 }, () => {
  const outage = {
    failure: during(SWEEP + 90 * SECOND, SWEEP + 5.5 * MINUTE),
    failureTakes: 6_000,
  };

  it("back off once for 15 minutes", async () => {
    const run = await simulate({ ...outage, until: SWEEP + 10 * MINUTE });
    const refused = refusedReads(run);
    expect(refused).toHaveLength(2);
    expectOverlap(refused);
    expect(run.blocks).toEqual([
      { at: refused[0].answeredAt, consecutive: 1, until: refused[0].answeredAt + 15 * MINUTE },
    ]);
    expect(await getStoreHealth(env.DB, "gog")).toMatchObject({
      consecutive_blocks: 1,
      blocked_until: refused[0].answeredAt + 15 * MINUTE,
    });
    const failures = await env.DB.prepare(
      "SELECT SUM(failures) AS n FROM price_refresh_day WHERE store = 'gog'",
    ).first("n");
    expect(failures).toBe(2);
  });

  it("read every held page in the same sweep, and the two refused pages in the next", async () => {
    const run = await simulate({ ...outage, until: NEXT_SWEEP + 10 * MINUTE });
    const refused = refusedReads(run).map(({ key }) => key);
    expect(refused).toHaveLength(2);
    expect(pagesRead(run, NOON + 6 * HOUR_MS)).toEqual(
      ALL_KEYS.filter((key) => !refused.includes(key)),
    );
    expect(pagesRead(run)).toEqual(ALL_KEYS);
    const [{ at, until }] = run.blocks;
    expect(run.reads.filter(({ startedAt }) => startedAt > at && startedAt < until)).toEqual([]);
    expect(run.reads.find(({ startedAt }) => startedAt >= NEXT_SWEEP)?.startedAt).toBe(NEXT_SWEEP);
    expect(await getStoreHealth(env.DB, "gog")).toMatchObject({ state: "ok" });
  });

  it("lose no page and hold none twice when deliveries cross the end of the back-off", async () => {
    let page = 0;
    const run = await simulate({
      ...outage,
      until: NOON + 6 * HOUR_MS,
      // Every page acked during the back-off arrives again, some before it ends and some after.
      redeliver: (delivery, at) =>
        isPage(delivery) && at > SWEEP + 90 * SECOND && at < SWEEP + 10 * MINUTE
          ? [at + (12 + (page++ % 4) * 2) * MINUTE]
          : [],
      heldLate: (key) => (Number(key.split(":").at(-1)) % 5) * MINUTE,
    });
    expect(run.redelivered).toBeGreaterThan(20);
    expect(run.blocks).toHaveLength(1);
    // The refused pages come back too, so all 60 are read in this sweep.
    expect(pagesRead(run)).toEqual(ALL_KEYS);
    expect(run.queue.filter(({ body }) => body.kind === "price.listing")).toEqual([]);
    const { until } = run.blocks[0];
    expect(run.holds.every(({ at }) => at < until)).toBe(true);
    // Each delivery of a page costs at most one read.
    expect(run.reads.length).toBeLessThanOrEqual(PAGES + 2 + run.redelivered);
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS n, COUNT(DISTINCT product_id) AS products FROM game_price_snapshot",
    ).first();
    expect(rows).toEqual({ n: PAGES * 100, products: PAGES * 100 });
  });
});

it(
  "climbs one step for each later failure, however many reads overlap",
  { timeout: 120_000 },
  async () => {
    const run = await simulate({
      failure: during(SWEEP + 90 * SECOND, Infinity),
      failureTakes: 6_000,
      until: SWEEP + 90 * MINUTE,
      // Two pages arrive again just after each back-off, next to the first held page.
      onBlock: ({ until }, queue, acked) =>
        acked
          .filter(isPage)
          .slice(-2)
          .forEach(({ body }, index) =>
            queue.push({ body, at: until + (1 + 2 * index) * SECOND, attempts: 2 }),
          ),
    });
    expect(
      run.blocks.map(({ consecutive, at, until }) => [consecutive, (until - at) / MINUTE]),
    ).toEqual([
      [1, 15],
      [2, 60],
      [3, 360],
    ]);
    for (const [index, { until }] of run.blocks.slice(0, 2).entries()) {
      const retried = refusedReads(run).filter(
        ({ held, startedAt }) =>
          !held && startedAt >= until && startedAt < run.blocks[index + 1].until,
      );
      expect(retried).toHaveLength(2);
      expectOverlap(retried);
      expect(run.blocks[index + 1].at).toBe(retried[0].answeredAt);
    }
    expect(new Set(run.holds.map(({ key }) => key)).size).toBe(run.holds.length);
    expect(run.queue.filter(({ body }) => body.held)).toEqual([]);
  },
);

it(
  "leaves held pages to the next sweep, once, when a later failure starts a new back-off",
  { timeout: 120_000 },
  async () => {
    const run = await simulate({
      failure: during(SWEEP + 90 * SECOND, SWEEP + 18 * MINUTE),
      failureTakes: 6_000,
      until: NEXT_SWEEP + 10 * MINUTE,
      // Every held copy arrives after an ordinary read has met the store again.
      heldLate: () => MINUTE,
      onBlock: ({ consecutive, until }, queue, acked) => {
        const page = acked.find(isPage);
        if (consecutive === 1 && page)
          queue.push({ body: page.body, at: until + SECOND, attempts: 2 });
      },
    });
    expect(run.blocks.map(({ consecutive }) => consecutive)).toEqual([1, 2]);
    expect(run.holds.length).toBeGreaterThan(20);
    expect(new Set(run.holds.map(({ key }) => key)).size).toBe(run.holds.length);
    expect(
      run.reads.filter(
        ({ startedAt }) => startedAt > run.blocks[1].at && startedAt < NOON + 6 * HOUR_MS,
      ),
    ).toEqual([]);
    expect(run.reads.find(({ startedAt }) => startedAt >= NEXT_SWEEP)?.startedAt).toBe(NEXT_SWEEP);
    expect(pagesRead(run)).toEqual(ALL_KEYS);
  },
);

describe("the failure contract of #389 with two consumers", () => {
  const delivery = (page: number, at: number): Delivery => ({
    body: {
      kind: "price.listing",
      store: "gog",
      region: "us",
      sweep: "full",
      sweepAt: SWEEP,
      first: false,
      entry: {
        key: `gog:us:game:${page}`,
        url: `https://catalog.gog.com/v1/catalog?page=${page}`,
      },
    } as PriceListingMessage,
    at,
    attempts: 1,
  });
  const totals = () =>
    env.DB.prepare(
      "SELECT SUM(store_calls) AS calls, SUM(failures) AS failures FROM price_refresh_day WHERE store = 'gog'",
    ).first();
  const stored = () => env.DB.prepare("SELECT COUNT(*) AS n FROM price_current").first("n");
  const throws =
    (error: Error): Answer =>
    () => {
      throw error;
    };

  it.each<[string, Answer]>([
    ["403", status(403)],
    ["429", status(429)],
    ["503", status(503)],
    ["a redirect", () => new Response("", { status: 302, headers: { Location: "/login" } })],
    ["a timeout", throws(new DOMException("The operation timed out", "TimeoutError"))],
    ["a network error", throws(new TypeError("Network connection lost."))],
    ["a page that is not JSON", () => new Response("<html></html>")],
    [
      "a page with under 80% of its products parsed",
      async (url) => {
        const page: { products: { id: string }[] } = await catalogPage(url).json();
        for (const product of page.products.slice(0, 21)) product.id = "broken";
        return Response.json(page);
      },
    ],
  ])("backs off 15 minutes, 1 hour, then 6 hours for %s, without a retry", async (_, answer) => {
    const run = await simulate({
      failure: () => answer,
      failureTakes: 6_000,
      until: SWEEP + 2 * HOUR_MS,
      sweeps: false,
      queue: [delivery(2, SWEEP), delivery(3, SWEEP + SECOND)],
      onBlock: ({ until, consecutive }, queue) => {
        if (consecutive < 3)
          queue.push(
            delivery(2 * consecutive + 2, until),
            delivery(2 * consecutive + 3, until + SECOND),
          );
      },
    });
    expect(run.reads).toHaveLength(6);
    expect(
      run.blocks.map(({ consecutive, at, until }) => [consecutive, (until - at) / MINUTE]),
    ).toEqual([
      [1, 15],
      [2, 60],
      [3, 360],
    ]);
    expect(run.retries).toEqual([]);
    expect(await stored()).toBe(0);
    expect(await totals()).toEqual({ calls: 6, failures: 6 });
    const checks = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM price_check WHERE store = 'gog' AND last_error IS NOT NULL AND last_success_at IS NULL",
    ).first("n");
    expect(checks).toBe(6);
  });

  it("retries a 404 up to three times and does not back off", async () => {
    const run = await simulate({
      failure: () => status(404),
      failureTakes: 6_000,
      until: SWEEP + 2 * HOUR_MS,
      sweeps: false,
      queue: [delivery(2, SWEEP), delivery(3, SWEEP + SECOND)],
    });
    expect(run.reads).toHaveLength(8);
    expect(run.blocks).toEqual([]);
    expect(await getStoreHealth(env.DB, "gog")).toBeNull();
    expect(await stored()).toBe(0);
    expect(await totals()).toEqual({ calls: 8, failures: 8 });
  });
});
