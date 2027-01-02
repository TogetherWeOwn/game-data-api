import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { countD1Usage } from "../src/d1-usage";
import { DAY_MS, HOUR_MS, STALE_AFTER_MS } from "../src/prices/engine";
import { dueListingMessages, refreshListingEntry } from "../src/prices/listing";
import { dispatchListings } from "../src/prices/listing-dispatch";
import { priceHandlers, readCurrentPrices } from "../src/prices/read";
import { runScheduler } from "../src/prices/scheduler";
import type { PriceDetailMessage, PriceListingMessage } from "../src/prices/types";
import { handleQueue } from "../src/queue";
import { gogAdapter } from "../src/stores/gog/adapter";
import { psnAdapter } from "../src/stores/psn/adapter";

const start = Date.parse("2026-12-02T12:00:00Z");
const later = start + 2 * DAY_MS;
const us = { code: "us", currency: "USD" };
const local = {
  ...env,
  REFRESH_QUEUE: { send: async () => {}, sendBatch: async () => {} } as unknown as Queue,
};

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.DB.batch(
    [
      "price_check",
      "retired_listing_check",
      "price_current",
      "game_price_snapshot",
      "listing_dispatch",
      "store_health",
      "store_canary",
      "job_lease",
      "psn_product_grids",
      "psn_product_concepts",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

function first(sweepAt: number): PriceListingMessage {
  return {
    kind: "price.listing",
    store: "gog",
    region: "us",
    entry: gogAdapter.listingPlan(us)[0],
    sweep: "full",
    sweepAt,
    first: true,
  };
}

function catalog(productCount: number, page = 1, amount = "9.99") {
  const offset = (page - 1) * 100;
  const money = { currency: "USD", amount };
  return {
    productCount,
    pages: Math.ceil(productCount / 100),
    products: Array.from({ length: Math.min(100, productCount - offset) }, (_, i) => ({
      id: String(1000 + offset + i),
      price: { finalMoney: money, baseMoney: money },
    })),
  };
}

function read(message: PriceListingMessage, body: unknown, at = message.sweepAt) {
  return refreshListingEntry(
    local,
    message.store === "psn" ? psnAdapter : gogAdapter,
    message,
    async () => (body instanceof Response ? body : Response.json(body)),
    () => at,
  );
}

async function checks() {
  const { results } = await env.DB.prepare(
    "SELECT check_key FROM active_price_check ORDER BY check_key",
  ).all<{ check_key: string }>();
  return results.map((row) => row.check_key);
}

async function threePages() {
  const { next } = await read(first(start), catalog(201));
  expect(next).toHaveLength(2);
  const pages = next.map((entry) => ({ ...first(start), entry, first: false }));
  await read(pages[0], catalog(201, 2));
  await read(pages[1], catalog(201, 3));
  expect(await checks()).toEqual(["gog:us:game:1", "gog:us:game:2", "gog:us:game:3"]);
  return pages;
}

it("retires the tail of a 201 to 1 GOG sweep and keeps delayed pages out of region health", async () => {
  const pages = await threePages();
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, runs, passes, enabled_at) VALUES ('gog', ?1, 6, 6, ?1)",
  )
    .bind(start)
    .run();
  const stale = async (now: number) =>
    (await runScheduler(local, now)).find((summary) => summary.store === "gog")!.staleRegions;
  expect(await stale(later - 1)).toEqual(["us"]);
  await read(first(later), catalog(1));
  expect(await checks()).toEqual(["gog:us:game:1"]);
  expect(await stale(later)).toEqual([]);
  await read(first(start), catalog(201), later + 1);
  await read(pages[0], catalog(201, 2), later + 1);
  await read(pages[1], new Response(null, { status: 503 }), later + 1);
  expect(await checks()).toEqual(["gog:us:game:1"]);
  expect(await stale(later + 2)).toEqual([]);
  for (const table of ["price_current", "game_price_snapshot"]) {
    expect(await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first("n")).toBe(201);
  }
  // The surviving page must still go stale on the usual schedule.
  expect(await stale(later + DAY_MS)).toEqual(["us"]);
});

it("keeps in-range checks at their original age, then admits a newly planned page", async () => {
  const [, third] = await threePages();
  const { next } = await read(first(later), catalog(101));
  expect(next).toHaveLength(1);
  expect(await checks()).toEqual(["gog:us:game:1", "gog:us:game:2"]);
  expect(
    await env.DB.prepare(
      "SELECT last_success_at FROM price_check WHERE check_key = 'gog:us:game:2'",
    ).first("last_success_at"),
  ).toBe(start);
  const expanded = first(later + 1);
  const plan = await read(expanded, catalog(201));
  expect(plan.next).toHaveLength(2);
  await read(first(later), catalog(1), later + 2);
  await read(third, catalog(201, 3), later + 3);
  expect(await checks()).toEqual(["gog:us:game:1", "gog:us:game:2"]);
  await read({ ...expanded, entry: plan.next[1], first: false }, catalog(201, 3), later + 4);
  expect(await checks()).toEqual(["gog:us:game:1", "gog:us:game:2", "gog:us:game:3"]);
});

it("checks the range at commit even if the old page was already being read", async () => {
  const { next } = await read(first(start), catalog(201));
  const page = { ...first(start), entry: next[0], first: false };
  await refreshListingEntry(
    local,
    gogAdapter,
    page,
    async () => {
      await read(first(later), catalog(1));
      return Response.json(catalog(201, 2));
    },
    () => later + 1,
  );
  expect(await checks()).toEqual(["gog:us:game:1"]);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM price_current").first("n")).toBe(100);
});

it("does not retire checks when the first-page write loses to a newer observation or a closed gate", async () => {
  await threePages();
  const original = await checks();
  await read(first(start), catalog(1), start - 1);
  expect(await checks()).toEqual(original);
  await expect(
    refreshListingEntry(
      local,
      gogAdapter,
      first(later),
      async () => Response.json(catalog(1)),
      () => later,
      { requireOpenGate: true },
    ),
  ).rejects.toThrow(/canary/i);
  expect(await checks()).toEqual(original);
});

it("requires a complete, successful first page before retiring checks", async () => {
  const [second] = await threePages();
  const original = await checks();
  await read({ ...second, sweepAt: later }, catalog(101, 2));
  expect(await checks()).toEqual(original);
  await expect(read(first(later + 1), { ...catalog(1), productCount: 2 })).rejects.toThrow(
    "short_page",
  );
  await expect(read(first(later + 2), { ...catalog(1), productCount: -1 })).rejects.toThrow(
    "unexpected shape",
  );
  expect(await checks()).toEqual(original);
  // One rejection in five still clears the normal 80% acceptance threshold.
  const partial = catalog(5);
  partial.products[0].id = "invalid";
  expect(await read(first(later + 3), partial)).toMatchObject({ rejected: 1, productsChecked: 5 });
  expect(await checks()).toEqual(original);
  expect(await read(first(later + 4), new Response(null, { status: 503 }))).toMatchObject({
    result: "blocked",
  });
  expect(await checks()).toEqual(original);
});

