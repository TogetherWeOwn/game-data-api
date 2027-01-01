import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createBenchmarkWorker } from "../scripts/benchmark-sale-end-writes-worker";
import { archiveDay } from "../src/prices/archive";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { applyOffers } from "../src/prices/refresh";
import type { Offer, PricedOffer } from "../src/prices/types";
import { fanaticalAdapter } from "../src/stores/fanatical/adapter";
import { psnAdapter } from "../src/stores/psn/adapter";
import { createAccount } from "./helpers";

const t0 = Date.parse("2026-12-21T06:00:00Z");
const end = t0 + 10 * DAY_MS;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

async function benchmarkWrites(write: (db: D1Database) => Promise<unknown>) {
  const worker = createBenchmarkWorker(async ({ DB }) => {
    await write(DB);
    return {
      changes: 0,
      priceRowsWritten: 0,
      checkRowsWritten: 0,
      changedProductIds: [],
      rejected: [],
    };
  }, archiveDay);
  const response = await worker.fetch!(
    new Request("https://local.test/", {
      method: "POST",
      body: JSON.stringify({ kind: "apply", side: "base", store: "psn" }),
    }) as Request<unknown, IncomingRequestCfProperties>,
    {
      ...env,
      DB_base: env.DB,
      DB_ordered: env.DB,
      DATA_ordered: env.DATA,
      DB_candidate: env.UNMIGRATED_DB,
      DATA_base: env.DATA,
      DATA_candidate: env.DATA,
      PRICE_ALERT_QUEUE: env.PRICE_ALERT_QUEUE!,
    },
    createExecutionContext(),
  );
  return response.json();
}

const update = "UPDATE price_check SET last_error = NULL WHERE check_key = 'bench'";

it("includes standalone D1 writes alongside the batch in the benchmark report", async () => {
  const insert =
    "INSERT INTO price_check (store, region, check_key, checked_at) VALUES ('psn', 'us', 'bench', ?)";
  const returning =
    "UPDATE price_check SET checked_at = ? WHERE check_key = 'bench' RETURNING checked_at";
  const report = await benchmarkWrites(async (db) => {
    await db.batch([db.prepare(insert).bind(t0)]);
    await db.prepare(update).run();
    const { results } = await db.prepare(returning).bind(end).all();
    expect(results).toEqual([{ checked_at: end }]);
  });
  expect(report).toMatchObject({
    statements: [
      { sql: insert, written: 1 },
      { sql: update, written: 1 },
      { sql: returning, written: 1 },
    ],
  });
});

it("counts each first() write once, including a committed write with a missing column", async () => {
  const insert =
    "INSERT INTO price_check (store, region, check_key, checked_at) VALUES ('psn', 'us', 'bench-first', ?) RETURNING checked_at";
  const increment =
    "UPDATE price_check SET checked_at = checked_at + 1 WHERE check_key = 'bench-first' RETURNING checked_at";
  const report = await benchmarkWrites(async (db) => {
    expect(await db.prepare(insert).bind(t0).first()).toEqual({ checked_at: t0 });
    expect(await db.prepare(increment).first("checked_at")).toBe(t0 + 1);
    await expect(db.prepare(increment).first("missing")).rejects.toMatchObject({
      message: "D1_COLUMN_NOTFOUND: Column not found (missing)",
      cause: new Error("Column not found"),
    });
  });
  expect(
    await env.DB.prepare(
      "SELECT checked_at FROM price_check WHERE check_key = 'bench-first'",
    ).first(),
  ).toEqual({ checked_at: t0 + 2 });
  expect(report).toMatchObject({
    statements: [
      { sql: insert, written: 1 },
      { sql: increment, written: 1 },
      { sql: increment, written: 1 },
    ],
  });
});

it("preserves first() results and SQL errors without counting failed statements", async () => {
  const rows = "SELECT NULL AS value UNION ALL SELECT 1";
  const empty = "SELECT 1 WHERE 0";
  const report = await benchmarkWrites(async (db) => {
    expect(await db.prepare(rows).first("value")).toBeNull();
    expect(await db.prepare(empty).first("missing")).toBeNull();
    await expect(db.prepare("SELECT nonexistent_column").first()).rejects.toThrow("D1_ERROR");
  });
  expect(report).toMatchObject({
    statements: [
      { sql: rows, written: 0 },
      { sql: empty, written: 0 },
    ],
  });
});

