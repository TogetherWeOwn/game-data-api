import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countD1Usage } from "../src/d1-usage";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { operatorStoreStatus } from "../src/prices/store-status";
import { readLastObservedSubscriptions } from "../src/prices/subscriptions";
import type { PlanEntry, PriceListingMessage } from "../src/prices/types";
import { handleQueue } from "../src/queue";
import { psnAdapter } from "../src/stores/psn/adapter";
import { xboxAdapter } from "../src/stores/xbox/adapter";
import { emeraldBrowseEntry, XBOX_MARKETS, XBOX_PASSES } from "../src/stores/xbox/plan";
import plusCatalog from "./fixtures/psn/product-en-us-plus-catalog.json";
import plusGrid from "./fixtures/psn/grid-en-us-ps5-page1.json";
import plusDiscount from "./fixtures/psn/product-en-us-plus-discount.json";
import plusTrial from "./fixtures/psn/product-en-us-plus-trial.json";
import { admin, migrate } from "./helpers";

const t0 = Date.parse("2026-12-02T12:00:00Z");
const next = t0 + 3 * HOUR_MS;
const [us] = XBOX_MARKETS;
const ULTIMATE = "GAME_PASS_ULTIMATE";
const PREMIUM = "GAME_PASS_PREMIUM";
const PC = "GAME_PASS_PC";
const [A, B, D, H, X] = ["A", "B", "D", "H", "X"].map((letter) => letter.repeat(12));

type Listing = "gamepass" | "sale";
type Page = Record<string, string[] | null>;

const passId = (name: string) => Object.keys(XBOX_PASSES).find((id) => XBOX_PASSES[id] === name);

function summary(productId: string, passes: string[] | null) {
  return {
    productId,
    title: `Synthetic ${productId}`,
    productKind: "GAME",
    ...(passes && { includedWithPassesProductIds: passes.map(passId) }),
    specificPrices: {
      purchaseable: [
        {
          eligibilityInfo: { eligibility: "None" },
          currency: "USD",
          listPrice: 29.99,
          msrp: 29.99,
        },
      ],
    },
  };
}

function snapshot(pages: Page[], total?: number): object[] {
  const sizes = pages.map((page) => Object.keys(page).length);
  const count = total ?? sizes.reduce((sum, size) => sum + size, 0);
  return pages.map((page, index) => ({
    channels: {
      BROWSE: {
        totalItems: count,
        encodedCT:
          index === pages.length - 1
            ? undefined
            : btoa(
                JSON.stringify({
                  HasMore: true,
                  SkipCount: sizes.slice(0, index + 1).reduce((sum, size) => sum + size, 0),
                  TotalCount: count,
                }),
              ),
      },
    },
    productSummaries: Object.entries(page).map(([id, passes]) => summary(id, passes)),
  }));
}

function page(entry: PlanEntry, sweepAt: number): PriceListingMessage {
  return {
    kind: "price.listing",
    store: "xbox",
    region: "us",
    entry,
    sweep: "hot",
    sweepAt,
    first: entry.key.endsWith(":p0"),
  };
}

const read = (
  message: PriceListingMessage,
  body: object | Response,
  at: number,
  db: D1Database = env.DB,
) =>
  refreshListingEntry(
    { ...env, DB: db },
    xboxAdapter,
    message,
    async () => (body instanceof Response ? body : Response.json(body)),
    () => at,
  );

async function sweep(
  bodies: object[],
  at: number,
  listing: Listing = "gamepass",
  db: D1Database = env.DB,
) {
  let queued: PlanEntry[] = [emeraldBrowseEntry(listing, us)];
  let changes = 0;
  for (const [index, body] of bodies.entries()) {
    const outcome = await read(page(queued[0], at), body, at + index * 1000, db);
    changes += outcome.changes;
    queued = outcome.next;
  }
  return { changes, queued };
}

const observed = (id: string, region = "us") =>
  readLastObservedSubscriptions(env.DB, "xbox", region, id);

const rows = async (table: string) =>
  (await env.DB.prepare(`SELECT * FROM ${table}`).all()).results;

const OBSERVATIONS = "product_subscription_observation";

beforeAll(migrate);