function seedStatement(store: string, region: string, key: string) {
  return env.DB.prepare(
    "INSERT INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES (?1, ?2, ?3, ?4, ?4)",
  ).bind(store, region, key, start);
}

async function seed(store: string, region: string, key: string) {
  await seedStatement(store, region, key).run();
}

it("retires only canonical pages in the confirmed store, region and partition, including legacy checks", async () => {
  await seed("gog", "us", "gog:us:game:10");
  await seed("gog", "us", "gog:us:dlc:10");
  await seed("gog", "us", "gog:us:game:10:extra");
  await seed("gog", "gb", "gog:us:game:10");
  await seed("other", "us", "gog:us:game:10");
  await read(first(later), catalog(0));
  const rows = await env.DB.prepare(
    "SELECT store, region, check_key FROM active_price_check ORDER BY store, region, check_key",
  ).raw();
  expect(rows).toEqual([
    ["gog", "gb", "gog:us:game:10"],
    ["gog", "us", "gog:us:dlc:10"],
    ["gog", "us", "gog:us:game:1"],
    ["gog", "us", "gog:us:game:10:extra"],
    ["other", "us", "gog:us:game:10"],
  ]);
});

function grid(totalCount: number, offset = 0, size = 100, price = "$9.99") {
  const products = Array.from({ length: Math.min(size, totalCount - offset) }, (_, i) => ({
    id: `UP0000-CUSA00000_00-${String(offset + i).padStart(16, "0")}`,
    name: "Synthetic",
    price: { basePrice: price, discountedPrice: price, upsellServiceBranding: ["NONE"] },
  }));
  const pageInfo = { offset, size, totalCount, isLast: offset + size >= totalCount };
  return { data: { categoryGridRetrieve: { pageInfo, products } } };
}

async function interruptedQueue(store: string, ...acceptedBeforeFailure: number[]) {
  await env.DB.prepare("INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES (?, ?, ?)")
    .bind(store, start, start)
    .run();
  const sent: PriceListingMessage[] = [];
  const queue = {
    send: async () => {},
    sendBatch: async (batch: MessageSendRequest<PriceListingMessage | PriceDetailMessage>[]) => {
      const pages = batch.map(({ body }) => body).filter((page) => page.kind === "price.listing");
      if (!pages.length) return;
      const limit = acceptedBeforeFailure.shift();
      sent.push(...pages.slice(0, limit));
      if (limit !== undefined) throw new Error("interrupted listing send");
    },
  };
  const runtime = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
  const deliver = async (
    body: PriceListingMessage,
    response: unknown,
    at: number,
    attempts = 1,
  ) => {
    const actions: string[] = [];
    const ack = () => actions.push("ack");
    const retry = () => actions.push("retry");
    await handleQueue(
      { messages: [{ body, attempts, ack, retry }] } as unknown as MessageBatch<unknown>,
      runtime,
      {
        now: () => at,
        fetcher: async () => {
          throw new Error("unexpected fetch");
        },
        fetchEntry: async () => Response.json(response),
      },
    );
    return actions;
  };
  return { runtime, deliver, sent };
}

it("retires direct PSN grid offsets only for the matching category and sort", async () => {
  const [, other, desc, asc] = psnAdapter.listingPlan(us);
  const message = { ...first(start), store: "psn", entry: desc };
  const { next } = await read(message, grid(201));
  expect(next).toHaveLength(2);
  const pages = next.map((entry) => ({ ...message, first: false, entry }));
  await read(pages[0], grid(201, 100));
  await read(pages[1], grid(201, 200));
  const keep = [
    asc.key.replace(":0:", ":200:"),
    other.key.replace(/:0$/, ":200"),
    "psn:product:US:200",
  ];
  for (const key of keep) await seed("psn", "us", key);
  const shrink = { ...message, sweepAt: later };
  const partial = grid(101);
  partial.data.categoryGridRetrieve.products.pop();
  await read(shrink, partial);
  expect(await checks()).toContain(next[1].key);
  const malformed = grid(1);
  malformed.data.categoryGridRetrieve.pageInfo.isLast = false;
  await read(shrink, malformed, later + 1);
  expect(await checks()).toContain(next[1].key);
  await read({ ...shrink, sweepAt: later + 2 }, grid(101));
  await read(pages[1], grid(201, 200), later + 3);
  expect(await checks()).toEqual([...keep, desc.key, next[0].key].sort());
  await read({ ...shrink, sweepAt: later + 4 }, grid(100));
  expect(await checks()).toEqual([...keep, desc.key].sort());
});

it("keeps the original confirmation and expiry of a quote on a retired page", async () => {
  const now = Date.now();
  const changed = now - 4 * DAY_MS;
  const confirmed = now - HOUR_MS;
  const { next } = await read(first(changed), catalog(101));
  const child = { ...first(changed), first: false, entry: next[0] };
  await read(child, catalog(101, 2));
  await read(first(confirmed), catalog(101));
  expect(await read({ ...child, sweepAt: confirmed }, catalog(101, 2))).toMatchObject({
    changes: 0,
    priceRowsWritten: 0,
  });
  const quote = async (at: number) =>
    (await readCurrentPrices(local, gogAdapter, ["1100"], ["us"], at)).get("1100")![0];
  const before = await quote(now);
  expect(before).toMatchObject({ status: "priced", checkedAt: new Date(confirmed).toISOString() });
  await read(first(now), catalog(1));
  expect(await checks()).toEqual([first(now).entry.key]);
  expect(await quote(now)).toEqual(before);
  // A reintroduced page that only failed has no newer confirmation to archive.
  await read(first(now + 1), catalog(101));
  await expect(read({ ...child, sweepAt: now + 1 }, {})).rejects.toThrow("unexpected shape");
  await read(first(now + 2), catalog(1));
  expect(await quote(now + 2)).toMatchObject({ status: "priced", checkedAt: before.checkedAt });
  expect(await quote(confirmed + STALE_AFTER_MS + 1)).toMatchObject({
    status: "stale",
    price: null,
  });
  const url = new URL("https://game-data-api.test/v1/prices/gog?region=us&after=1099");
  const response = await priceHandlers.list({
    request: new Request(url),
    env: local,
    ctx: {} as ExecutionContext,
    url,
    params: { store: "gog" },
    requestId: "test",
  });
  expect(await response.json()).toMatchObject({
    items: [{ productId: "1100", status: "priced", checkedAt: before.checkedAt }],
  });
});

