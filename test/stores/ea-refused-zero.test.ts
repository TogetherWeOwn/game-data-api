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
      "reseller_link_confirmed",
      "game_price_snapshot",
      "price_point",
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
      // The late read's older price for the edition that the newer read confirmed is history at its own time.
      expect(await current(good)).toMatchObject({ final_minor: 499, changed_at: at });
      expect(await history(good)).toEqual([
        ...(minutesSinceCheck === null ? [] : [[at - minutesSinceCheck * MINUTE, 499]]),
        [early, 1999],
        [at, 499],
      ]);
      // A late read confirms only what the check already holds, so an edition it never held stays out.
      const held = minutesSinceCheck !== null;
      expect(await check(FIRST)).toEqual({
        checked_at: at,
        last_success_at: at,
        last_error: null,
        confirmed: { [good]: at, ...(held && { [bad]: early }) },
        confirmed_count: held ? 2 : 1,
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
      confirmed: { [good]: t0 + MINUTE },
    });
  });

  it("dates an edition that the newer read no longer lists at the late read", async () => {
    const gone = `${FIRST}:gone`;
    await readGame(FIRST, { good: sale, gone: sale }, t0);
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0 + 60 * MINUTE);
    await readGame(FIRST, { good: sale, gone: full }, t0 + 59 * MINUTE);
    expect(await history(gone)).toEqual([
      [t0, 499],
      [t0 + 59 * MINUTE, 1999],
    ]);
    expect((await check(FIRST))?.confirmed).not.toHaveProperty([gone]);
    expect(await check(FIRST)).toMatchObject({ confirmed: { [good]: t0 + 60 * MINUTE } });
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

  it("keeps a mixed read that finishes after a newer full read only as history", async () => {
    await readGame(FIRST, { good: full, bad: full }, t0 + 10 * MINUTE);
    const before = [await current(good), await current(bad), await check(FIRST)];
    await readGame(FIRST, { good: sale, bad: refusedZero }, t0);
    expect([await current(good), await current(bad), await check(FIRST)]).toEqual([
      { ...before[0], low_minor: 499 },
      ...before.slice(1),
    ]);
    expect(await history(good)).toEqual([
      [t0, 499],
      [t0 + 10 * MINUTE, 1999],
    ]);
    expect(await history(bad)).toEqual([[t0 + 10 * MINUTE, 1999]]);
  });

  it.each([
    ["an unreadable price", { bad: refusedZero, worse: unreadable }, "parse_rate_0_of_1"],
    ["a missing price field", { bad: refusedZero, worse: undefined }, "parse_rate_0_of_1"],
    [
      "a valid edition and an unreadable price",
      { good: sale, bad: refusedZero, worse: unreadable },
      "parse_rate_1_of_2",
    ],
    [
      "many refused zeros and an unreadable price",
      { bad: refusedZero, b: refusedZero, c: refusedZero, d: refusedZero, worse: unreadable },
      "parse_rate_0_of_1",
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

/** The same products as editions of the game, or as its add-ons. */
const pages = {
  edition: (prices: Record<string, unknown>) => detail(FIRST, prices),
  "add-on": (prices: Record<string, unknown>) =>
    JSON.stringify({
      ...(JSON.parse(detail(FIRST, {})) as object),
      addonsInfo: {
        items: Object.entries(prices).map(([slug, value]) => ({ slug, price: value })),
      },
    }),
};
const ids = { edition: `${FIRST}:a`, "add-on": `${FIRST}/a` };
const kinds = ["edition", "add-on"] as const;
type Kind = (typeof kinds)[number];

describe("several late reads of an EA game page", () => {
  const entry = eaDetailRequest(FIRST, US);
  const others = { b: full, c: full, d: full, e: full };
  const listed = (value: unknown) => ({ a: value, ...others });
  const reads: Record<number, Record<string, unknown>> = {
    0: listed(full),
    5: listed(sale),
    20: others,
    25: listed(sale),
    30: listed(refusedZero),
  };

  /** Starts every read in the order the store answered, then lets them arrive in the given order. */
  async function arrive(kind: Kind, order: number[], bodies = reads) {
    const held = new Map(
      [...order]
        .sort((a, b) => a - b)
        .map((minute) => {
          const { promise, resolve } = Promise.withResolvers<void>();
          const body = pages[kind](bodies[minute]);
          return [
            minute,
            { finish: resolve, done: read(entry, body, t0 + minute * MINUTE, promise) },
          ];
        }),
    );
    for (const minute of order) {
      const { finish, done } = held.get(minute)!;
      finish();
      await done;
    }
    return {
      price: await current(ids[kind]),
      history: await history(ids[kind]),
      check: (await check(FIRST)) as { confirmed: Record<string, number> } | null,
    };
  }
  const filledAt = (minute: number) => ({
    price: { final_minor: 499, low_minor: 499, changed_at: t0 + minute * MINUTE },
    history: [
      [t0, 1999],
      [t0 + minute * MINUTE, 499],
    ],
    check: { last_success_at: t0 + 30 * MINUTE, last_error: null, confirmed_count: 5 },
  });
  // As in order: the read at minute 20 stopped listing the product, so the check no longer holds it.
  const droppedAfter = (minute: number) => ({
    ...filledAt(minute),
    check: { ...filledAt(minute).check, confirmed_count: 4 },
  });

  it.each(kinds)("date a sale before a read that dropped the %s at its own time", async (kind) => {
    await arrive(kind, [0]);
    const state = await arrive(kind, [30, 20, 5]);
    expect(state).toMatchObject(droppedAfter(5));
    expect(state.check!.confirmed).not.toHaveProperty([ids[kind]]);
    expect((await read(entry, pages[kind]({}), t0 + 40 * MINUTE)).result).toBe("blocked");
    expect(await health()).toMatchObject({ last_signal: "empty_previously_priced_page" });
  });

  it.each(kinds)("end the same when the read that dropped the %s is on time", async (kind) => {
    await arrive(kind, [0]);
    const state = await arrive(kind, [20, 30, 5]);
    expect(state).toMatchObject(droppedAfter(5));
    expect(state.check!.confirmed).not.toHaveProperty([ids[kind]]);
  });

  it.each(kinds)("fill the refused %s when no read dropped it", async (kind) => {
    await arrive(kind, [0]);
    expect(await arrive(kind, [30, 5])).toMatchObject(filledAt(5));
  });

  it.each(kinds)("fill the refused %s from a read after the one that dropped it", async (kind) => {
    await arrive(kind, [0]);
    const state = await arrive(kind, [30, 20, 25, 5]);
    // A late read confirms only what the check holds, and the late read at minute 20 dropped it.
    expect(state).toMatchObject(droppedAfter(25));
    expect(state.check!.confirmed).not.toHaveProperty([ids[kind]]);
  });

  it.each(kinds)("fill the %s when a read between refused it as well", async (kind) => {
    await arrive(kind, [0]);
    const bodies = { ...reads, 20: listed(refusedZero) };
    expect(await arrive(kind, [30, 20, 5], bodies)).toMatchObject(filledAt(5));
  });

  it.each(kinds)("date both of two refused %ss from an earlier sale", async (kind) => {
    const two = (a: unknown, b: unknown) => ({ ...others, a, b });
    const bodies = {
      0: two(full, full),
      5: two(sale, sale),
      20: { ...others, b: refusedZero },
      30: two(refusedZero, refusedZero),
    };
    await arrive(kind, [0], bodies);
    const state = await arrive(kind, [30, 20, 5], bodies);
    expect(state.price).toMatchObject(filledAt(5).price);
    const other = ids[kind].replace(/a$/, "b");
    expect(await current(other)).toMatchObject(filledAt(5).price);
    expect(state.check!.confirmed).not.toHaveProperty([ids[kind]]);
    expect(state.check!.confirmed).toMatchObject({ [other]: t0 + 5 * MINUTE });
  });

  it.each(kinds)("keep a confirmed %s when a late empty page bounds a new one", async (kind) => {
    const pair = (a: unknown, b?: unknown) => ({ a, ...(b !== undefined && { b }), c: null });
    const bodies = { 0: pair(full), 20: {}, 30: pair(refusedZero, refusedZero) };
    await arrive(kind, [0], bodies);
    const state = await arrive(kind, [30, 20], bodies);
    expect(state.check!.confirmed).toMatchObject({ [ids[kind]]: t0 });
    expect(state.check!.confirmed).not.toHaveProperty([ids[kind].replace(/a$/, "b")]);
    expect((await read(entry, pages[kind]({}), t0 + 40 * MINUTE)).result).toBe("blocked");
  });

  it.each(kinds)("date the sale of a %s that the first check refused", async (kind) => {
    expect((await arrive(kind, [30, 20, 5])).price).toMatchObject(filledAt(5).price);
  });

  it.each(kinds)("date the sale of a %s after an empty read before the first", async (kind) => {
    const bodies = { ...reads, 20: {} };
    expect((await arrive(kind, [30, 20, 5], bodies)).price).toMatchObject(filledAt(5).price);
  });

  it.each(kinds.flatMap((kind) => [[kind, [20, 30]] as const, [kind, [30, 20]] as const]))(
    "let an empty page follow the last priced %s being dropped, arriving %j",
    async (kind, order) => {
      const none = { b: null, c: null, d: null, e: null };
      const bodies = { 0: { a: full, ...none }, 20: none, 30: { a: refusedZero, ...none } };
      await arrive(kind, [0], bodies);
      await arrive(kind, [...order], bodies);
      expect((await read(entry, pages[kind]({}), t0 + 40 * MINUTE)).result).toBe("unchanged");
      expect(await health()).toBeNull();
    },
  );

  it.each(kinds)("do not take a late empty page as proof that the %s is gone", async (kind) => {
    const lone = (value: unknown) => ({ a: value, b: null, c: null, d: null, e: null });
    const bodies = { 0: lone(full), 20: {}, 30: lone(refusedZero) };
    await arrive(kind, [0], bodies);
    await arrive(kind, [30, 20], bodies);
    expect(await health()).toBeNull();
    expect((await read(entry, pages[kind]({}), t0 + 40 * MINUTE)).result).toBe("blocked");
    expect(await health()).toMatchObject({ last_signal: "empty_previously_priced_page" });
  });
});

describe("an empty game page after a refused zero", () => {
  const entry = eaDetailRequest(FIRST, US);
  const siblings = { b: null, c: null, d: null, e: null };
  const expectNoPause = async () => {
    expect(await health()).toBeNull();
    expect((await readGame(SECOND, { standard: sale }, t0 + 8 * MINUTE)).result).toBe("written");
    expect(fetched.at(-1)).toBe(eaDetailRequest(SECOND, US).key);
    expect(await current(`${SECOND}:standard`)).toMatchObject({ final_minor: 499 });
    expect(await history(`${SECOND}:standard`)).toEqual([[t0 + 8 * MINUTE, 499]]);
  };

  // Code from before this writer kept a refused product that the page had not confirmed, with the time of the read that
  // dropped it negated, or 0 if the page never confirmed it. Rows it wrote still hold those values.
  it.each(
    kinds.flatMap((kind) => [
      [kind, "the time it was dropped, negated", -(t0 + MINUTE)] as const,
      [kind, "0", 0] as const,
    ]),
  )("does not take a refused %s stored with %s for a price", async (kind, _name, stored) => {
    const page = pages[kind];
    await read(entry, page({ a: full, ...siblings }), t0);
    await read(entry, page(siblings), t0 + MINUTE);
    await env.DB.prepare(
      `UPDATE price_check SET confirmed = json_set(confirmed, '$."' || ?1 || '"', ?2) WHERE store = 'ea'`,
    )
      .bind(ids[kind], stored)
      .run();
    await read(entry, page({ a: refusedZero, ...siblings }), t0 + 2 * MINUTE);
    expect(await check(FIRST)).toMatchObject({
      confirmed: { [ids[kind]]: stored },
      confirmed_count: Object.keys(siblings).length,
    });
    expect((await read(entry, page({}), t0 + 3 * MINUTE)).result).toBe("unchanged");
    expect(await current(ids[kind])).toMatchObject({ final_minor: 1999, changed_at: t0 });
    await expectNoPause();
  });

  it.each(kinds)("does not pause other games when the %s had left the page", async (kind) => {
    const page = pages[kind];
    await read(entry, page({ a: full, ...siblings }), t0);
    await read(entry, page(siblings), t0 + MINUTE);
    const refused = await read(entry, page({ a: refusedZero, ...siblings }), t0 + 2 * MINUTE);
    expect(refused).toMatchObject({ result: "unchanged", rejected: 1 });
    expect((await read(entry, page({}), t0 + 3 * MINUTE)).result).toBe("unchanged");
    expect(await current(ids[kind])).toMatchObject({ final_minor: 1999, changed_at: t0 });
    expect(await history(ids[kind])).toEqual([[t0, 1999]]);
    await expectNoPause();
  });

  it.each(kinds)(
    "does not pause other games when the page never confirmed the %s",
    async (kind) => {
      const page = pages[kind];
      await read(entry, page({ a: full, ...siblings }), t0);
      await env.DB.prepare("DELETE FROM price_check").run();
      await read(entry, page({ a: refusedZero, ...siblings }), t0 + 2 * MINUTE);
      expect((await read(entry, page({}), t0 + 3 * MINUTE)).result).toBe("unchanged");
      expect(await current(ids[kind])).toMatchObject({ final_minor: 1999, changed_at: t0 });
      await expectNoPause();
    },
  );

  it.each(
    kinds.flatMap((kind) => [
      [kind, "was just confirmed", []] as const,
      [kind, "was confirmed before it was refused", [refusedZero]] as const,
      [kind, "came back after it was refused", [undefined, refusedZero, full]] as const,
    ]),
  )("still pauses the store when the %s %s", async (kind, _name, later) => {
    const page = pages[kind];
    const prices = [full, ...later];
    for (const [index, value] of prices.entries())
      await read(
        entry,
        page(value === undefined ? siblings : { a: value, ...siblings }),
        t0 + index * MINUTE,
      );
    expect(await health()).toBeNull();
    const at = t0 + prices.length * MINUTE;
    expect((await read(entry, page({}), at)).result).toBe("blocked");
    expect(await health()).toMatchObject({
      state: "blocked",
      last_signal: "empty_previously_priced_page",
      blocked_until: at + 15 * MINUTE,
    });
    expect((await readGame(SECOND, { standard: sale }, at + 5 * MINUTE)).result).toBe(
      "skipped_backoff",
    );
    expect(fetched).not.toContain(eaDetailRequest(SECOND, US).key);
    expect(await current(ids[kind])).toMatchObject({ final_minor: 1999, changed_at: t0 });
  });
});

describe("a late read of an EA list page", () => {
  const GAME = "f/game-4";
  const CA = { code: "ca", currency: "CAD" };
  const others = [full, full, full, full];
  const recheck = (prices: unknown[], minute: number, offset = 0) =>
    read(
      eaListingPage(US, offset, "recheck"),
      listing(prices),
      t0 + minute * MINUTE,
      undefined,
      "hot",
    );
  const stored = async () => ({
    price: (await env.DB.prepare("SELECT * FROM price_current ORDER BY region, product_id").all())
      .results,
    history: (await env.DB.prepare("SELECT * FROM game_price_snapshot ORDER BY 1, 2, 3, 4").all())
      .results,
    checks: (await env.DB.prepare("SELECT * FROM price_check ORDER BY region, check_key").all())
      .results,
  });

  const at = (minute: number, finalMinor: number) => [t0 + minute * MINUTE, finalMinor];
  const usRows = async (table: string) =>
    (
      await env.DB.prepare(
        `SELECT observed_at, final_minor FROM ${table} WHERE store = 'ea' AND region = 'us' AND product_id = ? ORDER BY 1, 2`,
      )
        .bind(GAME)
        .all<{ observed_at: number; final_minor: number }>()
    ).results.map((row) => [row.observed_at, row.final_minor]);
  // In order, the late sale at minute 5 is the change after minute 0, and a later confirmation at minute 20 ends it.
  const ended = { changes: 2, history: [at(0, 1999), at(5, 499), at(20, 1999)], points: [] };
  const current = { changes: 1, history: [at(0, 1999), at(5, 499)], points: [] };
  // Another page read the game at minute 5 as well, at another price.
  const conflict = { changes: 0, history: [at(0, 1999)], points: [at(5, 499), at(5, 1999)] };
  // The confirmation at minute 20 is no longer traced once that page refused and dropped the game, so the sale
  // cannot be ordered against it and stays a point.
  const unordered = { changes: 0, history: [at(0, 1999)], points: [at(5, 499)] };
  const outcomes: Record<string, { changes: number; history: number[][]; points: number[][] }> = {
    "confirmed it later": ended,
    "confirmed it at the same moment": conflict,
    "confirmed it at another offset": ended,
    "confirmed it and then stopped listing it": ended,
    "confirmed it, refused it and then stopped listing it": unordered,
    "confirmed it earlier": current,
    "refused it as well": current,
    "confirmed only other games": current,
    "confirmed it in another region": current,
  };

  // Games move between list pages, so a late read is ordered against every page of the region.
  it.each<[string, () => Promise<unknown>]>([
    ["confirmed it later", () => recheck([...others, full], 20)],
    ["confirmed it at the same moment", () => recheck([...others, full], 5)],
    ["confirmed it at another offset", () => recheck([...others, full], 20, 20)],
    [
      "confirmed it and then stopped listing it",
      async () => {
        await recheck([...others, full], 20);
        await recheck(others, 25);
      },
    ],
    [
      "confirmed it, refused it and then stopped listing it",
      async () => {
        await recheck([...others, full], 20);
        await recheck([...others, refusedZero], 22);
        await recheck(others, 25);
      },
    ],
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
            entry: eaListingPage(CA, 0),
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
  ])(
    "places a late sale as in order after a newer read refused the game and another page %s",
    async (_name, between) => {
      const list = (prices: unknown[], minute: number, release?: Promise<void>) =>
        read(eaListingPage(US, 0), listing(prices), t0 + minute * MINUTE, release, "full");
      await list([...others, full], 0);
      const { promise: release, resolve: finish } = Promise.withResolvers<void>();
      const late = list([...others, sale], 5, release);
      await list([...others, refusedZero], 10);
      await between();
      const before = await stored();
      finish();

      const { changes, ...kept } = outcomes[_name];
      expect((await late).changes).toBe(changes);
      expect({
        history: await usRows("game_price_snapshot"),
        points: await usRows("price_point"),
      }).toEqual(kept);
      if (changes === 0) expect((await stored()).price).toEqual(before.price);
    },
  );

  it("still counts after a newer read refused the only game on the page", async () => {
    const { promise: release, resolve: finish } = Promise.withResolvers<void>();
    const late = read(eaListingPage(US, 0), listing([sale]), t0 + 5 * MINUTE, release, "full");
    await read(eaListingPage(US, 0), listing([refusedZero]), t0 + 10 * MINUTE, undefined, "full");
    finish();
    expect((await late).changes).toBe(1);
    expect(await history("f/game-0")).toEqual([[t0 + 5 * MINUTE, 499]]);
  });
});

describe("a late read of an EA game page", () => {
  const [good, bad] = [`${FIRST}:good`, `${FIRST}:bad`];
  type Step = [minute: number, editions: Record<string, unknown>];

  /** A read from minute 5 has `bad` on sale and arrives after the steps. */
  async function lateAfter(steps: Step[], sweep?: SweepKind) {
    const { promise: release, resolve: finish } = Promise.withResolvers<void>();
    let late: ReturnType<typeof readGame> | undefined;
    for (const [minute, editions] of steps) {
      if (minute >= 5)
        late ??= readGame(FIRST, { good: full, bad: sale }, t0 + 5 * MINUTE, release);
      await read(
        eaDetailRequest(FIRST, US),
        detail(FIRST, editions),
        t0 + minute * MINUTE,
        undefined,
        sweep,
      );
    }
    const before = await check(FIRST);
    finish();
    return { changes: (await late!).changes, before };
  }
  const refused = { good: full, bad: refusedZero };
  const both = { good: full, bad: full };

  it.each<[string, Step[]]>([
    [
      "confirmed it since",
      [
        [0, both],
        [20, both],
        [30, refused],
      ],
    ],
    [
      "confirmed it at the same moment",
      [
        [0, both],
        [5, both],
        [30, refused],
      ],
    ],
    [
      "refused it and then stopped listing it",
      [
        [0, both],
        [10, refused],
        [25, { good: full }],
      ],
    ],
    [
      "confirmed it, stopped listing it and then refused it",
      [
        [0, both],
        [20, both],
        [25, { good: full }],
        [30, refused],
      ],
    ],
    [
      "did so twice",
      [
        [0, both],
        [20, both],
        [25, { good: full }],
        [30, refused],
        [35, { good: full }],
        [40, refused],
      ],
    ],
    [
      "refused it twice after it stopped listing it",
      [
        [0, both],
        [20, both],
        [25, { good: full }],
        [30, refused],
        [40, refused],
      ],
    ],
  ])("places a late sale of an edition as in order when the page %s", async (_name, steps) => {
    // In order, the sale at minute 5 follows minute 0. A confirmation at minute 20 ends it, and a later refusal keeps
    // it. Where the page has read the edition twice since, the sale cannot be ordered and stays a point. The page's
    // own read at minute 5 is the same read.
    const ordered: Record<string, { changes: number; history: number[][]; low: number }> = {
      "confirmed it since": {
        changes: 2,
        history: [
          [t0, 1999],
          [t0 + 5 * MINUTE, 499],
          [t0 + 20 * MINUTE, 1999],
        ],
        low: 499,
      },
      "refused it and then stopped listing it": {
        changes: 1,
        history: [
          [t0, 1999],
          [t0 + 5 * MINUTE, 499],
        ],
        low: 499,
      },
    };
    const expected = ordered[_name] ?? { changes: 0, history: [[t0, 1999]], low: 1999 };
    const { changes, before } = await lateAfter(steps);
    expect(changes).toBe(expected.changes);
    expect(await check(FIRST)).toEqual(before);
    expect(await current(bad)).toMatchObject({
      final_minor: expected.history.at(-1)![1],
      low_minor: expected.low,
    });
    expect(await history(bad)).toEqual(expected.history);
    const last = t0 + steps.at(-1)![0] * MINUTE;
    expect(before).toMatchObject({ last_success_at: last, confirmed: { [good]: last } });
  });

  it.each<[string, Step[], SweepKind | undefined]>([
    [
      "a detail message",
      [
        [0, both],
        [10, refused],
      ],
      undefined,
    ],
    [
      "a recheck message",
      [
        [0, both],
        [10, refused],
      ],
      "hot",
    ],
    [
      "a page that first listed the edition after the last check",
      [
        [0, { good: full }],
        [10, refused],
      ],
      undefined,
    ],
  ])("fills the refused edition after %s", async (_name, steps, sweep) => {
    const { changes } = await lateAfter(steps, sweep);
    expect(changes).toBe(1);
    expect(await current(bad)).toMatchObject({ final_minor: 499, changed_at: t0 + 5 * MINUTE });
    expect(await history(good)).toEqual([[t0, 1999]]);
    // A late read confirms only what the check already holds, so an edition it never held stays out.
    const held = steps[0][1].bad !== undefined;
    expect(await check(FIRST)).toEqual({
      checked_at: t0 + 10 * MINUTE,
      last_success_at: t0 + 10 * MINUTE,
      last_error: null,
      confirmed: { [good]: t0 + 10 * MINUTE, ...(held && { [bad]: t0 + 5 * MINUTE }) },
      confirmed_count: held ? 2 : 1,
    });
  });

  it("never dates an unconfirmed edition, even after it was dropped", async () => {
    await readGame(FIRST, both, t0);
    await readGame(FIRST, { good: full }, t0 + 25 * MINUTE);
    await readGame(FIRST, refused, t0 + 30 * MINUTE);
    const page = await check(FIRST);
    expect(page).toMatchObject({ confirmed_count: 1 });
    expect(page!.confirmed).not.toHaveProperty([bad]);
  });

  it("costs the same however many other pages the region has", async () => {
    const pageAt = async (minute: number, editions: Record<string, unknown>) => {
      const counter = countD1Usage(env.DB);
      const entry = eaDetailRequest(FIRST, US);
      const at = t0 + minute * MINUTE;
      await read(entry, detail(FIRST, editions), at, undefined, undefined, counter.db);
      return counter.usage().d1_rows_read;
    };
    const reads = async (from: number) => [
      await pageAt(from + 1, both),
      await pageAt(from + 10, refused),
      await pageAt(from + 5, { good: full, bad: sale }),
    ];
    await reads(0);
    const few = await reads(100);
    await env.DB.prepare(
      `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
       SELECT 'ea', 'us', 'ea:game:us:other/' || value, ?1, ?1, json_object('other/' || value, ?1), 1
       FROM json_each(?2)`,
    )
      .bind(t0 + 9_999 * MINUTE, JSON.stringify(Array.from({ length: 400 }, (_, index) => index)))
      .run();
    expect(await reads(200)).toEqual(few);
  });
});

describe("the page that owns an EA product", () => {
  const entry = eaDetailRequest(FIRST, US);

  it("is one game page for every edition and add-on, and none for a game on a list", () => {
    const body = JSON.parse(detail(FIRST, { standard: sale })) as Record<string, unknown>;
    body.addonsInfo = { items: [{ slug: "standard", price: full }] };
    const ids = eaAdapter.parseDetail!(JSON.stringify(body), US, entry).offers.map(
      ({ productId }) => productId,
    );
    expect(ids).toEqual([`${FIRST}:standard`, `${FIRST}/standard`]);
    const owned = eaAdapter.ownedProducts!;
    for (const id of ids) {
      expect(eaDetailRequest(id, US).key).toBe(entry.key);
      expect(owned(entry)!(id)).toBe(true);
      expect(owned(eaDetailRequest(SECOND, US))!(id)).toBe(false);
    }
    expect(owned(entry)!(FIRST)).toBe(false);
    expect(owned(eaListingPage(US, 0))).toBeUndefined();
    expect(owned(eaListingPage(US, 0, "recheck"))).toBeUndefined();
  });

  it("is reached by the recheck under the same key", () => {
    const next = eaAdapter.parseHotListing!(
      JSON.stringify({
        totalItems: 1,
        items: [{ slug: "first-game", franchiseSlug: "need-for-speed", price: sale }],
      }),
      US,
      eaListingPage(US, 0, "recheck"),
    ).next;
    expect(next).toEqual([entry]);
  });

  it("keeps no entry for a rejected edition that has no name of its own", async () => {
    const editions = Object.fromEntries(["a", "b", "c", "d"].map((slug) => [slug, sale]));
    await read(entry, detail(FIRST, { ...editions, "Bad Slug": sale }), t0);
    expect(Object.keys((await check(FIRST))!.confirmed as object)).not.toContain(FIRST);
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
    expect(await health()).toMatchObject({ last_signal: "parse_rate_3_of_4" });
  });
});
