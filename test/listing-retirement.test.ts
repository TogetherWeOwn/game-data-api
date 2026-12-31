import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { DAY_MS } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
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

async function seed(store: string, region: string, key: string) {
  await env.DB.prepare(
    "INSERT INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES (?1, ?2, ?3, ?4, ?4)",
  )
    .bind(store, region, key, start)
    .run();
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