it("measures statements prepared through Promise.all only when executed", async () => {
  const sql = "SELECT ? AS value";
  const report = await benchmarkWrites(async (db) => {
    const [prepared, bound, database] = await Promise.all([
      db.prepare(update),
      db.prepare(sql).bind(42),
      db,
    ]);
    const results = await database.batch([prepared, bound]);
    expect(results[1].results).toEqual([{ value: 42 }]);
  });
  expect(report).toMatchObject({ statements: [{ sql: update }, { sql }] });
});

it("rejects D1 calls that would bypass the benchmark's write counts", async () => {
  await expect(benchmarkWrites((db) => db.exec(update))).rejects.toThrow(TypeError);
  await expect(benchmarkWrites((db) => db.prepare(update).raw())).rejects.toThrow(TypeError);
  await expect(benchmarkWrites((db) => db.withSession().prepare(update).run())).rejects.toThrow(
    TypeError,
  );
});

const id = (n: number) => `UP0001-PPSA${String(n).padStart(5, "0")}_00-SALEENDWRITES001`;
const sale = (n: number, fields: Partial<PricedOffer> = {}): PricedOffer => ({
  productId: id(n),
  status: "priced",
  currency: "USD",
  initialMinor: 6000,
  finalMinor: 3000,
  discountPercent: 50,
  ...fields,
});

function apply(
  offers: Offer[],
  fetchedAt: number,
  { apiSellable = true, checkKey = `page-${offers[0].productId}` } = {},
) {
  return applyOffers(
    env,
    { ...psnAdapter, apiSellable },
    {
      region: "us",
      checkKey,
      offers,
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: String(fetchedAt),
      fetchedAt,
    },
  );
}

const current = (n: number) =>
  env.DB.prepare(
    "SELECT * FROM price_current WHERE store = 'psn' AND region = 'us' AND product_id = ?",
  )
    .bind(id(n))
    .first<Record<string, unknown>>();

const history = (n: number) =>
  env.DB.prepare(
    "SELECT observed_at, final_minor, sale_ends_at FROM game_price_snapshot WHERE store = 'psn' AND product_id = ? ORDER BY observed_at",
  )
    .bind(id(n))
    .raw();

/** What each deals index would serve for a product. */
const dealIndexes = (n: number) =>
  Promise.all(
    ["discount", "price", "recent", "store_discount"].map((index) =>
      env.DB.prepare(
        `SELECT changed_at, final_minor, discount_percent FROM price_current INDEXED BY price_current_deals_${index}
         WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0 AND product_id = ?`,
      )
        .bind(id(n))
        .raw(),
    ),
  );