for (const store of ["gog", "psn"]) {
  const message = (at: number) =>
    store === "gog" ? first(at) : { ...first(at), store, entry: psnAdapter.listingPlan(us)[2] };
  const body = (total: number, index = 0) =>
    store === "gog" ? catalog(total, index + 1) : grid(total, index * 100);

  const source = store === "gog" ? gogAdapter : psnAdapter;
  // Before 0079 the same price batch ran without a listing range guard.
  const legacy = { ...source, listingPage: undefined };

  it(`keeps the ${store} check that guards a delayed legacy price after retirement`, async () => {
    const { next } = await read(message(start), body(101));
    const child = { ...message(start), entry: next[0], first: false };
    await read(child, body(101, 1));
    const id = store === "gog" ? "1100" : grid(101, 100).data.categoryGridRetrieve.products[0].id;
    const cheap = store === "gog" ? catalog(101, 2, "2.99") : grid(101, 100, 100, "$2.99");
    const confirmed = start + 100;
    let paused = false;
    const db = {
      prepare: (sql: string) => env.DB.prepare(sql),
      async batch(statements: D1PreparedStatement[]) {
        if (!paused) {
          paused = true;
          await read(message(confirmed), body(101));
          const again = await read({ ...child, sweepAt: confirmed }, body(101, 1));
          expect(again.priceRowsWritten).toBe(0);
          await read(message(start + 110), body(1));
        }
        return env.DB.batch(statements);
      },
    } as D1Database;
    const delayed = await refreshListingEntry(
      { ...local, DB: db },
      legacy,
      child,
      async () => Response.json(cheap),
      () => start + 50,
    );
    expect(paused).toBe(true);
    // Keeping the retired check lets late-reading placement record the historical dip
    // without overwriting the newer $9.99 current price or reopening the retired check.
    expect(delayed.changes).toBe(2);
    expect(await checks()).toEqual([message(start).entry.key]);
    expect(
      await env.DB.prepare("SELECT last_success_at FROM price_check WHERE check_key = ?")
        .bind(child.entry.key)
        .first("last_success_at"),
    ).toBe(confirmed);
    expect(
      await env.DB.prepare(
        "SELECT final_minor, observed_at FROM game_price_snapshot WHERE product_id = ? ORDER BY observed_at",
      )
        .bind(id)
        .raw(),
    ).toEqual([
      [999, start],
      [299, start + 50],
      [999, confirmed],
    ]);
    const quote = async (now: number) =>
      (await readCurrentPrices(local, source, [id], ["us"], now)).get(id)![0];
    expect(await quote(start + 120)).toMatchObject({
      status: "priced",
      price: { finalMinor: 999 },
      checkedAt: new Date(confirmed).toISOString(),
      changedAt: new Date(confirmed).toISOString(),
      lows: { allTime: { finalMinor: 299 } },
    });
    expect(await quote(confirmed + STALE_AFTER_MS + 1)).toMatchObject({
      status: "stale",
      price: null,
    });
    // Even a later legacy read cannot by itself reopen the range for health.
    await refreshListingEntry(
      local,
      legacy,
      child,
      async () => Response.json(body(101, 1)),
      () => start + 130,
    );
    expect(await checks()).toEqual([message(start).entry.key]);
  });

  it(`keeps an unseen ${store} rollback page out of health under an unchanged plan`, async () => {
    const { next } = await read(message(start), body(101));
    expect(next).toHaveLength(1);
    const child = { ...message(start), entry: next[0], first: false };
    const childRow = () =>
      env.DB.prepare(
        "SELECT last_success_at FROM price_check WHERE store = ? AND region = ? AND check_key = ?",
      )
        .bind(store, "us", child.entry.key)
        .first();
    const compact = body(1);
    const rollback = await refreshListingEntry(
      local,
      legacy,
      child,
      async () => {
        await read(message(start + 1), compact);
        expect(await childRow()).toBeNull();
        return Response.json(body(101, 1));
      },
      () => start + 2,
    );
    expect(rollback.storeCalls).toBe(1);
    expect(await childRow()).toEqual({ last_success_at: start + 2 });

    const active = [await checks()];
    for (const at of [start + 3, start + 4]) {
      expect(await read(message(at), compact)).toMatchObject({ storeCalls: 1, next: [] });
      active.push(await checks());
    }
    const parentKey = message(start).entry.key;
    expect(active).toEqual([[parentKey], [parentKey], [parentKey]]);

    const reopened = message(start + 5);
    const expansion = await read(reopened, body(101));
    expect(expansion.next.map(({ key }) => key)).toEqual([child.entry.key]);
    await read({ ...child, sweepAt: reopened.sweepAt }, body(101, 1), start + 6);
    expect(await checks()).toEqual([parentKey, child.entry.key].sort());
  });

  it(`admits the ${store} child of a legacy expansion and retires it again`, async () => {
    const { next } = await read(message(start), body(101));
    const child = { ...message(start), entry: next[0], first: false };
    await read(child, body(101, 1));
    await read(message(start + 1), body(1));
    const expanded = message(start + 2);
    await refreshListingEntry(
      local,
      legacy,
      expanded,
      async () => Response.json(body(101)),
      () => start + 3,
    );
    await read(child, body(101, 1), start + 4);
    expect(await checks()).toEqual([expanded.entry.key]);
    await read({ ...child, sweepAt: expanded.sweepAt }, body(101, 1), start + 5);
    expect(await checks()).toContain(child.entry.key);
    await read(message(start + 6), body(1));
    expect(await checks()).toEqual([expanded.entry.key]);
  });

  it(`recovers an interrupted 0079 ${store} expansion over an older exact plan`, async () => {
    await read(message(start), body(1));
    const expanded = message(start + 1);
    const interrupt = async () => {
      throw new Error("interrupted");
    };
    await expect(
      refreshListingEntry(
        { ...local, REFRESH_QUEUE: { send: interrupt, sendBatch: interrupt } as unknown as Queue },
        legacy,
        expanded,
        async () => Response.json(body(101)),
        () => start + 2,
      ),
    ).rejects.toThrow("interrupted");
    // 0079 writes the numeric range but knows nothing about listing_children.
    await env.DB.prepare(
      "UPDATE price_check SET listing_sweep_at = ?, listing_last = ? WHERE check_key = ?",
    )
      .bind(expanded.sweepAt, store === "gog" ? 2 : 100, expanded.entry.key)
      .run();
    const dispatch = () =>
      env.DB.prepare("SELECT sent_at FROM listing_dispatch WHERE created_at = ?")
        .bind(start + 2)
        .first();
    expect(await dispatch()).toEqual({ sent_at: null });
    const { next } = await read(expanded, body(101), start + 3);
    expect(next).toHaveLength(1);
    expect(await dispatch()).toEqual({ sent_at: start + 3 });
    expect((await read(expanded, body(101), start + 4)).next).toEqual([]);
    const child = { ...expanded, entry: next[0], first: false };
    expect((await read(child, body(101, 1), start + 5)).changes).toBe(1);
  });

  function partialExpansion() {
    const partial = body(202);
    const products =
      "data" in partial ? partial.data.categoryGridRetrieve.products : partial.products;
    products[0].id = "invalid";
    return partial;
  }

  it(`keeps a retired ${store} page outside a partial expansion after a legacy read`, async () => {
    const { next } = await read(message(start), body(301));
    const child = { ...message(start), entry: next[2], first: false };
    await read(child, body(301, 3));
    await read(message(start + 1), body(1));
    await refreshListingEntry(
      local,
      legacy,
      child,
      async () => Response.json(body(301, 3)),
      () => start + 2,
    );
    expect(await checks()).toEqual([message(start).entry.key]);
    const expansion = await read(message(later), partialExpansion());
    expect(expansion.next).toHaveLength(2);
    expect(await checks()).toEqual([message(start).entry.key]);
  });

  it(`admits both ${store} children after a partial 1 to 202 expansion`, async () => {
    await read(message(start), body(1));
    const { next, rejected } = await read(message(later), partialExpansion());
    expect(rejected).toBe(1);
    expect(next).toHaveLength(2);
    for (const [i, entry] of next.entries()) {
      const child = await read(
        { ...message(later), entry, first: false },
        body(202, i + 1),
        later + i + 1,
      );
      expect(child.changes).toBe(i === 0 ? 100 : 2);
    }
    expect(await checks()).toEqual([message(later).entry.key, ...next.map((p) => p.key)].sort());
    expect(await env.DB.prepare("SELECT count(*) AS n FROM price_current").first("n")).toBe(202);
  });

  it.each([302, 1])(
    `recovers the interrupted ${store} plan on retry with total %i`,
    async (total) => {
      const { runtime, deliver, sent } = await interruptedQueue(store, 0);
      const parent = message(later);
      expect(await deliver(message(start), body(1), start)).toEqual(["ack"]);
      expect(await deliver(parent, partialExpansion(), later)).toEqual(["retry"]);
      const plan = () =>
        env.DB.prepare(
          "SELECT listing_sweep_at, listing_children, listing_last, last_success_at, confirmed FROM price_check WHERE check_key = ?",
        )
          .bind(parent.entry.key)
          .first<{ listing_children: string }>();
      const accepted = await plan();
      expect(accepted).toMatchObject({
        listing_sweep_at: later,
        listing_last: null,
        last_success_at: later,
      });
      const children = JSON.parse(accepted!.listing_children) as string[];
      expect(children).toHaveLength(2);
      const pending = () =>
        env.DB.prepare(
          "SELECT count(*) AS n FROM listing_dispatch WHERE name GLOB 'listing:*' AND sent_at IS NULL",
        ).first("n");
      expect(await pending()).toBe(1);
      // This product must not leak into prices or PSN details from the losing reply.
      const conflict = body(total);
      if ("data" in conflict)
        conflict.data.categoryGridRetrieve.products[0].id = "UP0000-CUSA00000_00-9999999999999999";
      else conflict.products[0].id = "9999";
      expect(await deliver(parent, conflict, later + 1, 2)).toEqual(["ack"]);
      let dispatched = 0;
      for (let minute = 1; minute <= 7; minute++) {
        dispatched += (await dispatchListings(runtime, later + minute * 60_000)).sent;
      }
      expect(await plan()).toEqual(accepted);
      expect({ pages: sent.map((p) => p.entry.key), pending: await pending() }).toEqual({
        pages: children,
        pending: 0,
      });
      // Only the original PSN detail reads need the paced dispatcher.
      expect(dispatched).toBe(store === "psn" ? 100 : 0);
      expect(await deliver(parent, conflict, later + HOUR_MS, 3)).toEqual(["ack"]);
      expect(sent).toHaveLength(2);
      for (const [i, child] of sent.entries()) {
        expect(child).toMatchObject({ store, sweepAt: later, first: false });
        expect(await deliver(child, body(202, i + 1), later + HOUR_MS + i + 1)).toEqual(["ack"]);
      }
      expect(await checks()).toEqual([parent.entry.key, ...children].sort());
      expect(await env.DB.prepare("SELECT count(*) AS n FROM price_current").first("n")).toBe(202);
    },
  );

  it(`replays a partial ${store} send after another failure and tolerates duplicate delivery`, async () => {
    const { deliver, sent } = await interruptedQueue(store, 1, 0);
    const parent = message(later);
    expect(await deliver(message(start), body(1), start)).toEqual(["ack"]);
    expect(await deliver(parent, partialExpansion(), later)).toEqual(["retry"]);
    expect(sent).toHaveLength(1);
    expect(await deliver(sent[0], body(202, 1), later + 1)).toEqual(["ack"]);
    expect(await deliver(parent, body(302), later + 2, 2)).toEqual(["retry"]);
    expect(await deliver(parent, body(1), later + 3, 3)).toEqual(["ack"]);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(await deliver(sent[1], body(202, 1), later + 4)).toEqual(["ack"]);
    expect(await deliver(sent[2], body(202, 2), later + 5)).toEqual(["ack"]);
    expect(await checks()).toHaveLength(3);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM game_price_snapshot").first("n")).toBe(
      202,
    );
  });

  it(`distinguishes duplicate ${store} sends from a repeated first page`, async () => {
    const { deliver, sent } = await interruptedQueue(store, 2);
    const parent = message(start);
    expect(await deliver(parent, body(202), start)).toEqual(["retry"]);
    expect(sent).toHaveLength(2);
    expect(await deliver(parent, body(1), start + 1, 2)).toEqual(["ack"]);
    expect(sent.slice(2)).toEqual(sent.slice(0, 2));
    const last = sent[1];
    expect(await deliver(last, body(202), start + 2)).toEqual([store === "gog" ? "retry" : "ack"]);
    expect(
      await env.DB.prepare(
        "SELECT last_error, last_success_at FROM price_check WHERE check_key = ?",
      )
        .bind(last.entry.key)
        .first(),
    ).toEqual({
      last_error: store === "gog" ? "gog catalog: short_page" : "broken_psn_page_info",
      last_success_at: null,
    });
    expect(await deliver(sent[3], body(202, 2), start + 3)).toEqual(["ack"]);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM price_current").first("n")).toBe(102);
  });

  it(`keeps an interrupted ${store} sweep obsolete through shrink and re-expansion`, async () => {
    const { deliver, sent } = await interruptedQueue(store, 1);
    expect(await deliver(message(start), partialExpansion(), start)).toEqual(["retry"]);
    const [old] = sent;
    expect(await deliver(old, body(202, 1), start + 1)).toEqual(["ack"]);
    expect(await deliver(message(later), body(1), later)).toEqual(["ack"]);
    expect(await checks()).toEqual([message(later).entry.key]);
    expect(await deliver(message(later + 1), body(202), later + 1)).toEqual(["ack"]);
    expect(await deliver(message(start), body(302), later + 2, 2)).toEqual(["ack"]);
    expect(sent).toHaveLength(3);
    expect(sent[1].entry.key).toBe(old.entry.key);
    expect(await deliver(old, body(202, 1), later + 3)).toEqual(["ack"]);
    expect(await checks()).toEqual([message(later).entry.key]);
    expect(await deliver(sent[1], body(202, 1), later + 4)).toEqual(["ack"]);
    expect(await checks()).toEqual([message(later).entry.key, old.entry.key].sort());
  });

  it(`bounds additional D1 rows on unchanged ${store} first and child pages`, async () => {
    const total = 10_000;
    const { next } = await read(message(start), body(total));
    expect(next).toHaveLength(99);
    await read({ ...message(start), entry: next[0], first: false }, body(total, 1));
    await env.DB.batch(next.slice(1).map(({ key }) => seedStatement(store, "us", key)));
    const measure = async (at: number, guarded: boolean) => {
      const adapter = guarded ? source : { ...source, listingPage: undefined };
      const costs = [];
      for (const [i, job] of [
        message(at),
        { ...message(at), entry: next[0], first: false },
      ].entries()) {
        const counter = countD1Usage(env.DB);
        const result = await refreshListingEntry(
          { ...local, DB: counter.db },
          adapter,
          job,
          async () => Response.json(body(total, i)),
          () => at,
        );
        expect(result).toMatchObject({ changes: 0, priceRowsWritten: 0 });
        costs.push(counter.usage());
      }
      return costs;
    };
    // Warm up previous_read trace so both measurements compare steady-state unchanged sweeps.
    await measure(start + 1, false);
    const baseline = await measure(start + 2, false);
    const guarded = await measure(start + 3, true);
    console.log({ baseline, guarded });
    for (const [i, cost] of guarded.entries()) {
      expect(cost.d1_rows_written - baseline[i].d1_rows_written).toBeLessThanOrEqual(i ? 0 : 1);
      expect(cost.d1_rows_read - baseline[i].d1_rows_read).toBeLessThanOrEqual(i ? 1 : 4);
    }
  });
}

