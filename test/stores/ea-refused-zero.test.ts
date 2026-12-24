import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countD1Usage } from "../../src/d1-usage";
import { refreshListingEntry } from "../../src/prices/listing";
import { priceHealth, snapshotPriceFreshness } from "../../src/prices/overview";
import { runScheduler } from "../../src/prices/scheduler";
import type { PlanEntry, SweepKind } from "../../src/prices/types";
import { eaAdapter, eaDetailRequest, eaListingPage } from "../../src/stores/ea";

const US = { code: "us", currency: "USD" };
const MINUTE = 60_000;
const t0 = Date.parse("2026-12-24T12:00:00Z");
const FIRST = "need-for-speed/first-game";
const SECOND = "need-for-speed/second-game";

const price = (base: string, sale: string, discountPercentage: unknown) => ({
  displayTotal: base,
  displayTotalWithDiscount: sale,
  discountPercentage,
  currency: "USD",
});
const full = price("$19.99", "$19.99", 0);
const sale = price("$19.99", "$4.99", 75);
const refusedZero = price("$19.99", "$0.00", 0);
const unreadable = price("soon", "soon", 0);

const detail = (gameId: string, editions: Record<string, unknown>) =>
  JSON.stringify({
    slug: gameId.split("/")[1],
    name: gameId,
    platformDetails: [
      {
        slug: "EA-APP",
        editions: Object.entries(editions).map(([slug, value]) => ({ slug, price: value })),
      },
    ],
  });
const listing = (prices: unknown[]) =>
  JSON.stringify({
    totalItems: prices.length,
    items: prices.map((value, index) => ({
      slug: `game-${index}`,
      franchiseSlug: "f",
      price: value,
    })),
  });

let fetched: string[] = [];

/** Reads one page that the store answered at `at`. The answer is held back until `release` resolves. */
function read(
  entry: PlanEntry,
  body: string,
  at: number,
  release?: Promise<void>,
  sweep?: SweepKind,
  db: D1Database = env.DB,
) {
  const job = { store: "ea", region: "us", entry, sweepAt: t0 };
  return refreshListingEntry(
    { ...env, DB: db },
    eaAdapter,
    sweep === undefined
      ? { ...job, kind: "price.detail" }
      : { ...job, kind: "price.listing", sweep, first: false },
    async ({ key }) => {
      fetched.push(key);
      await release;
      return new Response(body);
    },
    () => at,
  );
}
const readGame = (
  gameId: string,
  editions: Record<string, unknown>,
  at: number,
  release?: Promise<void>,
) => read(eaDetailRequest(gameId, US), detail(gameId, editions), at, release);

const current = (productId: string) =>
  env.DB.prepare(
    "SELECT status, initial_minor, final_minor, changed_at, low_minor FROM price_current WHERE store = 'ea' AND product_id = ?",
  )
    .bind(productId)
    .first();
const history = async (productId: string) =>
  (
    await env.DB.prepare(
      "SELECT observed_at, final_minor FROM game_price_snapshot WHERE store = 'ea' AND product_id = ? ORDER BY observed_at",
    )
      .bind(productId)
      .all<{ observed_at: number; final_minor: number }>()
  ).results.map((row) => [row.observed_at, row.final_minor]);
const check = async (gameId: string) => {
  const row = await env.DB.prepare(
    "SELECT checked_at, last_success_at, last_error, confirmed, confirmed_count FROM price_check WHERE store = 'ea' AND check_key = ?",
  )
    .bind(eaDetailRequest(gameId, US).key)
    .first<{ confirmed: string }>();
  return row === null ? null : { ...row, confirmed: JSON.parse(row.confirmed) as unknown };
};
const health = () => env.DB.prepare("SELECT * FROM store_health WHERE store = 'ea'").first();
const block = (blockedUntil: number) =>
  env.DB.prepare(
    `INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, last_signal, updated_at)
     VALUES ('ea', 'blocked', 1, ?, 'http_503', ?)`,
  )
    .bind(blockedUntil, t0 - 20 * MINUTE)
    .run();

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  fetched = [];
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "store_health",
      "listing_dispatch",
      "price_refresh_day",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