beforeEach(async () => {
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "price_refresh_day",
      "store_canary",
      "store_health",
      "listing_dispatch",
      "product_subscription_observation",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

it("records a game that joins at the same price without a new price snapshot", async () => {
  expect((await sweep(snapshot([{ [A]: null }]), t0, "sale")).changes).toBe(1);
  expect(await observed(A)).toEqual([]);
  expect((await sweep(snapshot([{ [A]: [PC, ULTIMATE] }]), next)).changes).toBe(0);
  expect(await observed(A)).toEqual([
    { subscription: PC, first_observed_at: next, last_observed_at: next },
    { subscription: ULTIMATE, first_observed_at: next, last_observed_at: next },
  ]);
  expect(await rows("game_price_snapshot")).toEqual([
    expect.objectContaining({ observed_at: t0, final_minor: 2999 }),
  ]);
  expect(await rows("price_current")).toEqual([expect.objectContaining({ changed_at: t0 })]);
});

it("keeps a hidden game's times when a join offsets a departure in the store's count", async () => {
  await sweep(
    snapshot([{ [A]: [ULTIMATE], [B]: [ULTIMATE], [D]: [ULTIMATE], [H]: [ULTIMATE] }]),
    t0,
  );
  const { queued } = await sweep(
    snapshot(
      [
        { [A]: [ULTIMATE], [D]: [ULTIMATE] },
        { [B]: [ULTIMATE], [X]: [ULTIMATE] },
      ],
      4,
    ),
    next,
  );
  expect(queued).toEqual([]);
  expect(await observed(H)).toEqual([
    { subscription: ULTIMATE, first_observed_at: t0, last_observed_at: t0 },
  ]);
  expect(await observed(D)).toEqual([
    { subscription: ULTIMATE, first_observed_at: t0, last_observed_at: next },
  ]);
  expect(await observed(X)).toEqual([
    { subscription: ULTIMATE, first_observed_at: next + 1000, last_observed_at: next + 1000 },
  ]);
});

it("keeps 199 missing games at their last observation when a listing drops from 200 to 1", async () => {
  const ids = Array.from({ length: 200 }, (_, index) => `P${String(index).padStart(11, "0")}`);
  const pages = Array.from({ length: 8 }, (_, index) =>
    Object.fromEntries(ids.slice(index * 25, index * 25 + 25).map((id) => [id, [ULTIMATE]])),
  );
  await sweep(snapshot(pages), t0);
  const before = await rows(OBSERVATIONS);
  expect(before).toHaveLength(200);
  await sweep(snapshot([{ [ids[0]]: [ULTIMATE] }]), next);
  expect(await rows(OBSERVATIONS)).toEqual(
    before.map((row) => (row.product_id === ids[0] ? { ...row, last_observed_at: next } : row)),
  );
});

it("keeps a PC-only game seen on sale when the Ultimate listing does not have it", async () => {
  await sweep(snapshot([{ [A]: [PC] }]), t0, "sale");
  await sweep(snapshot([{ [B]: [ULTIMATE] }]), next);
  expect(await observed(A)).toEqual([
    { subscription: PC, first_observed_at: t0, last_observed_at: t0 },
  ]);
});

it("times each tier by its own observations", async () => {
  await sweep(snapshot([{ [A]: [PC, ULTIMATE] }]), t0);
  await sweep(snapshot([{ [A]: [PREMIUM, ULTIMATE] }]), next);
  expect(await observed(A)).toEqual([
    { subscription: PC, first_observed_at: t0, last_observed_at: t0 },
    { subscription: PREMIUM, first_observed_at: next, last_observed_at: next },
    { subscription: ULTIMATE, first_observed_at: t0, last_observed_at: next },
  ]);
  expect(await observed(A, "gb")).toEqual([]);
});

it("refreshes nothing from a read that does not report the subscription", async () => {
  await sweep(snapshot([{ [A]: [ULTIMATE] }]), t0);
  await sweep(snapshot([{ [A]: null }]), next);
  await sweep(snapshot([{ [A]: [] }]), next + HOUR_MS);
  await sweep(snapshot([{}]), next + 2 * HOUR_MS);
  const entry = emeraldBrowseEntry("gamepass", us);
  const failed = await read(
    page(entry, next + 3 * HOUR_MS),
    new Response("", { status: 500 }),
    next + 3 * HOUR_MS,
  );
  expect(failed.result).toBe("blocked");
  expect(await observed(A)).toEqual([
    { subscription: ULTIMATE, first_observed_at: t0, last_observed_at: t0 },
  ]);
});

it.each([
  ["price check", "price_check"],
  ["observation", OBSERVATIONS],
  ["observation count", "price_refresh_day"],
])(
  "rolls prices and observations back together when the %s fails, then a retry stores both",
  async (_, table) => {
    const message = page(emeraldBrowseEntry("gamepass", us), t0);
    const [body] = snapshot([{ [A]: [ULTIMATE] }]);
    await env.DB.exec(
      `CREATE TRIGGER fail_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`,
    );
    try {
      await expect(read(message, body, t0)).rejects.toThrow("synthetic failure");
    } finally {
      await env.DB.exec("DROP TRIGGER fail_write");
    }
    for (const name of [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "price_refresh_day",
      OBSERVATIONS,
    ])
      expect(await rows(name)).toEqual([]);

    await read(message, body, t0 + 1000);
    expect(await rows("price_current")).toHaveLength(1);
    expect(await observed(A)).toEqual([
      { subscription: ULTIMATE, first_observed_at: t0 + 1000, last_observed_at: t0 + 1000 },
    ]);
  },
);

it("changes nothing on a duplicate delivery and never moves the last observation back", async () => {
  const [body] = snapshot([{ [A]: [ULTIMATE] }]);
  const entry = emeraldBrowseEntry("gamepass", us);
  await read(page(entry, next), body, next);
  const before = await rows(OBSERVATIONS);
  await read(page(entry, next), body, next);
  expect(await rows(OBSERVATIONS)).toEqual(before);
  await read(page(entry, t0), body, t0);
  expect(await observed(A)).toEqual([
    { subscription: ULTIMATE, first_observed_at: t0, last_observed_at: next },
  ]);
  await read(page(entry, t0), body, t0 + 1000);
  expect(await observed(A)).toEqual([
    { subscription: ULTIMATE, first_observed_at: t0, last_observed_at: next },
  ]);
});

it("records PlayStation Plus catalog inclusion but not a member discount or a trial", async () => {
  for (const fixture of [plusCatalog, plusDiscount, plusTrial]) {
    await refreshListingEntry(
      env,
      psnAdapter,
      {
        kind: "price.detail",
        store: "psn",
        region: "us",
        entry: psnAdapter.detailRequest(fixture.data.productRetrieve.id, us),
        sweepAt: t0,
      },
      async () => Response.json(fixture),
      () => t0,
    );
  }
  const { results } = await env.DB.prepare(
    `SELECT p.product_id, p.final_minor, o.subscription FROM price_current p
     LEFT JOIN product_subscription_observation o USING (store, region, product_id)
     WHERE store = 'psn' ORDER BY p.final_minor`,
  ).all();
  expect(results).toEqual([
    { product_id: plusTrial.data.productRetrieve.id, final_minor: 599, subscription: null },
    {
      product_id: plusCatalog.data.productRetrieve.id,
      final_minor: 1499,
      subscription: "PS_PLUS_EXTRA",
    },
    { product_id: plusDiscount.data.productRetrieve.id, final_minor: 2999, subscription: null },
  ]);
});

describe("a PlayStation product page with a tier offer", () => {
  const { id } = plusCatalog.data.productRetrieve;
  const EXTRA = "PS_PLUS_EXTRA";
  const SALE = { discountedPrice: "$7.49", discountedValue: 749, discountText: "-50%" };

  const later = next + 3 * HOUR_MS;

  const productBody = (purchase: object, tier: object) => {
    const body = structuredClone(plusCatalog);
    for (const { type, price } of body.data.productRetrieve.webctas)
      Object.assign(price, type === "ADD_TO_CART" ? purchase : tier);
    return body;
  };
  const message = (sweepAt: number, code = "us") => ({
    kind: "price.detail" as const,
    store: "psn" as const,
    region: code,
    entry: psnAdapter.detailRequest(
      id,
      psnAdapter.regions.find((candidate) => candidate.code === code)!,
    ),
    sweepAt,
  });
  const readProduct = (at: number, purchase: object, tier: object, code = "us") =>
    refreshListingEntry(
      env,
      psnAdapter,
      message(at, code),
      async () => Response.json(productBody(purchase, tier)),
      () => at,
    );
  const tiers = (code = "us") => readLastObservedSubscriptions(env.DB, "psn", code, id);
  const seen = (first: number, last = first) => [
    { subscription: EXTRA, first_observed_at: first, last_observed_at: last },
  ];
  const storedPrices = async () => [
    ...(await rows("price_current")),
    ...(await rows("game_price_snapshot")),
  ];
  const clear = () =>
    env.DB.batch(
      ["price_current", "game_price_snapshot", "price_check", OBSERVATIONS].map((table) =>
        env.DB.prepare(`DELETE FROM ${table}`),
      ),
    );

  describe.each([
    ["shows its full price in another currency", { basePrice: "R$14.99" }],
    ["shows zero in another currency", { discountedPrice: "R$0.00" }],
    ["names another currency", { currencyCode: "CAD" }],
  ])("that %s", (_, otherCurrency) => {
    it.each([
      ["a flat price", {}, 1499],
      ["a changed price", SALE, 749],
    ])("stores %s and no tier observation", async (_name, purchase, minor) => {
      await readProduct(t0, {}, {});
      await readProduct(next, purchase, {});
      const expected = (await storedPrices()).map((row) => ({ ...row, source_ref: null }));
      await clear();

      await readProduct(t0, {}, {});
      expect(await readProduct(next, purchase, otherCurrency)).toMatchObject({ rejected: 0 });
      expect(await tiers()).toEqual(seen(t0));
      expect((await storedPrices()).map((row) => ({ ...row, source_ref: null }))).toEqual(expected);
      expect(await rows("price_current")).toEqual([
        expect.objectContaining({ final_minor: minor }),
      ]);
      await clear();

      await readProduct(t0, purchase, otherCurrency);
      expect(await tiers()).toEqual([]);
      expect(await rows("price_current")).toEqual([
        expect.objectContaining({ final_minor: minor }),
      ]);
    });
  });

  it.each([
    ["Included", {}],
    ["another word", { discountedPrice: "Incluido" }],
    ["$0.00", { discountedPrice: "$0.00" }],
    ["$0.00 without a value", { discountedPrice: "$0.00", discountedValue: null }],
    ["a null currency code", { currencyCode: null }],
    ["no currency code", { currencyCode: undefined }],
    ["a lower-case currency code", { currencyCode: "usd" }],
  ])("keeps a tier shown with %s", async (_, tier) => {
    await readProduct(t0, {}, tier);
    await readProduct(next, {}, tier);
    expect(await tiers()).toEqual(seen(t0, next));
    await readProduct(later, SALE, tier);
    expect(await tiers()).toEqual(seen(t0, later));
  });

  describe.each<[object]>([
    [{ currencyCode: 840 }],
    [{ currencyCode: ["USD"] }],
    [{ currencyCode: {} }],
    [{ currencyCode: true }],
    [{ currencyCode: "" }],
    [{ basePrice: 1499 }],
    [{ basePriceValue: "1499" }],
    [{ isFree: "false" }],
    [{ discountText: 42 }],
    [{ endTime: 123 }],
    [{ basePrice: "R$１４.９９" }],
    [{ basePrice: "R$١٤.٩٩" }],
    [{ discountedPrice: 0 }],
    [{ upsellText: 5 }],
    [{ serviceBranding: "PS_PLUS" }],
    [{ serviceBranding: ["PS_PLUS", 5] }],
    [{ isTiedToSubscription: "true" }],
  ])("with %j", (malformed) => {
    const saved = async () => ({
      current: await rows("price_current"),
      history: (await rows("game_price_snapshot")).map((row) => row.final_minor).sort(),
    });

    it("stores the sale and keeps the tier at its last valid read", async () => {
      await readProduct(t0, {}, {});
      await readProduct(next, {}, {});
      expect(await readProduct(later, SALE, malformed)).toMatchObject({ rejected: 0 });
      expect(await saved()).toEqual({
        current: [expect.objectContaining({ final_minor: 749, low_minor: 749 })],
        history: [1499, 749],
      });
      expect(await tiers()).toEqual(seen(t0, next));
    });

    it.each([
      ["flat", {}, 1499],
      ["sale", SALE, 749],
    ])("stores a first %s price and no tier", async (_, purchase, minor) => {
      await readProduct(t0, purchase, malformed);
      expect(await saved()).toEqual({
        current: [expect.objectContaining({ final_minor: minor, low_minor: minor })],
        history: [minor],
      });
      expect(await tiers()).toEqual([]);
    });

    it("still stores another tier on the page", async () => {
      const body = productBody(SALE, malformed);
      const { webctas } = body.data.productRetrieve;
      const [other] = structuredClone(plusCatalog).data.productRetrieve.webctas.filter(
        ({ type }) => type !== "ADD_TO_CART",
      );
      Object.assign(other.price, { serviceBranding: ["EA_ACCESS"], upsellText: "EA Play" });
      webctas.push(other);
      await refreshListingEntry(
        env,
        psnAdapter,
        message(t0),
        async () => Response.json(body),
        () => t0,
      );
      expect(await tiers()).toEqual([
        { subscription: "EA_PLAY", first_observed_at: t0, last_observed_at: t0 },
      ]);
    });

    it("acknowledges four deliveries of the sale without a retry", async () => {
      await env.DB.prepare(
        `INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
         VALUES ('psn', ?1, ?1, 6, 6, ?1)`,
      )
        .bind(t0)
        .run();
      await readProduct(t0, {}, {});
      const settled: string[] = [];
      for (const attempts of [1, 2, 3, 4])
        await handleQueue(
          {
            queue: "test",
            messages: [
              {
                id: `delivery-${attempts}`,
                body: message(next),
                attempts,
                timestamp: new Date(next),
                ack: () => settled.push("ack"),
                retry: () => settled.push("retry"),
              },
            ],
          } as unknown as MessageBatch<unknown>,
          env,
          {
            fetcher: () => Promise.reject(new Error("offline")),
            now: () => next,
            fetchEntry: async () => Response.json(productBody(SALE, malformed)),
          },
        );
      expect(settled).toEqual(["ack", "ack", "ack", "ack"]);
      expect(await saved()).toEqual({
        current: [expect.objectContaining({ final_minor: 749, low_minor: 749 })],
        history: [1499, 749],
      });
      expect(await tiers()).toEqual(seen(t0));
    });
  });

  it.each([
    { currencyCode: 840 },
    { discountedPrice: 1079 },
    { serviceBranding: "PS_PLUS" },
    { serviceBranding: {} },
  ])("stores the price beside a member offer with %j", async (malformed) => {
    const body = structuredClone(plusDiscount);
    const { id: discounted, webctas } = body.data.productRetrieve;
    const read = (at: number) =>
      refreshListingEntry(
        env,
        psnAdapter,
        { ...message(at), entry: psnAdapter.detailRequest(discounted, psnAdapter.regions[0]) },
        async () => Response.json(body),
        () => at,
      );
    await read(t0);
    const price = async () =>
      (await rows("price_current")).map(({ final_minor, initial_minor }) => ({
        final_minor,
        initial_minor,
      }));
    const [sound] = await price();
    await clear();
    Object.assign(webctas.find(({ type }) => type === "UPSELL_PS_PLUS_DISCOUNT")!.price, malformed);
    expect(await read(t0)).toMatchObject({ rejected: 0 });
    expect(await price()).toEqual([sound]);
    expect(await rows(OBSERVATIONS)).toEqual([]);
  });

  it.each([
    ["gb", "GBP", "£14.99", 1499, "£0.00"],
    ["de", "EUR", "14,99 €", 1499, "0,00 €"],
    ["jp", "JPY", "¥1,499", 1499, "¥0"],
    ["kr", "KRW", "14,990원", 14990, "0원"],
  ])("keeps a tier in %s", async (code, currencyCode, full, value, zero) => {
    const amounts = { currencyCode, basePrice: full, basePriceValue: value };
    await readProduct(
      t0,
      { ...amounts, discountedPrice: full, discountedValue: value },
      { ...amounts, discountedPrice: zero },
      code,
    );
    expect(await tiers(code)).toEqual(seen(t0));
  });
});

describe("a PlayStation listing page", () => {
  const { products } = plusGrid.data.categoryGridRetrieve;
  const { id } = products.find(({ price }) => price.upsellText === "Extra")!;
  const region = psnAdapter.regions[0];

  const readPage = (at: number, upsell: object) => {
    const body = structuredClone(plusGrid);
    const grid = body.data.categoryGridRetrieve;
    Object.assign(grid.pageInfo, { isLast: true, totalCount: products.length });
    Object.assign(grid.products.find((product) => product.id === id)!.price, upsell);
    return refreshListingEntry(
      { ...env, REFRESH_QUEUE: { send: async () => {} } as unknown as Queue },
      psnAdapter,
      {
        kind: "price.listing",
        store: "psn",
        region: "us",
        entry: psnAdapter.listingPlan(region)[1],
        sweep: "full",
        sweepAt: at,
        first: true,
      },
      async () => Response.json(body),
      () => at,
    );
  };
  const prices = async () =>
    (await rows("price_current")).map(({ product_id, status, final_minor }) => ({
      product_id,
      status,
      final_minor,
    }));

  it.each([
    { isFree: "false" },
    { isTiedToSubscription: "true" },
    { serviceBranding: 123 },
    { discountText: 0 },
    { upsellText: 5 },
    { upsellServiceBranding: "PS_PLUS" },
    { upsellServiceBranding: {} },
    { upsellServiceBranding: ["PS_PLUS", 5] },
  ])("stores every price and no tier beside %j", async (malformed) => {
    await readPage(t0, {});
    const sound = await prices();
    expect(sound).toHaveLength(products.length);
    expect(await readPage(next, malformed)).toMatchObject({ rejected: 0 });
    expect(await prices()).toEqual(sound);
    expect(await readLastObservedSubscriptions(env.DB, "psn", "us", id)).toEqual([
      { subscription: "PS_PLUS_EXTRA", first_observed_at: t0, last_observed_at: t0 },
    ]);

    await env.DB.batch(
      ["price_current", "game_price_snapshot", "price_check", OBSERVATIONS].map((table) =>
        env.DB.prepare(`DELETE FROM ${table}`),
      ),
    );
    await readPage(t0, malformed);
    expect(await prices()).toEqual(sound);
    expect(await rows(OBSERVATIONS)).toEqual([]);
  });

  it("only renews a free game's tier for displays in the region's currency", async () => {
    const free = { isFree: true, basePrice: "$0.00", discountedPrice: "$0.00" };
    await readPage(t0, free);
    await readPage(next, { ...free, basePrice: "R$０.００" });
    await readPage(next + HOUR_MS, { ...free, discountedPrice: "R$٠.٠٠" });
    expect(await readLastObservedSubscriptions(env.DB, "psn", "us", id)).toEqual([
      { subscription: "PS_PLUS_EXTRA", first_observed_at: t0, last_observed_at: t0 },
    ]);
  });
});

describe("admin D1 estimate", () => {
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;

  async function usage() {
    const response = await admin("/v1/prices/status?days=1");
    const { days } = await response.json<{ days: Record<string, number | string>[] }>();
    const row = days.find((day) => day.store === "xbox");
    const value = (name: string) => Number(row?.[name] ?? 0);
    return {
      total: value("d1RowsWritten"),
      price: value("priceRowsWritten"),
      check: value("checkRowsWritten"),
      counter: value("counterRowsWritten"),
      changes: value("changes"),
    };
  }

  it("adds one write per observation when 700 games are read again at flat prices", async () => {
    const PAGES = 28;
    const tiers = [ULTIMATE, PREMIUM, PC];
    const bodies = (passes: string[] | null) =>
      snapshot(
        Array.from({ length: PAGES }, (_, index) =>
          Object.fromEntries(
            Array.from({ length: 25 }, (_, item) => [
              `P${String(index * 25 + item).padStart(11, "0")}`,
              passes,
            ]),
          ),
        ),
      );
    const run = async (passes: string[] | null, at: number) => {
      const before = await usage();
      const counted = countD1Usage(env.DB);
      expect((await sweep(bodies(passes), at, "gamepass", counted.db)).queued).toEqual([]);
      const after = await usage();
      return {
        actual: counted.usage().d1_rows_written,
        total: after.total - before.total,
        price: after.price - before.price,
        check: after.check - before.check,
        counter: after.counter - before.counter,
        changes: after.changes - before.changes,
      };
    };
    await run(tiers, today);
    const without = await run(null, today + HOUR_MS);
    const flat = await run(tiers, today + 2 * HOUR_MS);
    expect(flat).toEqual({
      ...without,
      // Each page also saves its own count, so the estimate moves by exactly what D1 wrote.
      actual: without.actual + 2100 + PAGES,
      total: without.total + 2100 + PAGES,
      counter: without.counter + PAGES,
    });
    expect(flat).toMatchObject({ price: 0, check: PAGES, changes: 0 });
  });

  it("counts a duplicate's zero writes and a failed batch's none", async () => {
    const message = page(emeraldBrowseEntry("gamepass", us), today);
    const [body] = snapshot([{ [A]: [PC, ULTIMATE] }]);
    const observations = ({ total, price, check, counter }: Awaited<ReturnType<typeof usage>>) =>
      total - price - check - counter;

    await env.DB.exec(
      "CREATE TRIGGER fail_write BEFORE INSERT ON product_subscription_observation BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END",
    );
    try {
      await expect(read(message, body, today)).rejects.toThrow("synthetic failure");
    } finally {
      await env.DB.exec("DROP TRIGGER fail_write");
    }
    expect((await usage()).total).toBe(0);

    await read(message, body, today + 1000);
    expect(observations(await usage())).toBe(2);
    await read(message, body, today + 1000);
    expect(observations(await usage())).toBe(2);
    // One row for each read's counters and one for the first read's observations.
    expect((await usage()).counter).toBe(3);
  });

  it.each([
    ["no subscriptions", null],
    ["three subscriptions", [ULTIMATE, PREMIUM, PC]],
  ])("reports two of three refresh attempts as successful with %s", async (_, passes) => {
    const entry = emeraldBrowseEntry("gamepass", us);
    const [body] = snapshot([{ [A]: passes }]);
    for (const at of [today, today + 1000]) await read(page(entry, at), body, at);
    const at = today + 2000;
    const failed = await read(page(entry, at), new Response("", { status: 500 }), at);
    expect(failed.result).toBe("blocked");

    const { stores } = await operatorStoreStatus(env, today);
    const { refresh_attempts_today, refresh_success_rate_today } = stores.find(
      ({ store }) => store === "xbox",
    )!;
    expect({ refresh_attempts_today, refresh_success_rate_today }).toEqual({
      refresh_attempts_today: 3,
      refresh_success_rate_today: 2 / 3,
    });
  });

  it("adds one counter row for a queue batch and one for each page that writes observations", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('xbox', ?1, ?1)",
    )
      .bind(today)
      .run();
    const bodies: Record<string, object> = {
      sale: snapshot([{ [A]: [PC], [B]: null }])[0],
      gamepass: snapshot([{ [A]: [PC, ULTIMATE], [D]: [ULTIMATE] }])[0],
    };
    const acked: string[] = [];
    const deliver = (at: number) =>
      handleQueue(
        {
          queue: "test",
          messages: (["sale", "gamepass"] as const).map((listing) => ({
            id: listing,
            body: page(emeraldBrowseEntry(listing, us), at),
            attempts: 1,
            timestamp: new Date(at),
            ack: () => acked.push(listing),
            retry: () => {},
          })),
        } as unknown as MessageBatch<unknown>,
        env,
        {
          fetcher: (url) => fetch(url),
          now: () => at,
          fetchEntry: async (entry) => Response.json(bodies[entry.key.split(":")[1]]),
        },
      );
    await deliver(today);
    const first = await usage();
    await deliver(today + HOUR_MS);
    const second = await usage();
    expect(acked).toEqual(["sale", "gamepass", "sale", "gamepass"]);
    expect(second.price - first.price).toBe(0);
    expect(second.check - first.check).toBe(2);
    expect(second.counter - first.counter).toBe(1 + 2);
    // A's PC tier is observed at the same time by both pages, so it is written once.
    expect(second.total - first.total).toBe(2 + (1 + 2) + 3);
  });
});