describe("a sale end learned without a price change", () => {
  it("leaves the discount, price and store indexes alone", async () => {
    const products = Array.from({ length: 10 }, (_, index) => 100 + index);
    const read = (fields: Partial<PricedOffer>, at: number) =>
      apply(
        products.map((n) => sale(n, fields)),
        at,
      );
    await read({}, t0);

    // Each snapshot writes the row, public history and archive indexes, three low entries,
    // the current row and its recency entry.
    const learned = await read({ saleEndsAt: end }, t0 + HOUR_MS);
    expect(learned).toMatchObject({ changes: 10, changedProductIds: products.map(id) });
    expect(learned.priceRowsWritten).toBe(80);
    const extended = await read({ saleEndsAt: end + DAY_MS }, t0 + 2 * HOUR_MS);
    expect(extended.changes).toBe(10);
    expect(extended.priceRowsWritten).toBe(80);

    expect(await read({ saleEndsAt: end + DAY_MS }, t0 + 3 * HOUR_MS)).toMatchObject({
      changes: 0,
      priceRowsWritten: 0,
    });
    const cheaper = { finalMinor: 1500, discountPercent: 75, saleEndsAt: end };
    expect((await read(cheaper, t0 + 4 * HOUR_MS)).priceRowsWritten).toBeGreaterThan(80);
  });

  it("stores the end, time and source, and keeps the low and first sighting", async () => {
    await apply([sale(1)], t0);
    await apply([sale(1, { finalMinor: 4500, discountPercent: 25 })], t0 + HOUR_MS);
    await apply(
      [sale(1, { finalMinor: 4500, discountPercent: 25, saleEndsAt: end })],
      t0 + 2 * HOUR_MS,
    );
    const learned = {
      final_minor: 4500,
      sale_ends_at: end,
      state_key: `priced|USD|6000|4500|25|${end}`,
      changed_at: t0 + 2 * HOUR_MS,
      source_ref: `raw/psn/us/page-${id(1)}/${t0 + 2 * HOUR_MS}.json`,
      first_seen_at: t0,
      low_currency: "USD",
      low_minor: 3000,
      low_since: t0,
    };
    expect(await current(1)).toMatchObject(learned);
    expect(await dealIndexes(1)).toEqual(Array(4).fill([[t0 + 2 * HOUR_MS, 4500, 25]]));

    const late = [sale(1, { finalMinor: 4500, discountPercent: 25, saleEndsAt: end + DAY_MS })];
    // Recorded at its own read time. The newer reading stays current.
    expect((await apply(late, t0 + 1.5 * HOUR_MS, { checkKey: "other-page" })).changes).toBe(1);
    expect(await current(1)).toMatchObject(learned);
    expect(await history(1)).toEqual([
      [t0, 3000, null],
      [t0 + HOUR_MS, 4500, null],
      [t0 + 1.5 * HOUR_MS, 4500, end + DAY_MS],
      [t0 + 2 * HOUR_MS, 4500, end],
    ]);
  });

  it("keeps the start of a low when the end moves at that low", async () => {
    await apply([sale(2)], t0);
    await apply([sale(2, { saleEndsAt: end })], t0 + HOUR_MS);
    expect(await current(2)).toMatchObject({ low_minor: 3000, low_since: t0 });
  });

  it.each([
    { n: 7, legacyDiscount: 90, olderValidPrice: false, low: 1950, age: 2 },
    { n: 8, legacyDiscount: 5, olderValidPrice: false, low: 1900, age: 0 },
    { n: 9, legacyDiscount: 90, olderValidPrice: true, low: 1925, age: 0.5 },
  ])(
    "learns a sale end and keeps the valid $low low",
    async ({ n, legacyDiscount, olderValidPrice, low, age }) => {
      await apply([sale(n, { initialMinor: 2000, finalMinor: 1900, discountPercent: 5 })], t0);
      if (olderValidPrice) {
        await apply(
          [sale(n, { initialMinor: 2000, finalMinor: 1925, discountPercent: 4 })],
          t0 + HOUR_MS / 2,
        );
      }
      const higher = sale(n, { initialMinor: 2000, finalMinor: 1950, discountPercent: 3 });
      await apply([higher], t0 + HOUR_MS);
      await env.DB.prepare(
        "UPDATE game_price_snapshot SET discount_percent = ? WHERE store = 'psn' AND region = 'us' AND product_id = ? AND observed_at = ?",
      )
        .bind(legacyDiscount, id(n), t0)
        .run();

      const learnedAt = t0 + 2 * HOUR_MS;
      const dated = { ...higher, saleEndsAt: end };
      expect(await apply([dated], learnedAt)).toMatchObject({ changes: 1, priceRowsWritten: 7 });
      expect(await current(n)).toMatchObject({
        sale_ends_at: end,
        low_minor: low,
        low_since: t0 + age * HOUR_MS,
      });
      expect(await apply([dated], learnedAt)).toMatchObject({ changes: 0, priceRowsWritten: 0 });
    },
  );

  it("fills a missing low", async () => {
    await apply([sale(3)], t0);
    await env.DB.prepare(
      "UPDATE price_current SET low_currency = NULL, low_minor = NULL, low_since = NULL WHERE product_id = ?",
    )
      .bind(id(3))
      .run();
    await apply([sale(3, { saleEndsAt: end })], t0 + HOUR_MS);
    expect(await current(3)).toMatchObject({
      sale_ends_at: end,
      low_currency: "USD",
      low_minor: 3000,
      low_since: t0 + HOUR_MS,
    });
  });

  it("starts a new low when the stored one is in another currency", async () => {
    const lowIn = (n: number, currency: string) =>
      env.DB.prepare("UPDATE price_current SET low_currency = ? WHERE product_id = ?")
        .bind(currency, id(n))
        .run();
    await apply([sale(5), sale(6)], t0);
    await lowIn(5, "CAD");
    await lowIn(6, "CAD");
    await apply(
      [sale(5, { saleEndsAt: end }), sale(6, { currency: "CAD", saleEndsAt: end })],
      t0 + HOUR_MS,
    );
    expect(await current(5)).toMatchObject({ low_currency: "USD", low_since: t0 + HOUR_MS });
    expect(await current(6)).toMatchObject({ currency: "CAD", sale_ends_at: end });
  });

  it("stores a member price that arrives with it", async () => {
    await apply([sale(4)], t0);
    const member = { program: "PS_PLUS", priceMinor: 2000, endsAt: end };
    await apply([sale(4, { saleEndsAt: end, member })], t0 + HOUR_MS);
    expect(await current(4)).toMatchObject({
      sale_ends_at: end,
      member_program: "PS_PLUS",
      member_price_minor: 2000,
      member_price_ends_at: end,
    });
    await apply([sale(4, { saleEndsAt: end, member: null })], t0 + 2 * HOUR_MS);
    expect(await current(4)).toMatchObject({ sale_ends_at: end, member_program: null });
  });
});