describe("an EA price of zero that the discount does not confirm", () => {
  it("keeps the game's own price and lets another game be read five minutes later", async () => {
    await readGame(FIRST, { standard: sale }, t0);
    const before = [await current(`${FIRST}:standard`), await check(FIRST)];

    const refused = await readGame(FIRST, { standard: refusedZero }, t0 + 60 * MINUTE);
    const next = await readGame(SECOND, { standard: sale }, t0 + 65 * MINUTE);

    expect(refused).toMatchObject({ result: "unchanged", rejected: 1, changes: 0 });
    expect(next).toMatchObject({ result: "written", changes: 1 });
    expect(fetched.at(-1)).toBe(eaDetailRequest(SECOND, US).key);
    expect(await health()).toBeNull();
    expect([await current(`${FIRST}:standard`), await check(FIRST)]).toEqual(before);
    expect(await history(`${FIRST}:standard`)).toEqual([[t0, 499]]);
    expect(await current(`${SECOND}:standard`)).toMatchObject({
      status: "priced",
      initial_minor: 1999,
      final_minor: 499,
      low_minor: 499,
    });
    expect(await history(`${SECOND}:standard`)).toEqual([[t0 + 65 * MINUTE, 499]]);
  });

  it("does the same for a game page read by the daily recheck", async () => {
    const refused = await read(
      eaDetailRequest(FIRST, US),
      detail(FIRST, { standard: refusedZero }),
      t0,
      undefined,
      "hot",
    );
    expect(refused.result).toBe("unchanged");
    expect(await health()).toBeNull();
  });

  it("counts a valid read that finishes after the refused one", async () => {
    await readGame(FIRST, { standard: full }, t0);
    const { promise: release, resolve: finish } = Promise.withResolvers<void>();
    const late = readGame(FIRST, { standard: sale }, t0 + 59 * MINUTE, release);
    await readGame(FIRST, { standard: refusedZero }, t0 + 60 * MINUTE);
    finish();
    expect(await late).toMatchObject({ result: "written", changes: 1 });

    expect(await current(`${FIRST}:standard`)).toMatchObject({ final_minor: 499 });
    expect(await history(`${FIRST}:standard`)).toEqual([
      [t0, 1999],
      [t0 + 59 * MINUTE, 499],
    ]);
    expect(await check(FIRST)).toMatchObject({
      checked_at: t0 + 59 * MINUTE,
      confirmed: { [`${FIRST}:standard`]: t0 + 59 * MINUTE },
    });
  });

  it("neither lengthens nor clears an earlier outage", async () => {
    await block(t0 - 5 * MINUTE);
    const outage = await health();

    await readGame(FIRST, { standard: refusedZero }, t0);
    expect(await health()).toEqual(outage);

    await readGame(SECOND, { standard: sale }, t0 + MINUTE);
    expect(await health()).toMatchObject({ state: "ok", consecutive_blocks: 0 });
  });

  it("keeps the last failure recorded for the game", async () => {
    await readGame(FIRST, { standard: unreadable }, t0);
    const failed = await env.DB.prepare("SELECT * FROM price_check").first();
    await env.DB.prepare("DELETE FROM store_health").run();

    await readGame(FIRST, { standard: refusedZero }, t0 + 60 * MINUTE);
    expect(failed).toMatchObject({ last_error: "parse_rate_0_of_1" });
    expect(await env.DB.prepare("SELECT * FROM price_check").first()).toEqual(failed);
  });
});