it("orders plans by sweep even if the older sweep answers later and commits first", async () => {
  await read(first(start), catalog(1), later + 1);
  const { next } = await read(first(later), catalog(201), later);
  expect(next).toHaveLength(2);
  await read({ ...first(later), first: false, entry: next[1] }, catalog(201, 3), later + 2);
  expect(await checks()).toEqual([first(later).entry.key, next[1].key]);
  expect(
    await env.DB.prepare("SELECT last_success_at FROM price_check WHERE check_key = ?")
      .bind(first(later).entry.key)
      .first("last_success_at"),
  ).toBe(later + 1);
});

it("keeps a partial expansion authoritative when an older shrink finishes last", async () => {
  const [second, third] = await threePages();
  const partial = catalog(202);
  partial.products[0].id = "invalid";
  await refreshListingEntry(
    local,
    gogAdapter,
    first(start + 1),
    async () => {
      await read(first(later), partial);
      return Response.json(catalog(1));
    },
    () => later + 1,
  );
  expect(await checks()).toEqual([first(later).entry.key, second.entry.key, third.entry.key]);
  const child = await read({ ...third, sweepAt: later }, catalog(202, 3), later + 2);
  expect(child.changes).toBe(1);
});

it("does not let a later reply reopen the same sweep or dispatch its obsolete children", async () => {
  const [second] = await threePages();
  await read(first(later), catalog(1));
  const duplicate = await read(first(later), catalog(201), later + 1);
  await read({ ...second, sweepAt: later }, catalog(201, 2), later + 2);
  expect(await checks()).toEqual([first(later).entry.key]);
  expect(duplicate.next).toEqual([]);
});