describe("a Fanatical request that extends its sale by a week", () => {
  const region = fanaticalAdapter.regions[0];
  const [entry] = fanaticalAdapter.hotListingPlan!(region);
  const request = JSON.parse(entry.init!.body!) as { requests: { params: string }[] };
  const products = 1100;
  const read = (at: number, hit: (n: number) => { price?: number; until: number | null }) =>
    refreshListingEntry(
      env,
      fanaticalAdapter,
      {
        kind: "price.listing",
        store: "fanatical",
        region: "us",
        sweep: "hot",
        sweepAt: at,
        entry,
        first: false,
      },
      async () =>
        Response.json({
          results: request.requests.map((_, query) => ({
            page: query % 10,
            nbHits: products / 2,
            hits: Array.from(
              { length: query % 10 < 5 ? 100 : query % 10 === 5 ? 50 : 0 },
              (_, i) => {
                const n = Math.floor(query / 10) * 550 + (query % 10) * 100 + i;
                const { price = 30, until } = hit(n);
                return {
                  product_id: `week-${n}`,
                  slug: `week-${n}`,
                  name: `Week ${n}`,
                  type: "game",
                  price: { USD: price },
                  fullPrice: { USD: 60 },
                  on_sale: true,
                  ...(until !== null && { available_valid_until: until / 1000 }),
                };
              },
            ),
          })),
        }),
      () => at,
    );
  const week = 7 * DAY_MS;

  it("stores every new date once and rewrites no price index", async () => {
    expect(await read(t0, () => ({ until: end }))).toMatchObject({ changes: products });

    const later = await read(t0 + HOUR_MS, () => ({ until: end + week }));
    expect(later).toMatchObject({ result: "written", changes: products });
    expect(later.priceRowsWritten).toBe(8 * products);

    const same = await read(t0 + 2 * HOUR_MS, () => ({ until: end + week }));
    expect(same).toMatchObject({ result: "unchanged", changes: 0, priceRowsWritten: 0 });

    const mixed = await read(t0 + 3 * HOUR_MS, (n) => ({
      price: n % 100 === 1 ? 15 : 30,
      until: n % 100 === 2 ? null : n % 100 === 0 ? end + 2 * week : end + week,
    }));
    expect(mixed.changes).toBe(33);

    const { results } = await env.DB.prepare(
      `SELECT sale_ends_at, final_minor, changed_at, low_minor, low_since, COUNT(*) AS products
       FROM price_current WHERE store = 'fanatical' AND product_id LIKE 'game/week-%'
       GROUP BY 1, 2, 3, 4, 5 ORDER BY products DESC, sale_ends_at, final_minor`,
    ).all();
    const at = t0 + 3 * HOUR_MS;
    const row = (
      sale_ends_at: number | null,
      final_minor: number,
      changed_at: number,
      low_since: number,
      count: number,
    ) => ({
      sale_ends_at,
      final_minor,
      changed_at,
      low_minor: final_minor,
      low_since,
      products: count,
    });
    expect(results).toEqual([
      row(end + week, 3000, t0 + HOUR_MS, t0, products - 33),
      row(null, 3000, at, t0, 11),
      row(end + week, 1500, at, at, 11),
      row(end + 2 * week, 3000, at, t0, 11),
    ]);
    const stored = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM game_price_snapshot WHERE store = 'fanatical' AND product_id LIKE 'game/week-%'",
    ).first("n");
    expect(stored).toBe(2 * products + 33);
  });
});