describe("a game page that mixes a refused zero with other editions", () => {
  const [good, bad] = [`${FIRST}:good`, `${FIRST}:bad`];

  it("stores the valid edition and keeps the refused one's price and check time", async () => {
    await readGame(FIRST, { good: full, bad: full }, t0);
    const at = t0 + 120 * MINUTE;
    const mixed = await readGame(FIRST, { good: sale, bad: refusedZero }, at);

    expect(mixed).toMatchObject({ result: "written", changes: 1, rejected: 1 });
    expect(await health()).toBeNull();
    expect(await current(good)).toMatchObject({ final_minor: 499, changed_at: at });
    expect(await current(bad)).toMatchObject({ final_minor: 1999, changed_at: t0 });
    expect(await history(bad)).toEqual([[t0, 1999]]);
    expect(await check(FIRST)).toMatchObject({
      checked_at: at,
      confirmed: { [good]: at, [bad]: t0 },
    });
  });

  it.each([
    ["checked long ago", 240],
    ["checked minutes ago", 10],
    ["never seen before", null],
  ])(
    "still takes the refused edition from an earlier read, %s",
    async (_name, minutesSinceCheck) => {
      const at = t0 + 300 * MINUTE;
      const early = at - MINUTE;
      if (minutesSinceCheck !== null)
        await readGame(FIRST, { good: sale, bad: full }, at - minutesSinceCheck * MINUTE);
      const { promise: release, resolve: finish } = Promise.withResolvers<void>();
      // The late read also has an older price for the edition that the newer read confirmed.
      const late = readGame(FIRST, { good: full, bad: sale }, early, release);
      await readGame(FIRST, { good: sale, bad: refusedZero }, at);
      finish();
      await late;

      expect(await current(bad)).toMatchObject({ final_minor: 499, changed_at: early });
      expect((await history(bad)).at(-1)).toEqual([early, 499]);
      expect(await current(good)).toMatchObject({ final_minor: 499 });
      expect(await history(good)).toHaveLength(1);
      expect(await check(FIRST)).toEqual({
        checked_at: at,
        last_success_at: at,
        last_error: null,
        confirmed: { [good]: at, [bad]: early },
        confirmed_count: 2,
      });
    },
  );

  it("still takes a late read after two refusals in a row, and only the newest one", async () => {
    await readGame(FIRST, { good: sale, bad: full }, t0);
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0 + 60 * MINUTE);
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0 + 70 * MINUTE);
    expect(await check(FIRST)).toMatchObject({ confirmed: { [bad]: t0 } });

    await readGame(FIRST, { good: sale, bad: sale }, t0 + 65 * MINUTE);
    await readGame(FIRST, { good: sale, bad: full }, t0 + 64 * MINUTE);
    expect(await history(bad)).toEqual([
      [t0, 1999],
      [t0 + 65 * MINUTE, 499],
    ]);
    expect(await check(FIRST)).toMatchObject({
      last_success_at: t0 + 70 * MINUTE,
      confirmed: { [good]: t0 + 70 * MINUTE, [bad]: t0 + 65 * MINUTE },
    });
  });

  it("takes from a late mixed read only what the newer mixed read refused", async () => {
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0 + MINUTE);
    await readGame(FIRST, { good: refusedZero, bad: sale }, t0);
    expect(await current(bad)).toMatchObject({ final_minor: 499, changed_at: t0 });
    expect(await check(FIRST)).toMatchObject({
      last_success_at: t0 + MINUTE,
      confirmed: { [good]: t0 + MINUTE, [bad]: t0 },
    });
  });

  it("does not bring back an edition that the newer read no longer lists", async () => {
    const gone = `${FIRST}:gone`;
    await readGame(FIRST, { good: sale, gone: sale }, t0);
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0 + 60 * MINUTE);
    await readGame(FIRST, { good: sale, gone: full }, t0 + 59 * MINUTE);
    expect(await history(gone)).toEqual([[t0, 499]]);
    expect((await check(FIRST))?.confirmed).toEqual({ [good]: t0 + 60 * MINUTE, [bad]: 0 });
  });

  it("does not count a refused edition that was never confirmed as tracked", async () => {
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0);
    expect(await check(FIRST)).toMatchObject({ last_success_at: t0, confirmed_count: 1 });
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0 + MINUTE);
    expect(await check(FIRST)).toMatchObject({
      last_success_at: t0 + MINUTE,
      confirmed_count: 1,
    });
    expect(await current(bad)).toBeNull();
  });

  it("ignores a mixed read that finishes after a newer full read", async () => {
    await readGame(FIRST, { good: full, bad: full }, t0 + 10 * MINUTE);
    const before = [await current(good), await current(bad), await check(FIRST)];
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0);
    expect([await current(good), await current(bad), await check(FIRST)]).toEqual(before);
  });

  it.each([
    ["an unreadable price", { bad: refusedZero, worse: unreadable }, "parse_rate_0_of_2"],
    ["a missing price field", { bad: refusedZero, worse: undefined }, "parse_rate_0_of_2"],
    [
      "a valid edition and an unreadable price",
      { good: sale, bad: refusedZero, worse: unreadable },
      "parse_rate_1_of_3",
    ],
    [
      "many refused zeros and an unreadable price",
      { bad: refusedZero, b: refusedZero, c: refusedZero, d: refusedZero, worse: unreadable },
      "parse_rate_0_of_5",
    ],
  ])("backs off on a refused zero beside %s", async (_name, editions, signal) => {
    const outcome = await readGame(FIRST, editions, t0);
    expect(outcome.result).toBe("blocked");
    expect(await health()).toMatchObject({
      state: "blocked",
      last_signal: signal,
      blocked_until: t0 + 15 * MINUTE,
    });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM price_current").first("n")).toBe(0);
    expect((await readGame(SECOND, { standard: sale }, t0 + 5 * MINUTE)).result).toBe(
      "skipped_backoff",
    );
  });
});