it("keeps the newer PSN boundary when delayed replies plan identical offsets", async () => {
  const parent = { ...first(start), store: "psn", entry: psnAdapter.listingPlan(us)[2] };
  await read(parent, grid(199), start + 2);
  await read(parent, grid(101), start + 1);
  expect(
    await env.DB.prepare("SELECT listing_last FROM price_check WHERE check_key = ?")
      .bind(parent.entry.key)
      .first("listing_last"),
  ).toBe(198);
});

it("retires PSN offsets outside the actual plan when the page size doubles", async () => {
  const message = { ...first(start), store: "psn", entry: psnAdapter.listingPlan(us)[2] };
  const { next } = await read(message, grid(401));
  expect(next).toHaveLength(4);
  for (const entry of next) await seed("psn", "us", entry.key);
  const shrink = { ...message, sweepAt: later };
  const plan = await read(shrink, grid(301, 0, 200));
  expect(plan.next.map((p) => p.key)).toEqual([next[1].key]);
  await read({ ...shrink, first: false, entry: next[0] }, grid(401, 100), later + 1);
  await read(
    { ...shrink, first: false, entry: next[2] },
    new Response(null, { status: 503 }),
    later + 2,
  );
  expect(await checks()).toEqual([message.entry.key, next[1].key]);
});

it("does not retire PSN checks on five products with only four distinct IDs", async () => {
  const message = { ...first(start), store: "psn", entry: psnAdapter.listingPlan(us)[2] };
  const { next } = await read(message, grid(101));
  await seed("psn", "us", next[0].key);
  const duplicate = grid(5);
  const products = duplicate.data.categoryGridRetrieve.products;
  products[4].id = products[0].id;
  await read({ ...message, sweepAt: later }, duplicate);
  expect(await checks()).toContain(next[0].key);
});

it("rolls back the dispatch, prices and retirement when the plan write fails", async () => {
  const [, third] = await threePages();
  const before = await checks();
  await env.DB.prepare(`CREATE TRIGGER fail_retire AFTER UPDATE OF listing_sweep_at ON price_check
    WHEN NEW.check_key = 'gog:us:game:1' BEGIN SELECT RAISE(ABORT, 'failed retirement'); END`).run();
  try {
    const changed = catalog(101);
    changed.products[0].id = "5555";
    await expect(read(first(later), changed)).rejects.toThrow("failed retirement");
  } finally {
    await env.DB.prepare("DROP TRIGGER fail_retire").run();
  }
  expect(await checks()).toEqual(before);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM retired_listing_check").first("n")).toBe(
    0,
  );
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM listing_dispatch WHERE created_at = ?")
      .bind(later)
      .first("n"),
  ).toBe(0);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM price_current").first("n")).toBe(201);
  await read(third, catalog(201, 3), later + 1);
  expect(
    await env.DB.prepare("SELECT last_success_at FROM price_check WHERE check_key = ?")
      .bind(third.entry.key)
      .first("last_success_at"),
  ).toBe(later + 1);
});