describe("a PlayStation product page read after its listing", () => {
  it("adds the end without rewriting the price indexes", async () => {
    await apply([sale(20)], t0);
    const entry = psnAdapter.detailRequest(id(20), psnAdapter.regions[0]);
    const price = {
      basePrice: "$60.00",
      basePriceValue: 6000,
      discountedPrice: "$30.00",
      discountedValue: 3000,
      discountText: "-50%",
      currencyCode: "USD",
      endTime: String(end),
      serviceBranding: ["NONE"],
    };
    const webctas = [{ type: "ADD_TO_CART", price }];
    const body = { data: { productRetrieve: { id: id(20), name: "Example game", webctas } } };
    const read = await refreshListingEntry(
      env,
      psnAdapter,
      { kind: "price.detail", store: "psn", region: "us", sweepAt: t0, entry },
      async () => Response.json(body),
      () => t0 + HOUR_MS,
    );
    expect(read).toMatchObject({ result: "written", changes: 1 });
    expect(read.priceRowsWritten).toBe(8);
    expect(await current(20)).toMatchObject({ final_minor: 3000, sale_ends_at: end });
  });
});

describe("a sale end that arrives with another change", () => {
  it.each([
    ["lower price", 10, { initialMinor: 3000, finalMinor: 1500 }, [1500, 50]],
    ["higher price", 13, { initialMinor: 9000, finalMinor: 4500 }, [4500, 50]],
    ["discount label", 11, { discountPercent: 51 }, [3000, 51]],
    ["currency", 12, { currency: "CAD" }, [3000, 50]],
  ])("moves every index for a new %s", async (_label, n, fields, [final, discount]) => {
    await apply([sale(n)], t0);
    await apply([sale(n, { ...fields, saleEndsAt: end })], t0 + HOUR_MS);
    expect(await current(n)).toMatchObject({
      currency: "USD",
      final_minor: final,
      discount_percent: discount,
      sale_ends_at: end,
      ...("currency" in fields && {
        currency: "CAD",
        low_currency: "CAD",
        low_since: t0 + HOUR_MS,
      }),
    });
    expect(await dealIndexes(n)).toEqual(Array(4).fill([[t0 + HOUR_MS, final, discount]]));
  });

  it("puts a product in the resellable deals, where a price we may not resell cannot replace it", async () => {
    await apply([sale(30)], t0, { apiSellable: false });
    expect(await dealIndexes(30)).toEqual([[], [], [], []]);
    await apply([sale(30, { saleEndsAt: end })], t0 + HOUR_MS);
    expect(await dealIndexes(30)).toEqual(Array(4).fill([[t0 + HOUR_MS, 3000, 50]]));
    await apply([sale(30, { saleEndsAt: end + DAY_MS })], t0 + 2 * HOUR_MS, { apiSellable: false });
    expect(await dealIndexes(30)).toEqual(Array(4).fill([[t0 + HOUR_MS, 3000, 50]]));
    expect(await current(30)).toMatchObject({ api_sellable: 1, sale_ends_at: end });
  });

  it("stores each kind of change in one read and alerts only for the drop", async () => {
    const { keyId } = await createAccount({ plan: "business" });
    await env.DB.prepare(
      `INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
         drop_percent, created_at, verified_at)
       VALUES ('sale-end', ?1, 'https://hooks.example.test/', 'secret', 'challenge', '', 'psn', 'us', 'USD', 1, ?2, ?2)`,
    )
      .bind(keyId, t0 - DAY_MS)
      .run();
    await apply([sale(40), sale(41), sale(42), sale(43)], t0);
    const at = t0 + HOUR_MS;
    const read = await apply(
      [
        sale(40, { saleEndsAt: end }),
        sale(41, { finalMinor: 1500, discountPercent: 75, saleEndsAt: end }),
        sale(42, { finalMinor: 6000, discountPercent: 0, saleEndsAt: null }),
        sale(43),
        sale(44, { saleEndsAt: end }),
      ],
      at,
    );
    expect(read.changedProductIds).toEqual([40, 41, 42, 44].map(id));
    const rows = await Promise.all([40, 41, 42, 43, 44].map(current));
    expect(
      rows.map((row) => [row?.final_minor, row?.sale_ends_at, row?.changed_at, row?.low_minor]),
    ).toEqual([
      [3000, end, at, 3000],
      [1500, end, at, 1500],
      [6000, null, at, 3000],
      [3000, null, t0, 3000],
      [3000, end, at, 3000],
    ]);
    const drops = await env.DB.prepare(
      "SELECT product_id, previous_minor, final_minor FROM price_alert_drops WHERE store = 'psn' AND observed_at = ?",
    )
      .bind(at)
      .raw();
    expect(drops).toEqual([[id(41), 3000, 1500]]);
  });
});