describe("EA failures that still pause the store", () => {
  it.each([
    ["an unreadable sale price", price("$19.99", "free", 0)],
    ["a zero with no discount field", price("$19.99", "$0.00", undefined)],
    ["a zero with a discount that is text", price("$19.99", "$0.00", "0")],
    ["a zero with an impossible discount", price("$19.99", "$0.00", 101)],
    ["a zero with a negative discount", price("$19.99", "$0.00", -1)],
    ["a zero with an unreadable list price", price("soon", "$0.00", 0)],
    ["a paid price that disagrees with its discount", price("$19.99", "$4.99", 10)],
  ])("%s", async (_name, value) => {
    expect((await readGame(FIRST, { standard: value }, t0)).result).toBe("blocked");
    expect(await health()).toMatchObject({ state: "blocked", last_signal: "parse_rate_0_of_1" });
  });

  it("a block page", async () => {
    const outcome = await read(eaDetailRequest(FIRST, US), "<html>Access Denied</html>", t0);
    expect(outcome.result).toBe("blocked");
    expect(await health()).toMatchObject({ state: "blocked" });
  });

  it("a cut-off game page is broken, not a refused price", async () => {
    const outcome = await read(
      eaDetailRequest(FIRST, US),
      JSON.stringify({ slug: "first-game" }),
      t0,
    );
    expect(outcome.result).toBe("broken");
  });
});

describe("a late EA read of a product that another page confirmed", () => {
  const GAME = "f/game-4";
  const REGIONS = { us: US, ca: { code: "ca", currency: "CAD" } };
  const others = [full, full, full, full];
  const priceIn = (region: keyof typeof REGIONS) =>
    env.DB.prepare(
      "SELECT final_minor, low_minor, changed_at FROM price_current WHERE store = 'ea' AND region = ? AND product_id = ?",
    )
      .bind(region, GAME)
      .first();
  const confirmations = async (sweep: "list" | "recheck") =>
    JSON.parse(
      (await env.DB.prepare(
        "SELECT confirmed FROM price_check WHERE region = 'us' AND check_key = ?",
      )
        .bind(eaListingPage(US, 0, sweep).key)
        .first<string>("confirmed"))!,
    ) as Record<string, number>;

  /** The page is read at 0 and refuses the game at 10. A read from 5 arrives after `between`. */
  async function lateSale(between: () => Promise<unknown>) {
    const list = (prices: unknown[], minute: number, release?: Promise<void>) =>
      read(eaListingPage(US, 0), listing(prices), t0 + minute * MINUTE, release, "full");
    await list([...others, full], 0);
    const { promise: release, resolve: finish } = Promise.withResolvers<void>();
    const late = list([...others, sale], 5, release);
    await list([...others, refusedZero], 10);
    await between();
    finish();
    return late;
  }
  const recheck = (prices: unknown[], minute: number) =>
    read(eaListingPage(US, 0, "recheck"), listing(prices), t0 + minute * MINUTE, undefined, "hot");

  it.each([
    ["after it", 20],
    ["at the same moment", 5],
  ])("keeps a price the other page confirmed %s", async (_name, minute) => {
    const late = await lateSale(() => recheck([...others, full], minute));

    expect(late.changes).toBe(0);
    expect(await priceIn("us")).toEqual({ final_minor: 1999, low_minor: 1999, changed_at: t0 });
    expect(await history(GAME)).toEqual([[t0, 1999]]);
    expect((await confirmations("list"))[GAME]).toBe(t0);
    expect((await confirmations("recheck"))[GAME]).toBe(t0 + minute * MINUTE);
  });

  it("keeps it too when the other page has refused the game since", async () => {
    await lateSale(async () => {
      await recheck([...others, full], 20);
      await recheck([...others, refusedZero], 30);
    });
    expect(await history(GAME)).toEqual([[t0, 1999]]);
  });

  it.each([
    ["confirmed it earlier", () => recheck([...others, full], 4)],
    ["refused it as well", () => recheck([...others, refusedZero], 20)],
    ["confirmed only other games", () => recheck(others, 20)],
    [
      "confirmed it in another region",
      () =>
        refreshListingEntry(
          env,
          eaAdapter,
          {
            kind: "price.listing",
            store: "ea",
            region: "ca",
            entry: eaListingPage(REGIONS.ca, 0),
            sweep: "full",
            sweepAt: t0,
            first: false,
          },
          async () =>
            new Response(
              listing([...others, full]).replaceAll('"currency":"USD"', '"currency":"CAD"'),
            ),
          () => t0 + 20 * MINUTE,
        ),
    ],
  ])("still counts when the other page %s", async (_name, between) => {
    const late = await lateSale(between);

    expect(late.changes).toBe(1);
    expect(await priceIn("us")).toEqual({
      final_minor: 499,
      low_minor: 499,
      changed_at: t0 + 5 * MINUTE,
    });
    expect(await history(GAME)).toContainEqual([t0 + 5 * MINUTE, 499]);
    expect((await confirmations("list"))[GAME]).toBe(t0 + 5 * MINUTE);
  });

  it("looks at the other pages only for a late read", async () => {
    const rowsRead = async (work: (db: D1Database) => Promise<unknown>) => {
      const counter = countD1Usage(env.DB);
      await work(counter.db);
      return counter.usage().d1_rows_read;
    };
    const pageAt = (minute: number, prices: unknown[]) =>
      rowsRead((db) =>
        read(eaListingPage(US, 0), listing(prices), t0 + minute * MINUTE, undefined, "full", db),
      );
    await pageAt(0, [...others, full]);
    const few = [
      await pageAt(1, [...others, full]),
      await pageAt(2, [...others, refusedZero]),
      await pageAt(3, [...others, refusedZero]),
    ];
    await env.DB.prepare(
      `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
       SELECT 'ea', 'us', 'ea:game:us:other/' || value, ?1, ?1, json_object('other/' || value, ?1), 1
       FROM json_each(?2)`,
    )
      .bind(t0, JSON.stringify(Array.from({ length: 400 }, (_, index) => index)))
      .run();
    const many = [
      await pageAt(4, [...others, full]),
      await pageAt(5, [...others, refusedZero]),
      await pageAt(6, [...others, refusedZero]),
    ];
    expect(many).toEqual(few);
  });
});