it("excludes retired_listing_check rows from listing_confirmations while price_check has the page", async () => {
  const { next } = await read(first(start), catalog(101));
  const child = { ...first(start), first: false, entry: next[0] };
  await read(child, catalog(101, 2));
  await read(first(later), catalog(1));
  const rows = () =>
    env.DB.prepare(
      "SELECT check_key, last_success_at, confirmed FROM listing_confirmations WHERE store = 'gog' AND region = 'us' AND check_key = ?",
    )
      .bind(child.entry.key)
      .all<{ check_key: string; last_success_at: number | null; confirmed: string }>();

  // Retired page still lives in price_check and retired_listing_check: view returns it once.
  expect((await rows()).results).toHaveLength(1);
  expect((await rows()).results[0]).toMatchObject({
    check_key: child.entry.key,
    last_success_at: start,
  });

  // Reintroducing the page with new confirmations must still return only the active row.
  await read(first(later + 1), catalog(101));
  const reintroduced = catalog(101, 2);
  reintroduced.products[0].id = "2200";
  await read({ ...child, sweepAt: later + 1 }, reintroduced, later + 2);
  const afterReintroduce = (await rows()).results;
  expect(afterReintroduce).toHaveLength(1);
  expect(afterReintroduce[0].last_success_at).toBe(later + 2);
  expect(JSON.parse(afterReintroduce[0].confirmed)).toEqual({ "2200": later + 2 });

  // If the price_check row is absent, listing_confirmations falls back to retired_listing_check.
  await env.DB.prepare("DELETE FROM price_check WHERE check_key = ?").bind(child.entry.key).run();
  const fallback = (await rows()).results;
  expect(fallback).toHaveLength(1);
  expect(fallback[0].last_success_at).toBe(start);
  expect(JSON.parse(fallback[0].confirmed)).toEqual({ "1100": start });
});

it("does not keep unscheduled generated child pages active in listing_children", async () => {
  const [second, third] = await threePages();
  const legacyGog = { ...gogAdapter, listingPage: undefined };
  // A legacy first-page read dispatches only page 2 for this sweep.
  await refreshListingEntry(
    local,
    legacyGog,
    first(later),
    async () => Response.json(catalog(101)),
    () => later,
  );
  // A retry on the new worker sees 201 products (pages 2 and 3), but listing_dispatch
  // for this sweep was already sent with only page 2, so page 3 is never dispatched.
  const retry = await read(first(later), catalog(201), later + 1);
  expect(retry.next).toEqual([]);
  const stored = await env.DB.prepare(
    "SELECT listing_children FROM price_check WHERE check_key = ?",
  )
    .bind(first(later).entry.key)
    .first<{ listing_children: string }>();
  expect(JSON.parse(stored!.listing_children)).toEqual([second.entry.key]);
  expect(await checks()).toEqual([first(later).entry.key, second.entry.key]);

  // A delayed read for the unscheduled page 3 cannot reopen it.
  await read({ ...third, sweepAt: later }, catalog(201, 3), later + 2);
  expect(await checks()).toEqual([first(later).entry.key, second.entry.key]);
});

it("freezes the accepted PSN listing_last boundary across same-sweep replies with identical child keys", async () => {
  const parent = { ...first(start), store: "psn", entry: psnAdapter.listingPlan(us)[2] };
  const lastBoundary = () =>
    env.DB.prepare("SELECT listing_last FROM price_check WHERE check_key = ?")
      .bind(parent.entry.key)
      .first<number>("listing_last");

  // Same-timestamp reply with same child offset [100] but a different total cannot overwrite listing_last.
  await read(parent, grid(199), start + 1);
  expect(await lastBoundary()).toBe(198);
  await read(parent, grid(101), start + 1);
  expect(await lastBoundary()).toBe(198);

  // Even a later-timestamp reply on the same sweep with the same child offset cannot alter listing_last.
  await read(parent, grid(101), start + 2);
  expect(await lastBoundary()).toBe(198);

  // An earlier in-flight reply that finishes after a newer reply cannot overwrite the newer boundary.
  const nextSweep = { ...parent, sweepAt: later };
  await refreshListingEntry(
    local,
    psnAdapter,
    nextSweep,
    async () => {
      await read(nextSweep, grid(199), later + 2);
      return Response.json(grid(101));
    },
    () => later + 1,
  );
  expect(
    await env.DB.prepare("SELECT listing_last FROM price_check WHERE check_key = ?")
      .bind(parent.entry.key)
      .first<number>("listing_last"),
  ).toBe(198);
});

function psnGridWithUpsell(totalCount: number, upsellIndex = 0, offset = 0, size = 100) {
  const response = grid(totalCount, offset, size);
  const product = response.data.categoryGridRetrieve.products[upsellIndex];
  if (product) {
    product.price = {
      ...product.price,
      upsellServiceBranding: ["PS_PLUS"],
      upsellText: "Save 10% more",
    } as typeof product.price & { upsellText: string };
  }
  return response;
}

it("skips duplicate PSN hot allDeals work when full is due in the same tick and retires vanished hot pages later", async () => {
  const midnight = Date.parse("2026-12-03T00:00:00Z");
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, runs, passes, enabled_at) VALUES ('psn', ?1, 6, 6, ?1)",
  )
    .bind(midnight - DAY_MS)
    .run();

  const dealsKey = psnAdapter.listingPlan(us)[0].key;
  const dueMidnight = await dueListingMessages(local, psnAdapter, midnight);
  const usDealsAtMidnight = dueMidnight.messages.filter(
    (m): m is PriceListingMessage =>
      m.kind === "price.listing" && m.region === "us" && m.entry.key === dealsKey,
  );
  expect(usDealsAtMidnight).toHaveLength(1);
  expect(usDealsAtMidnight[0].sweep).toBe("full");

  // Hot lease is already held for the 3-hour slot, so +1h emits nothing for US deals.
  const dueLaterSameSlot = await dueListingMessages(local, psnAdapter, midnight + HOUR_MS);
  expect(
    dueLaterSameSlot.messages.filter(
      (m): m is PriceListingMessage =>
        m.kind === "price.listing" && m.region === "us" && m.entry.key === dealsKey,
    ),
  ).toEqual([]);

  // Midnight full sweep plans pages 0, 100, 200.
  const fullPlan = await read(usDealsAtMidnight[0], grid(201));
  expect(fullPlan.next).toHaveLength(2);
  for (const [i, entry] of fullPlan.next.entries()) {
    await read({ ...usDealsAtMidnight[0], entry, first: false }, grid(201, (i + 1) * 100));
  }
  expect(await checks()).toEqual([dealsKey, ...fullPlan.next.map((p) => p.key)].sort());

  // Next 3-hour slot (03:00 UTC) queues hot allDeals and still retires vanished pages on shrink.
  const dueHotSlot = await dueListingMessages(local, psnAdapter, midnight + 3 * HOUR_MS);
  const usDealsAtThree = dueHotSlot.messages.filter(
    (m): m is PriceListingMessage =>
      m.kind === "price.listing" && m.region === "us" && m.entry.key === dealsKey,
  );
  expect(usDealsAtThree).toHaveLength(1);
  expect(usDealsAtThree[0].sweep).toBe("hot");
  await read(usDealsAtThree[0], grid(101));
  expect(await checks()).toEqual([dealsKey, fullPlan.next[0].key].sort());
});

