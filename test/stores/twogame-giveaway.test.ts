import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { refreshListingEntry } from "../../src/prices/listing";
import type { PriceListingMessage } from "../../src/prices/types";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { twoGameShardEntry } from "../../src/stores/twogame/plan";

const us = { code: "us", currency: "USD" };
const release = "a".repeat(64);
const entry = twoGameShardEntry(us, release, 0);
const giveaway = "ztorm-10045";
const oneCent = "ztorm-10030";
const unconfirmed = "ztorm-87225";
const now = Date.parse("2026-12-03T12:00:00Z");
const from = now / 1000 - 60;
const until = now / 1000 + 600;
const horizon = until + 600;
// No saved 2Game giveaway is available. The synthetic fixture assumes off: "100.000".
const fullDiscount = { from, until, price: "0.00", compareAt: "19.99", off: "100.000" };

function parent(parentId: string, ...segments: object[]) {
  return { parentId, status: "priced", choices: [{ childId: parentId, segments }] };
}

function shard(...parents: ReturnType<typeof parent>[]) {
  return {
    release,
    prices: {
      status: "ok",
      scope: { store: "US", currency: "USD" },
      release: { manifestSha256: release, generatedAt: from, horizonUntil: horizon },
      parents: Object.fromEntries(parents.map((row) => [row.parentId, row])),
    },
  };
}

const parse = (body: ReturnType<typeof shard>, at = now) =>
  twoGameAdapter.parseListing(JSON.stringify(body), us, entry, at);

it.each([
  { off: "100.000", saleEndsAt: horizon * 1000 },
  { off: undefined, saleEndsAt: until * 1000 },
])(
  "ends the giveaway using confirmation in each segment (next off: $off)",
  ({ off, saleEndsAt }) => {
    const body = shard(
      parent(giveaway, fullDiscount, { ...fullDiscount, from: until, until: horizon, off }),
    );
    expect(parse(body)).toEqual({
      twoGameRelease: { shard: 0, manifest: release, generatedAt: from, revision: 0 },
      offers: [
        {
          productId: giveaway,
          status: "priced",
          currency: "USD",
          initialMinor: 1999,
          finalMinor: 0,
          discountPercent: 100,
          saleEndsAt,
        },
      ],
      rejected: [],
    });
    if (off === undefined) {
      expect(parse(body, until * 1000).rejected).toEqual([
        { productId: giveaway, reason: "unconfirmed_free_price" },
      ]);
    }
  },
);

it.each([
  { off: undefined, extra: "100" },
  { off: "99.99999999999999999" },
  { off: "100.00000000000000001" },
  { off: "100\n" },
  { off: "100.000\r\n" },
  { compareAt: "0.00" },
])("refuses a zero without an exact full discount on a paid price (%o)", (fields) => {
  expect(parse(shard(parent(giveaway, { ...fullDiscount, ...fields })))).toEqual({
    twoGameRelease: { shard: 0, manifest: release, generatedAt: from, revision: 0 },
    offers: [],
    rejected: [{ productId: giveaway, reason: "unconfirmed_free_price" }],
  });
});

it.each([
  { price: "0.00", compareAt: "100000000.01", off: "100.000" },
  { price: "0.01", compareAt: "100000000.01", off: undefined },
  { price: "0.00", compareAt: "19.99\n", off: "100.000" },
])("rejects an invalid compareAt (%o)", (fields) => {
  expect(parse(shard(parent(giveaway, { ...fullDiscount, ...fields })))).toEqual({
    twoGameRelease: { shard: 0, manifest: release, generatedAt: from, revision: 0 },
    offers: [],
    rejected: [
      {
        productId: giveaway,
        reason: `unreadable compare-at price ${JSON.stringify(fields.compareAt)}`,
      },
    ],
  });
});

it.each([
  { price: "0.00", off: "100", finalMinor: 0, discountPercent: 100 },
  { price: "0.01", off: undefined, finalMinor: 1, discountPercent: 99 },
])(
  "accepts compareAt at the minor-unit limit (%o)",
  ({ price, off, finalMinor, discountPercent }) => {
    expect(
      parse(shard(parent(giveaway, { ...fullDiscount, price, compareAt: "100000000.00", off }))),
    ).toEqual({
      twoGameRelease: { shard: 0, manifest: release, generatedAt: from, revision: 0 },
      offers: [
        {
          productId: giveaway,
          status: "priced",
          currency: "USD",
          initialMinor: 10_000_000_000,
          finalMinor,
          discountPercent,
          saleEndsAt: until * 1000,
        },
      ],
      rejected: [],
    });
  },
);

it("writes the confirmed giveaway and the paid offer from a mixed shard", async () => {
  const refresh = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };
  const alerts = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };
  const news = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };
  const bindings = {
    ...env,
    REFRESH_QUEUE: refresh as unknown as Queue,
    PRICE_ALERT_QUEUE: alerts as unknown as Queue,
    STEAM_NEWS_QUEUE: news as unknown as Queue,
  };
  await applyD1Migrations(bindings.DB, env.TEST_MIGRATIONS);

  const body = shard(
    parent(giveaway, fullDiscount),
    parent(oneCent, { ...fullDiscount, price: "0.01", off: "99.950" }),
    parent(unconfirmed, { ...fullDiscount, off: undefined }),
  );
  const read = vi.fn(async () => Response.json(body));
  const message: PriceListingMessage = {
    kind: "price.listing",
    store: "2game",
    region: us.code,
    entry,
    sweep: "full",
    sweepAt: now,
    first: false,
  };
  const outcome = await refreshListingEntry(bindings, twoGameAdapter, message, read, () => now);
  const prices = await bindings.DB.batch(
    ["price_current", "game_price_snapshot"].map((table) =>
      bindings.DB.prepare(
        `SELECT product_id, initial_minor, final_minor, discount_percent, sale_ends_at
         FROM ${table} WHERE store = '2game' AND region = 'us' ORDER BY product_id`,
      ),
    ),
  );
  const stored = [
    { product_id: oneCent, initial_minor: 1999, final_minor: 1, discount_percent: 99 },
    { product_id: giveaway, initial_minor: 1999, final_minor: 0, discount_percent: 100 },
  ].map((row) => ({ ...row, sale_ends_at: until * 1000 }));

  expect(read).toHaveBeenCalledExactlyOnceWith(entry, undefined);
  expect.soft(prices.map(({ results }) => results)).toEqual([stored, stored]);
  expect.soft(outcome).toMatchObject({ result: "written", storeCalls: 1, changes: 2, rejected: 1 });
  expect(refresh.send).toHaveBeenCalledExactlyOnceWith(
    { kind: "price.slugs", store: "2game", productIds: [giveaway, oneCent] },
    { contentType: "json" },
  );
});