describe("EA freshness after a page with a refused zero", () => {
  const HOUR = 60 * MINUTE;
  const queue = { send: async () => undefined, sendBatch: async () => undefined };
  const offline = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
  /** What the status page and the stale alert say about EA at `at`. */
  const observe = async (at: number) => {
    await snapshotPriceFreshness(env, at);
    const { ea } = await priceHealth(env, at);
    const run = (await runScheduler(offline, at)).find(({ store }) => store === "ea")!;
    return [ea.price_freshness, ea.last_success_at, run.staleRegions];
  };

  beforeEach(async () => {
    await env.DB.batch(
      ["store_canary", "job_lease"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    );
    await env.DB.prepare(
      `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at)
       VALUES ('ea', ?1, ?2, ?2, 9, 9, ?1)`,
    )
      .bind(t0 - 72 * HOUR, t0)
      .run();
  });

  it.each([
    ["with a refused zero", [sale, sale, sale, sale, refusedZero]],
    ["without one", [sale, sale, sale, sale]],
  ])("dates a page %s by when it was read, for a full day and no longer", async (_name, prices) => {
    await read(eaListingPage(US, 0), listing(prices), t0, undefined, "full");
    const readAt = new Date(t0).toISOString();
    expect(await observe(t0 + 23.5 * HOUR)).toEqual(["fresh", readAt, []]);
    expect(await observe(t0 + 24 * HOUR + MINUTE)).toEqual(["stale", readAt, ["us"]]);
  });

  it("does not take a page with only refused zeros for a fresh one", async () => {
    await readGame(FIRST, { standard: sale }, t0);
    await readGame(FIRST, { standard: refusedZero }, t0 + 23 * HOUR);
    expect(await observe(t0 + 24 * HOUR + MINUTE)).toEqual([
      "stale",
      new Date(t0).toISOString(),
      ["us"],
    ]);
  });
});

describe("EA listing pages", () => {
  const page = (prices: unknown[]) =>
    read(eaListingPage(US, 0), listing(prices), t0, undefined, "full");

  it("take the other prices when one game on a short last page has a refused zero", async () => {
    expect(await page([sale, sale, sale, refusedZero])).toMatchObject({
      result: "written",
      changes: 3,
    });
    expect(await health()).toBeNull();
  });

  it("neither start nor clear an outage when their only game has a refused zero", async () => {
    await block(t0 - 5 * MINUTE);
    const outage = await health();
    expect((await page([refusedZero])).result).toBe("unchanged");
    expect(await health()).toEqual(outage);
  });

  it("still back off when several games on the page have a refused zero", async () => {
    expect((await page([sale, sale, refusedZero, refusedZero])).result).toBe("blocked");
    expect(await health()).toMatchObject({ last_signal: "parse_rate_2_of_4" });
  });

  it("still back off when one refused zero joins too many unreadable prices", async () => {
    expect((await page([sale, sale, sale, refusedZero, unreadable])).result).toBe("blocked");
    expect(await health()).toMatchObject({ last_signal: "parse_rate_3_of_5" });
  });
});