it("does not let a same-sweepAt PSN hot commit abort full child pages or PS Plus member checks", async () => {
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, runs, passes, enabled_at) VALUES ('psn', ?1, 6, 6, ?1)",
  )
    .bind(start - DAY_MS)
    .run();
  const deals = psnAdapter.listingPlan(us)[0];
  const upsellProductId = "UP0000-CUSA00000_00-0000000000000000";
  const upsellDetailKey = psnAdapter.detailRequest(upsellProductId, us).key;

  // Seed prior sweep (both pages) so all prices are unchanged and concepts are recently verified;
  // only the PS Plus upsell requires a detail read (which only full emits).
  const prior = { ...first(start - DAY_MS), store: "psn", entry: deals };
  const priorPlan = await read(prior, grid(101));
  await read({ ...prior, entry: priorPlan.next[0], first: false }, grid(101, 100));
  const priorProducts = [
    ...grid(101).data.categoryGridRetrieve.products,
    ...grid(101, 100).data.categoryGridRetrieve.products,
  ];
  await env.DB.batch(
    priorProducts.map((p) =>
      env.DB.prepare(
        "INSERT OR REPLACE INTO psn_product_concepts (product_id, region, concept_id, title_key, observed_at) VALUES (?1, 'us', '', '', ?2)",
      ).bind(p.id, start - HOUR_MS),
    ),
  );
  await env.DB.prepare("DELETE FROM listing_dispatch").run();

  const sentListings: PriceListingMessage[] = [];
  const sentDetails: PriceDetailMessage[] = [];
  const queue = {
    send: async () => {},
    sendBatch: async (batch: MessageSendRequest<PriceListingMessage | PriceDetailMessage>[]) => {
      for (const { body } of batch) {
        if (body.kind === "price.listing") sentListings.push(body);
        if (body.kind === "price.detail") sentDetails.push(body);
      }
    },
  };
  const runtime = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
  const runWithQueue = (message: PriceListingMessage, body: unknown, at: number) =>
    refreshListingEntry(
      runtime,
      psnAdapter,
      message,
      async () => Response.json(body),
      () => at,
    );

  // Case 1: hot commits first (T_hot = start + 2), then full arrives with T_full = start + 1 (< T_hot).
  const hotMsg: PriceListingMessage = {
    kind: "price.listing",
    store: "psn",
    region: "us",
    entry: deals,
    sweep: "hot",
    sweepAt: start,
    first: true,
  };
  const fullMsg: PriceListingMessage = { ...hotMsg, sweep: "full" };

  const hotOutcome = await runWithQueue(hotMsg, psnGridWithUpsell(101), start + 2);
  expect(hotOutcome.next).toHaveLength(1);
  expect(hotOutcome.details).toEqual([]);
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM listing_dispatch WHERE name GLOB 'psn-detail:*'",
    ).first("n"),
  ).toBe(0);

  const fullOutcome = await runWithQueue(fullMsg, psnGridWithUpsell(101), start + 1);
  expect(fullOutcome.next).toHaveLength(1);
  expect(fullOutcome.details.map((d) => d.key)).toEqual([upsellDetailKey]);
  expect(
    sentListings.some(
      (m) => m.sweep === "full" && m.sweepAt === start && m.entry.key === fullOutcome.next[0].key,
    ),
  ).toBe(true);
  expect(
    await env.DB.prepare(
      "SELECT listing_sweep_at, listing_sweep, listing_last FROM price_check WHERE check_key = ?",
    )
      .bind(deals.key)
      .first(),
  ).toEqual({ listing_sweep_at: start, listing_sweep: "full", listing_last: 100 });

  // Staged PS Plus detail dispatches cleanly through dispatchListings.
  expect((await dispatchListings(runtime, start + 60_000)).sent).toBe(1);
  expect(sentDetails.map((d) => d.entry.key)).toEqual([upsellDetailKey]);

  // Full child page commits cleanly under full's accepted plan.
  const fullChild = await runWithQueue(
    { ...fullMsg, entry: fullOutcome.next[0], first: false },
    grid(101, 100),
    start + 3,
  );
  expect(fullChild.storeCalls).toBe(1);
  expect(await checks()).toEqual([deals.key, fullOutcome.next[0].key].sort());

  // Case 2: hot commits first (grid(101), T_hot = later + 2), then full arrives with grid(102) at T_full = later + 3.
  sentListings.length = 0;
  sentDetails.length = 0;
  await env.DB.batch(
    priorProducts.map((p) =>
      env.DB.prepare(
        "UPDATE psn_product_concepts SET observed_at = ?2 WHERE product_id = ?1 AND region = 'us'",
      ).bind(p.id, later - HOUR_MS),
    ),
  );
  const hotLater: PriceListingMessage = { ...hotMsg, sweepAt: later };
  const fullLater: PriceListingMessage = { ...fullMsg, sweepAt: later };

  const hotLaterOutcome = await runWithQueue(hotLater, psnGridWithUpsell(101), later + 2);
  expect(hotLaterOutcome.details).toEqual([]);
  const fullLaterOutcome = await runWithQueue(fullLater, psnGridWithUpsell(102), later + 3);
  expect(fullLaterOutcome.next).toHaveLength(1);
  expect(fullLaterOutcome.details.map((d) => d.key)).toEqual([upsellDetailKey]);
  expect(
    sentListings.some(
      (m) =>
        m.sweep === "full" && m.sweepAt === later && m.entry.key === fullLaterOutcome.next[0].key,
    ),
  ).toBe(true);
  expect(
    await env.DB.prepare(
      "SELECT listing_sweep_at, listing_sweep, listing_last FROM price_check WHERE check_key = ?",
    )
      .bind(deals.key)
      .first(),
  ).toEqual({ listing_sweep_at: later, listing_sweep: "full", listing_last: 101 });
  expect((await dispatchListings(runtime, later + 120_000)).sent).toBe(1);
  expect(sentDetails.map((d) => d.entry.key)).toEqual([upsellDetailKey]);
});

