import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { STALE_AFTER_MS } from "../../src/prices/engine";
import { refreshListingEntry } from "../../src/prices/listing";
import { twoGameAdapter } from "../../src/stores/twogame/adapter";
import { twoGameShardEntry } from "../../src/stores/twogame/plan";
import shard from "../fixtures/twogame/en-us-shard34.json";
import { call, createAccount, migrate } from "../helpers";

const id = "01aed71a-9b81-4337-88fe-49ff20b0a269";
const paidId = "695ddb1d-aaf8-5526-b6a2-c6e50d892cc5";
const game = "55300000-1000-4000-8000-000000000001";
const [sale, regular] = shard.prices.parents[id].choices[0].segments;
const end = sale.until * 1000;

async function refresh(at: number, release: string, off: string, compareAt = "9.99") {
  vi.setSystemTime(at);
  const book = structuredClone(shard);
  const { from, until } = at < end ? sale : regular;
  book.release = release;
  book.prices.release.manifestSha256 = release;
  book.prices.release.generatedAt = from;
  book.prices.release.horizonUntil = until;
  book.prices.parents[id].choices[0].segments = [
    { from, until, price: "0.00", off, compareAt, extra: "0" },
  ];
  // The replacement books also report zero for a paid sale, still marked 60% off.
  if (at >= end) book.prices.parents[paidId].choices[0].segments[0].price = "0.00";
  const entry = twoGameShardEntry({ code: "us", currency: "USD" }, release, 34);
  return refreshListingEntry(
    env,
    twoGameAdapter,
    {
      kind: "price.listing",
      store: "2game",
      region: "us",
      entry,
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

it("expires the last confirmed 2Game giveaway even when the next books reject the zero", async () => {
  const observed = end - 1;
  vi.useFakeTimers({ toFake: ["Date"], now: observed });
  await migrate();
  const { key } = await createAccount({ plan: "starter" });
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES (?, 'giveaway', 'Giveaway', 'giveaway', 'igdb')`).bind(game),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('2game', ?, ?)",
    ).bind(id, game),
  ]);

  async function get(path: string) {
    const response = await call(path, { key });
    expect(response.status, path).toBe(200);
    return response.json();
  }

  async function checkPrices(at: number) {
    vi.setSystemTime(at);
    const expected = {
      checkedAt: new Date(observed).toISOString(),
      ...(at < end
        ? { status: "priced", price: { initialMinor: 999, finalMinor: 0, discountPercent: 100 } }
        : { status: "stale", price: null }),
    };
    expect.soft(await get(`/v1/prices/2game/${id}?region=us`), `product at ${at}`).toMatchObject({
      prices: [expected],
    });
    const paid =
      at <= observed + STALE_AFTER_MS
        ? { status: "priced", price: { finalMinor: 800 } }
        : { status: "stale", price: null };
    const batch = await get(`/v1/prices/2game?ids=${id},${paidId}&region=us`);
    expect.soft(batch, `batch at ${at}`).toMatchObject({
      items: [
        { productId: id, prices: [expected] },
        { productId: paidId, prices: [paid] },
      ],
    });
    expect.soft(await get(`/v1/games/${game}/prices?region=us`), `game at ${at}`).toMatchObject({
      data: { offers: [{ productId: id, ...expected }] },
    });
  }

  expect(await refresh(observed, "a".repeat(64), "100.000")).toMatchObject({
    result: "written",
    rejected: 0,
  });
  await checkPrices(observed);
  expect(await refresh(end, "b".repeat(64), "99.999")).toMatchObject({ rejected: 2 });
  await checkPrices(end);
  expect(await refresh(end + 1, "c".repeat(64), "100.000", "9,99")).toMatchObject({ rejected: 2 });
  await checkPrices(end + 1);
  await checkPrices(observed + STALE_AFTER_MS);
  await checkPrices(observed + STALE_AFTER_MS + 1);

  for (const table of ["price_current", "game_price_snapshot"]) {
    const { results } = await env.DB.prepare(
      `SELECT final_minor, sale_ends_at FROM ${table} WHERE store = '2game' AND product_id = ? AND region = 'us'`,
    )
      .bind(id)
      .all();
    expect.soft(results, table).toEqual([{ final_minor: 0, sale_ends_at: end }]);
  }
});
