import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { countD1Usage } from "../src/d1-usage";
import { DAY_MS, HOUR_MS, STALE_AFTER_MS } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { priceHandlers, readCurrentPrices } from "../src/prices/read";
import { runScheduler } from "../src/prices/scheduler";
import type { PriceListingMessage } from "../src/prices/types";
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

function catalog(productCount: number, page = 1) {
  const offset = (page - 1) * 100;
  const money = { currency: "USD", amount: "9.99" };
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
    "SELECT check_key FROM price_check ORDER BY check_key",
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
    "SELECT store, region, check_key FROM price_check ORDER BY store, region, check_key",
  ).raw();
  expect(rows).toEqual([
    ["gog", "gb", "gog:us:game:10"],
    ["gog", "us", "gog:us:dlc:10"],
    ["gog", "us", "gog:us:game:1"],
    ["gog", "us", "gog:us:game:10:extra"],
    ["other", "us", "gog:us:game:10"],
  ]);
});

function grid(totalCount: number, offset = 0, size = 100) {
  const products = Array.from({ length: Math.min(size, totalCount - offset) }, (_, i) => ({
    id: `UP0000-CUSA00000_00-${String(offset + i).padStart(16, "0")}`,
    name: "Synthetic",
    price: { basePrice: "$9.99", discountedPrice: "$9.99", upsellServiceBranding: ["NONE"] },
  }));
  const pageInfo = { offset, size, totalCount, isLast: offset + size >= totalCount };
  return { data: { categoryGridRetrieve: { pageInfo, products } } };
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

  it(`admits both ${store} children after a partial 1 to 202 expansion`, async () => {
    await read(message(start), body(1));
    const partial = body(202);
    const products =
      "data" in partial ? partial.data.categoryGridRetrieve.products : partial.products;
    products[0].id = "invalid";
    const { next, rejected } = await read(message(later), partial);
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

  it(`bounds additional D1 rows on unchanged ${store} first and child pages`, async () => {
    const total = 10_000;
    const { next } = await read(message(start), body(total));
    expect(next).toHaveLength(99);
    await read({ ...message(start), entry: next[0], first: false }, body(total, 1));
    await env.DB.batch(next.slice(1).map(({ key }) => seedStatement(store, "us", key)));
    const source = store === "gog" ? gogAdapter : psnAdapter;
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
    const baseline = await measure(start + 1, false);
    const guarded = await measure(start + 2, true);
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