it("does not let a same-sweepAt PSN hot sweep corrupt an already-committed full plan or dispatch", async () => {
  const deals = psnAdapter.listingPlan(us)[0];
  const fullMsg: PriceListingMessage = {
    kind: "price.listing",
    store: "psn",
    region: "us",
    entry: deals,
    sweep: "full",
    sweepAt: start,
    first: true,
  };
  const hotMsg: PriceListingMessage = { ...fullMsg, sweep: "hot" };

  const fullOutcome = await read(fullMsg, psnGridWithUpsell(201), start + 1);
  expect(fullOutcome.next).toHaveLength(2);
  const planSnapshot = () =>
    env.DB.prepare(
      "SELECT listing_sweep_at, listing_sweep, listing_children, listing_last, listing_plan_at FROM price_check WHERE check_key = ?",
    )
      .bind(deals.key)
      .first();
  const dispatchSnapshot = () =>
    env.DB.prepare("SELECT name, payload, sent_at FROM listing_dispatch ORDER BY name").all();
  const beforePlan = await planSnapshot();
  const beforeDispatches = (await dispatchSnapshot()).results;
  expect(beforePlan).toMatchObject({
    listing_sweep_at: start,
    listing_sweep: "full",
    listing_last: 200,
    listing_children: JSON.stringify(fullOutcome.next.map((p) => p.key)),
  });

  // Hot arriving at the same sweepAt (shrinking OR unchanged) must be ignored without touching full's plan/dispatch.
  const hotShrink = await read(hotMsg, grid(101), start + 2);
  expect(hotShrink.next).toEqual([]);
  expect(hotShrink.details).toEqual([]);
  const hotSame = await read(hotMsg, grid(201), start + 3);
  expect(hotSame.next).toEqual([]);
  expect(hotSame.details).toEqual([]);
  expect(await planSnapshot()).toEqual(beforePlan);
  expect((await dispatchSnapshot()).results).toEqual(beforeDispatches);

  // Hot child for the superseded same-sweepAt is rejected; full children commit cleanly.
  await read({ ...hotMsg, entry: fullOutcome.next[0], first: false }, grid(201, 100), start + 4);
  expect(await checks()).toEqual([deals.key]);
  await read({ ...fullMsg, entry: fullOutcome.next[0], first: false }, grid(201, 100), start + 5);
  await read({ ...fullMsg, entry: fullOutcome.next[1], first: false }, grid(201, 200), start + 6);
  expect(await checks()).toEqual([deals.key, ...fullOutcome.next.map((p) => p.key)].sort());

  // A subsequent hot sweep at +3h still retires vanished pages cleanly.
  await read({ ...hotMsg, sweepAt: start + 3 * HOUR_MS }, grid(101), start + 3 * HOUR_MS);
  expect(await checks()).toEqual([deals.key, fullOutcome.next[0].key].sort());
});

it("keeps listing_children in canonical numeric order after a partial-send retry", async () => {
  const parent: PriceListingMessage = {
    kind: "price.listing",
    store: "psn",
    region: "us",
    entry: psnAdapter.listingPlan(us)[2],
    sweep: "full",
    sweepAt: start,
    first: true,
  };
  const sent: string[] = [];
  let calls = 0;
  const queue = {
    send: async () => {},
    sendBatch: async (batch: MessageSendRequest<PriceListingMessage>[]) => {
      // 99 child pages (offsets 100..9900) split across two byte-capped batches;
      // let batch 1 succeed and checkpoint accepted keys, then fail batch 2.
      if (++calls === 2) throw new Error("interrupted second batch");
      sent.push(...batch.map(({ body }) => body.entry.key));
    },
  };
  const runtime = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
  const pageBody = grid(10_000, 0, 100);
  // Pad each follow-up entry header so queueBatches splits the 99 PSN pages at the 200 KB cap.
  const paddedAdapter = {
    ...psnAdapter,
    parseListing(body: string, region: typeof us, entry: PriceListingMessage["entry"]) {
      const parsed = psnAdapter.parseListing(body, region, entry);
      return {
        ...parsed,
        next: parsed.next?.map((child) => ({
          ...child,
          init: {
            ...child.init,
            headers: { ...child.init?.headers, "x-test-pad": "p".repeat(2_500) },
          },
        })),
      };
    },
  };

  await expect(
    refreshListingEntry(
      runtime,
      paddedAdapter,
      parent,
      async () => Response.json(pageBody),
      () => start,
    ),
  ).rejects.toThrow("interrupted second batch");
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.length).toBeLessThan(99);

  const pendingPayload = await env.DB.prepare(
    "SELECT payload FROM listing_dispatch WHERE name GLOB 'listing:psn:*' AND sent_at IS NULL",
  ).first<string>("payload");
  const parsedPending = JSON.parse(pendingPayload!) as {
    accepted?: string[];
    next: { key: string }[];
  };
  expect(parsedPending.accepted).toHaveLength(sent.length);
  expect(parsedPending.next).toHaveLength(99 - sent.length);

  // Retry sends the remaining pages; listing_children must stay in canonical ascending numeric order.
  await refreshListingEntry(
    runtime,
    paddedAdapter,
    parent,
    async () => Response.json(pageBody),
    () => start + 1,
  );
  expect(sent).toHaveLength(99);
  expect(new Set(sent).size).toBe(99);

  const expected = Array.from({ length: 99 }, (_, i) =>
    parent.entry.key.replace(":0:", `:${(i + 1) * 100}:`),
  );
  const stored = await env.DB.prepare(
    "SELECT listing_children FROM price_check WHERE check_key = ?",
  )
    .bind(parent.entry.key)
    .first<string>("listing_children");
  expect(JSON.parse(stored!)).toEqual(expected);

  // A subsequent unchanged sweep matches listing_children verbatim and takes the fast path.
  const followUp = await refreshListingEntry(
    local,
    psnAdapter,
    { ...parent, sweepAt: later },
    async () => Response.json(pageBody),
    () => later,
  );
  expect(followUp.next).toHaveLength(99);
  const afterFollowUp = await env.DB.prepare(
    "SELECT listing_children FROM price_check WHERE check_key = ?",
  )
    .bind(parent.entry.key)
    .first<string>("listing_children");
  expect(JSON.parse(afterFollowUp!)).toEqual(expected);
});
