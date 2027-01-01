import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { refreshListingEntry } from "../../src/prices/listing";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { twoGameShardEntry } from "../../src/stores/twogame/plan";
import { call, createAccount } from "../helpers";

const us = { code: "us", currency: "USD" };
const id = "ztorm-10045";
const paid = "ztorm-10030";
const t = Date.parse("2026-12-03T12:00:00Z");
const horizon = (version: number) => t + (version + 1) * 60_000;

// Before release tracking the parser omitted ends coincident with the book horizon.
const legacy = {
  ...twoGameAdapter,
  parseListing(...args: Parameters<typeof twoGameAdapter.parseListing>) {
    const { offers, rejected } = twoGameAdapter.parseListing(...args);
    for (const offer of offers) if (offer.status === "priced") offer.saleEndsAt = undefined;
    return { offers, rejected };
  },
};

async function read(at: number, version: number, price: string, old = false) {
  vi.setSystemTime(at);
  const release = String(version).repeat(64);
  const from = t / 1000 + version - 1;
  const until = horizon(version) / 1000;
  function parent(parentId: string, amount: string) {
    const off = amount === "0.00" ? (version === 2 ? "99.999" : "100.000") : "50";
    return {
      parentId,
      status: "priced",
      choices: [
        { childId: parentId, segments: [{ from, until, price: amount, compareAt: "10.00", off }] },
      ],
    };
  }
  const book = {
    release,
    prices: {
      status: "ok",
      scope: { store: "US", currency: "USD" },
      release: { manifestSha256: release, generatedAt: from, horizonUntil: until },
      parents: { [id]: parent(id, price), [paid]: parent(paid, "5.00") },
    },
  };
  const queue = { async send() {}, async sendBatch() {} } as unknown as Queue;
  return refreshListingEntry(
    { ...env, REFRESH_QUEUE: queue, PRICE_ALERT_QUEUE: queue, STEAM_NEWS_QUEUE: queue },
    old ? legacy : twoGameAdapter,
    {
      kind: "price.listing",
      store: "2game",
      region: "us",
      entry: twoGameShardEntry(us, release, 0),
      sweep: "full",
      sweepAt: at,
      first: false,
    },
    async () => Response.json(book),
    () => at,
  );
}

afterEach(() => {
  vi.useRealTimers();
});

it("retires unbounded legacy giveaways across retries and replacement books", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: t });
  await applyD1Migrations(
    env.DB,
    env.TEST_MIGRATIONS.filter((m) => !m.name.includes("_twogame_")),
  );
  expect(await read(t, 1, "0.00", true)).toMatchObject({ changes: 2 });
  const current = () =>
    env.DB.prepare("SELECT final_minor,sale_ends_at FROM price_current WHERE product_id=?")
      .bind(id)
      .first();
  expect(await current()).toEqual({ final_minor: 0, sale_ends_at: null });
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const { key } = await createAccount({ plan: "internal" });
  let reads = 0;
  async function check(at: number, final: number | null) {
    vi.setSystemTime(at);
    const response = await call(`/v1/prices/2game?ids=${id},${paid}&region=us`, {
      key,
      origin: `https://upgrade-${++reads}.test`,
    });
    expect(response.status).toBe(200);
    expect.soft(await response.json(), String(at)).toMatchObject({
      items: [
        {
          productId: id,
          prices: [
            final === null
              ? { status: "stale", price: null }
              : { status: "priced", price: { finalMinor: final } },
          ],
        },
        { productId: paid, prices: [{ status: "priced", price: { finalMinor: 500 } }] },
      ],
    });
  }
  await check(t + 1, null);
  const list = await call("/v1/prices/2game?region=us&limit=2", { key });
  expect(list.status).toBe(200);
  expect.soft(await list.json()).toMatchObject({
    items: [
      { productId: paid, status: "priced", price: { finalMinor: 500 } },
      { productId: id, status: "stale", price: null },
    ],
  });
  for (const at of [t + 2, t + 3]) expect(await read(at, 1, "0.00")).toMatchObject({ changes: 0 });
  expect(await env.DB.prepare("SELECT * FROM twogame_shard_release").first()).toBeNull();
  const end = horizon(1);
  for (const at of [end - 1, end, end + 1]) await check(at, null);
  for (const at of [end + 2, end + 3]) {
    expect(await read(at, 2, "0.00")).toMatchObject({ rejected: 1 });
    await check(at, null);
  }
  const state = () =>
    env.DB.batch(
      ["price_current", "game_price_snapshot", "price_check", "twogame_shard_release"].map(
        (table) => env.DB.prepare(`SELECT * FROM ${table}`),
      ),
    ).then((rows) => rows.map((row) => row.results));
  const before = await state();
  // Interrupt a replacement after the release claim, then retry the same book.
  await env.DB.prepare(`CREATE TRIGGER interrupt_price BEFORE INSERT ON game_price_snapshot
    BEGIN SELECT RAISE(ABORT, 'interrupted_price'); END`).run();
  await expect(read(end + 4, 3, "5.00")).rejects.toThrow("interrupted_price");
  await env.DB.prepare("DROP TRIGGER interrupt_price").run();
  expect(await env.DB.prepare("SELECT manifest FROM twogame_shard_release").first("manifest")).toBe(
    "2".repeat(64),
  );
  expect(await state()).toEqual(before);
  await check(end + 4, null);
  expect(await read(end + 4, 3, "5.00")).toMatchObject({ changes: 1 });
  await check(end + 4, 500);
  // Legacy workers cannot prove either a newer book or a delayed response.
  async function blocked(at: number, version: number, price: string) {
    const confirmed = await state();
    await expect(read(at, version, price, true)).rejects.toThrow("unversioned_2game_shard");
    expect(await state()).toEqual(confirmed);
  }
  await blocked(end + 5, 4, "3.00");
  await check(end + 6, 500);
  expect(await read(end + 7, 3, "5.00")).toMatchObject({ changes: 0 });
  await blocked(end + 8, 4, "0.00");
  expect(await read(end + 9, 4, "0.00")).toMatchObject({ changes: 1 });
  for (const at of [end + 10, end + 11]) {
    await blocked(at, 3, "5.00");
    await check(at, 0);
  }
  await check(horizon(4) - 1, 0);
  await check(horizon(4), null);
  await check(horizon(4) + 1, null);
});
