import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bucketCheckKey, bucketOf, HOUR_MS, sha256Hex } from "../src/prices/engine";
import { steamCheckKeys } from "../src/prices/heat";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import type { StoreAdapter } from "../src/prices/types";
import { xboxAdapter } from "../src/stores/xbox/adapter";
import { emeraldBrowseEntry, XBOX_MARKETS } from "../src/stores/xbox/plan";
import { call, createAccount, migrate } from "./helpers";

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

const FULL = 2400;
const SALE = 1199; // crosses the $12 target alert
const day = Math.ceil((Date.now() + 2 * HOUR_MS) / HOUR_MS) * HOUR_MS;
type Store = "steam" | "xbox";
interface Reading {
  reader: "bucket" | "hot" | "warm" | "side";
  at: number;
  final: number;
  saleEndsAt?: number;
  currency?: string;
}

// The keys the real callers use: Steam's bucket and HOT keys with refreshBucket's cross-check keys,
// and Xbox's display-catalog bucket against its HOT emerald sale browse page.
function caller(store: Store, product: string, reader: Reading["reader"]) {
  // A reader outside the buckets. No other reader names its check, but every batch read looks through such checks.
  if (reader === "side")
    return {
      adapter: (store === "steam" ? steamAdapter : xboxAdapter) as StoreAdapter,
      checkKey: `side:${store}`,
      crossCheckKeys: () => [],
    };
  if (store === "steam") {
    const keys = steamCheckKeys(product);
    const checkKey = keys[reader === "bucket" ? 0 : reader === "hot" ? 1 : 2];
    return {
      adapter: steamAdapter as StoreAdapter,
      checkKey,
      crossCheckKeys: (id: string) => steamCheckKeys(id).filter((key) => key !== checkKey),
    };
  }
  return {
    adapter: xboxAdapter as StoreAdapter,
    checkKey:
      reader === "bucket"
        ? bucketCheckKey(bucketOf(product))
        : emeraldBrowseEntry(reader === "hot" ? "sale" : "gamepass", XBOX_MARKETS[0]).key,
  };
}

let key = "";
async function verifiedAlert(store: Store) {
  const created = await call("/v1/price-alerts", {
    method: "POST",
    key,
    body: JSON.stringify({
      endpoint: "https://hooks.example.com/price",
      region: "us",
      currency: "USD",
      store,
      targetMinor: 1200,
    }),
  });
  const { data, challenge } = await created.json<{ data: { id: string }; challenge: string }>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com")
      return Response.json({
        Status: 0,
        Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.215.14" }] : [],
      });
    return new Response(null, { headers: { "X-GDA-Webhook-Challenge": challenge } });
  });
  expect((await call(`/v1/price-alerts/${data.id}/verify`, { method: "POST", key })).status).toBe(
    200,
  );
  vi.restoreAllMocks();
}

async function read(
  store: Store,
  product: string,
  reading: Reading,
  options: {
    db?: D1Database;
    rejected?: boolean;
    // The response lists only another product, as when this one leaves the page or bucket.
    missing?: boolean;
    offers?: boolean;
    restricted?: boolean;
    affiliate?: boolean;
    // Another product read in the same response at the same price, or this one listed again.
    alongside?: string;
    // The price the response lists before the reading's own, for a product it lists twice.
    listedFirst?: number;
    // The member quote: undefined when the response omits it, null when it shows none.
    member?: { program: string; priceMinor: number; endsAt: number | null } | null;
  } = {},
) {
  const raw = [
    {
      url: "https://store.example/prices",
      body: `${store}:${product}:${reading.reader}:${reading.final}:${reading.at}`,
    },
  ];
  const { adapter, ...keys } = caller(store, product, reading.reader);
  const offer = {
    productId: product,
    status: "priced" as const,
    currency: reading.currency ?? "USD",
    initialMinor: FULL,
    finalMinor: reading.final,
    discountPercent: Math.round(((FULL - reading.final) * 100) / FULL),
    ...(reading.saleEndsAt !== undefined && { saleEndsAt: reading.saleEndsAt }),
    ...(options.member !== undefined && { member: options.member }),
  };
  // A restricted reader's prices are stored but never public.
  // An affiliate feed's prices are stored but kept out of public history and lows the same way.
  const reader = options.restricted
    ? { ...adapter, apiSellable: false }
    : options.affiliate
      ? { ...adapter, route: "affiliate_feed" as const }
      : adapter;
  const applied = await applyOffers({ ...env, DB: options.db ?? env.DB }, reader, {
    ...keys,
    region: "us",
    // A rejected product stays in the response but is not confirmed. A read without offers confirms the
    // product without storing a body, as an unchanged identity listing does.
    unconfirmedIds: options.rejected ? [product] : [],
    ...(options.offers === false && { confirmedIds: [product] }),
    fetchedAt: reading.at,
    rawResponses: raw,
    bodyHash: await sha256Hex(JSON.stringify(raw)),
    offers:
      options.rejected || options.offers === false
        ? []
        : [
            ...(options.listedFirst === undefined
              ? []
              : [
                  {
                    ...offer,
                    finalMinor: options.listedFirst,
                    discountPercent: 0,
                    saleEndsAt: undefined,
                  },
                ]),
            options.missing ? { ...offer, productId: `${product}0` } : offer,
            ...(options.alongside === undefined
              ? []
              : [{ ...offer, productId: options.alongside }]),
          ],
  });
  const response = await call(`/v1/prices/${store}/${product}?region=us`, {
    key,
    origin: `https://${crypto.randomUUID()}.test`,
  });
  const { prices } = await response.json<{
    prices: { price: { finalMinor: number } | null; provenance: { fetchedAt: string } }[];
  }>();
  const shown = prices?.[0];
  return {
    applied,
    // A restricted reader's price is never public, so there may be no current price, or only its store link.
    current:
      shown === undefined || shown.price === null
        ? "none@0"
        : `${shown.price.finalMinor}@${Date.parse(shown.provenance.fetchedAt) - day}`,
  };
}

interface Exported {
  observedAt: string;
  saleEndsAt: string | null;
  price: { currency: string; finalMinor: number };
  provenance: { store: string; route: string | null; fetchStep: string | null; sourceRef: string };
  conflict?: boolean;
}

// What a customer sees afterwards: the history route, the alerts it raised and the hourly export
// rebuilt from that history, where an hour without a recorded observation stays unknown. A point is an
// observation at its own time that holds for no period, so it fills only its own hour.
async function outputs(store: Store, product: string, base: number) {
  const response = await call(`/v1/prices/${store}/${product}/history?region=us`, {
    key,
    origin: `https://${crypto.randomUUID()}.test`,
  });
  const exported = await response.json<{ changes: Exported[]; points?: Exported[] }>();
  if (!response.ok) throw new Error(`history ${response.status}: ${JSON.stringify(exported)}`);
  const history = exported.changes
    .map((change) => ({ at: Date.parse(change.observedAt) - base, final: change.price.finalMinor }))
    .toReversed();
  const points = (exported.points ?? [])
    .map((point) => ({
      at: Date.parse(point.observedAt) - base,
      final: point.price.finalMinor,
      ends: point.saleEndsAt === null ? null : Date.parse(point.saleEndsAt) - base,
      conflict: point.conflict,
      source: point.provenance.sourceRef,
    }))
    .toReversed();
  const { results: alerts } = await env.DB.prepare(
    "SELECT previous_minor, final_minor, observed_at - ? AS at FROM price_alert_drops WHERE product_id = ? ORDER BY observed_at",
  )
    .bind(base, product)
    .all();
  const observed = [
    ...history.map(({ at, final }) => ({ at, label: `${final}` })),
    ...points.map(({ at, final }) => ({ at, label: `${final} point` })),
  ].toSorted((a, b) => a.at - b.at);
  const hourly = [0, 1, 2, 3, 4, 5].map((hour) => {
    const seen = observed.filter(({ at }) => at >= hour * HOUR_MS && at < (hour + 1) * HOUR_MS);
    return seen.length === 0 ? "unknown" : seen.map(({ label }) => label).join("/");
  });
  return { history, points, alerts, hourly };
}

const readings = (hot: number, bucket: number): Reading[] => [
  { reader: "bucket", at: 0, final: FULL },
  { reader: "hot", at: HOUR_MS, final: hot },
  { reader: "bucket", at: HOUR_MS + 5_000, final: bucket },
  { reader: "hot", at: 5 * HOUR_MS, final: SALE },
];

let next = 0;
async function replay(store: Store, events: Reading[], order: number[]) {
  next += 1;
  const product =
    store === "steam" ? String(9_100_000 + next) : `9NLATE${String(next).padStart(6, "0")}`;
  const base = day + next * 24 * HOUR_MS;
  const shifted = (event: Reading) => ({ ...event, at: base + event.at });
  const seen = [];
  for (const index of order) seen.push(await read(store, product, shifted(events[index])));
  const shift = base - day;
  return {
    product,
    base,
    current: seen.map(({ current }) => {
      const [final, at] = current.split("@");
      return `${final}@${Number(at) - shift}`;
    }),
    changes: seen.map(({ applied }) => applied.changes),
    ...(await outputs(store, product, base)),
  };
}

const IN_ORDER = [0, 1, 2, 3];
const HOT_COMMITS_LATE = [0, 2, 1, 3];

describe.each<Store>(["steam", "xbox"])("%s readings committed out of order", (store) => {
  beforeAll(async () => {
    // One account per store keeps each store's requests within the Starter rate limit.
    key = (await createAccount({ plan: "starter" })).key;
    await verifiedAlert(store);
  });

  it("dates a drop both readers agree on at the first reading", async () => {
    const events = readings(SALE, SALE);
    const ordered = await replay(store, events, IN_ORDER);
    const late = await replay(store, events, HOT_COMMITS_LATE);
    expect(late.history).toEqual(ordered.history);
    expect(late.history).toEqual([
      { at: 0, final: FULL },
      { at: HOUR_MS, final: SALE },
    ]);
    expect(late.hourly).toEqual(ordered.hourly);
    expect(late.current.at(-1)).toBe(`${SALE}@${HOUR_MS}`);
    // The alert already raised at the first commit is kept, not rewritten or repeated.
    expect(late.alerts).toEqual([{ previous_minor: FULL, final_minor: SALE, at: HOUR_MS + 5_000 }]);
    expect(ordered.alerts).toEqual([{ previous_minor: FULL, final_minor: SALE, at: HOUR_MS }]);
  });

  it("records a contrary late reading without showing it after a newer confirmation", async () => {
    const events = readings(SALE, FULL);
    const ordered = await replay(store, events, IN_ORDER);
    const late = await replay(store, events, HOT_COMMITS_LATE);
    const flap = [
      { at: 0, final: FULL },
      { at: HOUR_MS, final: SALE },
      { at: HOUR_MS + 5_000, final: FULL },
      { at: 5 * HOUR_MS, final: SALE },
    ];
    expect(ordered.history).toEqual(flap);
    expect(late.history).toEqual(flap);
    expect(late.hourly).toEqual(ordered.hourly);
    expect(late.hourly).toEqual([
      `${FULL}`,
      `${SALE}/${FULL}`,
      "unknown",
      "unknown",
      "unknown",
      `${SALE}`,
    ]);
    expect(late.current).toEqual([
      `${FULL}@0`,
      `${FULL}@0`,
      `${FULL}@${HOUR_MS + 5_000}`,
      `${SALE}@${5 * HOUR_MS}`,
    ]);
    expect(late.changes).toEqual([1, 0, 2, 1]);
    // The superseded drop raises no alert; the later genuine drop does.
    expect(late.alerts).toEqual([{ previous_minor: FULL, final_minor: SALE, at: 5 * HOUR_MS }]);
    expect(ordered.alerts.map(({ at }) => at)).toEqual([HOUR_MS, 5 * HOUR_MS]);
  });

  it("gives the same result in either order when the price changes between the readings", async () => {
    const events = readings(FULL, SALE);
    const ordered = await replay(store, events, IN_ORDER);
    const late = await replay(store, events, HOT_COMMITS_LATE);
    expect(late).toMatchObject({
      history: ordered.history,
      alerts: ordered.alerts,
      hourly: ordered.hourly,
    });
  });

  describe("when two overlapping reads are late", () => {
    // An account per test keeps these requests out of the shared account's rate limit.
    let shared = "";
    beforeAll(() => {
      shared = key;
    });
    beforeEach(async () => {
      key = (await createAccount({ plan: "starter" })).key;
    });
    afterAll(() => {
      key = shared;
    });

    // Runs `other` just before one batch of the late read: the first batch is refused, the second reads the plan
    // and the third writes it.
    function overlappedBy(other: () => Promise<unknown>, before: number) {
      let batches = 0;
      return new Proxy(env.DB, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
          return async (statements: D1PreparedStatement[]) => {
            batches += 1;
            if (batches === before) await other();
            return target.batch(statements);
          };
        },
      });
    }

    type Order =
      | "drop first"
      | "drop last"
      | "during the drop's write"
      | "during the return's write";
    async function run(
      changedTo: number,
      by: "hot" | "warm" | "side",
      order: Order,
      { seen = false, between = { at: 1.5, final: FULL }, rejected = false, before = 3 } = {},
    ) {
      next += 1;
      const product =
        store === "steam" ? String(9_100_000 + next) : `9NLATE${String(next).padStart(6, "0")}`;
      const base = day + next * 24 * HOUR_MS;
      const at = (hour: number) => base + hour * HOUR_MS;
      // Without an earlier read, the check of the second late read has no row until it commits.
      await env.DB.prepare("DELETE FROM price_check WHERE store = ?").bind(store).run();
      await read(store, product, { reader: "bucket", at: at(0), final: FULL });
      if (seen) await read(store, product, { reader: by, at: at(0.5), final: FULL });
      await read(store, product, { reader: "bucket", at: at(3), final: changedTo });
      const drop = (db = env.DB) =>
        read(store, product, { reader: "hot", at: at(1), final: SALE }, { db });
      const second = (db = env.DB) =>
        read(
          store,
          product,
          { reader: by, at: at(between.at), final: between.final },
          { db, rejected },
        );
      let overlapped = false;
      const during = (other: () => Promise<unknown>) =>
        overlappedBy(async () => {
          overlapped = true;
          await other();
        }, before);
      if (order === "drop first") await drop().then(() => second());
      else if (order === "drop last") await second().then(() => drop());
      else if (order === "during the drop's write") await drop(during(second));
      else await second(during(drop));
      expect(overlapped).toBe(order.startsWith("during"));
      const response = await call(`/v1/prices/${store}/${product}?region=us`, {
        key,
        origin: `https://${crypto.randomUUID()}.test`,
      });
      const { prices } = await response.json<{
        prices: {
          price: { finalMinor: number };
          changedAt: string;
          lows: { allTime: { finalMinor: number; since: string } };
        }[];
      }>();
      const [{ price, changedAt, lows }] = prices;
      const { history, points } = await outputs(store, product, base);
      return {
        history: history.map((change) => [change.at / HOUR_MS, change.final]),
        points,
        current: [(Date.parse(changedAt) - base) / HOUR_MS, price.finalMinor],
        low: [(Date.parse(lows.allTime.since) - base) / HOUR_MS, lows.allTime.finalMinor],
      };
    }

    const orders: Order[] = [
      "drop first",
      "drop last",
      "during the drop's write",
      "during the return's write",
    ];
    describe.each([
      ["the same reader", "hot"],
      ["another reader", "warm"],
    ] as const)("and %s saw the old price again", (_, by) => {
      it.each(
        [SALE, 999].flatMap((changedTo) =>
          [false, true].flatMap((seen) =>
            orders.map((order) => [changedTo, seen ? "read before" : "absent", order] as const),
          ),
        ),
      )("keeps all four readings: %i at 3h, its check %s, %s", async (to, check, order) => {
        expect(await run(to, by, order, { seen: check === "read before" })).toEqual({
          history: [
            [0, FULL],
            [1, SALE],
            [1.5, FULL],
            [3, to],
          ],
          points: [],
          current: [3, to],
          low: [3, to],
        });
      });
    });

    it("keeps the drop when the other read rejects the product", async () => {
      expect(await run(999, "warm", "during the drop's write", { rejected: true })).toMatchObject({
        history: [
          [0, FULL],
          [1, SALE],
          [3, 999],
        ],
        current: [3, 999],
      });
    });

    // The bucket's 3h change moves to the 1h drop unless the write sees what the other reader stored in between.
    it.each(
      [
        ["a third price", 2, FULL - 1],
        ["the old price again", 1.5, FULL],
      ].flatMap(([what, at, final]) =>
        [1, 2, 3].map((before) => [what, before, at, final] as const),
      ),
    )(
      "keeps the 3h change and its date when a reader outside the buckets commits %s before batch %i",
      async (_, before, at, final) => {
        const between = { at: Number(at), final: Number(final) };
        expect(await run(SALE, "side", "during the drop's write", { between, before })).toEqual({
          history: [
            [0, FULL],
            [1, SALE],
            [between.at, between.final],
            [3, SALE],
          ],
          points: [],
          current: [3, SALE],
          low: [3, SALE],
        });
      },
    );

    it.each([
      ...orders.map((order) => ["warm", order] as const),
      ["side", "during the drop's write"] as const,
    ])("keeps a third price between the drop and its repeat: %s reader, %s", async (by, order) => {
      expect(await run(SALE, by, order, { between: { at: 2, final: FULL - 1 } })).toMatchObject({
        history: [
          [0, FULL],
          [1, SALE],
          [2, FULL - 1],
          [3, SALE],
        ],
        current: [3, SALE],
        low: [3, SALE],
      });
    });
  });

  describe("a late reading whose duration cannot be proven", () => {
    const hot: Reading = { reader: "hot", at: HOUR_MS, final: SALE, saleEndsAt: 10 * HOUR_MS };

    function start() {
      next += 1;
      const product =
        store === "steam" ? String(9_100_000 + next) : `9NLATE${String(next).padStart(6, "0")}`;
      const base = day + next * 24 * HOUR_MS;
      const apply = async (reading: Reading, options?: Parameters<typeof read>[3]) => {
        const shifted = {
          ...reading,
          at: base + reading.at,
          ...(reading.saleEndsAt !== undefined && { saleEndsAt: base + reading.saleEndsAt }),
        };
        const { applied, current } = await read(store, product, shifted, options);
        const [final, at] = current.split("@");
        return { applied, current: `${final}@${Number(at) - (base - day)}` };
      };
      return { product, base, apply, outputs: () => outputs(store, product, base) };
    }

    // Exactly what the reader fetched, found from the exported source reference.
    async function rawSource(source: string) {
      const object = await env.DATA.get(source);
      return JSON.parse((await object?.text()) ?? "null") as { body: string }[] | null;
    }

    it("keeps the reading as a point when a third read commits during its retry", async () => {
      const { product, base, apply, outputs } = start();
      await apply({ reader: "bucket", at: 0, final: FULL });
      await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
      await apply({ reader: "bucket", at: HOUR_MS + 10_000, final: FULL });
      let batches = 0;
      const racing = new Proxy(env.DB, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
          return async (statements: D1PreparedStatement[]) => {
            batches += 1;
            // The third batch carries the late statements, ordered by the 1h+5s confirmation the bucket's
            // previous read still holds. A genuine drop commits first, so that read is gone at the retry.
            if (batches === 3) await apply({ reader: "bucket", at: 2 * HOUR_MS, final: 999 });
            return target.batch(statements);
          };
        },
      });
      const late = await apply(hot, { db: racing });
      expect(batches).toBeGreaterThan(3);
      expect(late.applied).toMatchObject({ changes: 0, priceRowsWritten: 1 });
      expect(late.current).toBe(`999@${2 * HOUR_MS}`);

      const out = await outputs();
      expect(out.history).toEqual([
        { at: 0, final: FULL },
        { at: 2 * HOUR_MS, final: 999 },
      ]);
      expect(out.points).toEqual([
        {
          at: HOUR_MS,
          final: SALE,
          ends: 10 * HOUR_MS,
          conflict: false,
          source: expect.any(String),
        },
      ]);
      expect(out.hourly).toEqual([
        `${FULL}`,
        `${SALE} point`,
        "999",
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(out.alerts).toEqual([{ previous_minor: FULL, final_minor: 999, at: 2 * HOUR_MS }]);

      // The exported point carries the product, region, time, expiry, price and the HOT reader's source.
      const response = await call(`/v1/prices/${store}/${product}/history?region=us`, {
        key,
        origin: `https://${crypto.randomUUID()}.test`,
      });
      const body = await response.json<{ points: Record<string, unknown>[] }>();
      expect(body).toMatchObject({ store, productId: product, region: "us" });
      expect(body.points).toEqual([
        {
          observedAt: new Date(base + HOUR_MS).toISOString(),
          status: "priced",
          price: {
            currency: "USD",
            exponent: 2,
            initialMinor: FULL,
            finalMinor: SALE,
            discountPercent: 50,
          },
          saleEndsAt: new Date(base + 10 * HOUR_MS).toISOString(),
          conflict: false,
          provenance: expect.objectContaining({
            store,
            fetchedAt: new Date(base + HOUR_MS).toISOString(),
            sourceRef: out.points[0].source,
          }),
        },
      ]);
      expect(await rawSource(out.points[0].source)).toEqual([
        expect.objectContaining({ body: `${store}:${product}:hot:${SALE}:${base + HOUR_MS}` }),
      ]);
    });

    const bucketKey = (product: string) => caller(store, product, "bucket").checkKey;
    const causes: [string, (setup: ReturnType<typeof start>) => Promise<unknown>][] = [
      [
        "the newer reader read twice since",
        async ({ apply }) => {
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
          await apply({ reader: "bucket", at: HOUR_MS + 10_000, final: FULL });
          await apply({ reader: "bucket", at: HOUR_MS + 15_000, final: FULL });
        },
      ],
      [
        "the newer check stored no source",
        ({ apply }) =>
          apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL }, { offers: false }),
      ],
      [
        "the newer check read again and then rejected the product",
        async ({ apply }) => {
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
          await apply({ reader: "bucket", at: HOUR_MS + 10_000, final: FULL });
          await apply({ reader: "bucket", at: HOUR_MS + 15_000, final: FULL }, { rejected: true });
        },
      ],
      [
        "the newer check was read before the migration",
        async ({ apply, product }) => {
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
          // What 0052 leaves on a row written before it.
          await env.DB.prepare(
            `UPDATE price_check SET source_ref = NULL, source_route = NULL, fetch_step = NULL,
               api_sellable = NULL, previous_success_at = NULL, source_read_at = NULL
             WHERE store = ?1 AND region = 'us' AND check_key = ?2`,
          )
            .bind(store, bucketKey(product))
            .run();
        },
      ],
      [
        "the newer check was last read by the code before 0052",
        async ({ apply, base, product }) => {
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
          // What that code's check upsert writes during a rollback: the read, not the columns 0052 added.
          const at = base + HOUR_MS + 10_000;
          await env.DB.prepare(
            `UPDATE price_check SET checked_at = ?1, last_success_at = ?1, body_hash = 'rolled-back',
               confirmed = json_object(?2, ?1), confirmed_count = 1
             WHERE store = ?3 AND region = 'us' AND check_key = ?4`,
          )
            .bind(at, product, store, bucketKey(product))
            .run();
        },
      ],
      [
        "the newer reader confirmed the price and then missed the product twice",
        async ({ apply }) => {
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
          await apply({ reader: "bucket", at: HOUR_MS + 10_000, final: FULL }, { missing: true });
          await apply({ reader: "bucket", at: HOUR_MS + 15_000, final: FULL }, { missing: true });
        },
      ],
      [
        "the newer reader confirmed the price and then missed the product for over a day",
        async ({ apply }) => {
          // It reads into the next product's day, and Xbox products share their checks.
          next += 2;
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
          for (const at of [2, 28, 29])
            await apply({ reader: "bucket", at: at * HOUR_MS, final: FULL }, { missing: true });
        },
      ],
      [
        "the newer check stopped listing the product during a rollback to the code before 0052",
        async ({ apply, base, product }) => {
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL });
          for (const at of [base + HOUR_MS + 10_000, base + HOUR_MS + 15_000])
            await env.DB.prepare(
              `UPDATE price_check SET checked_at = ?1, last_success_at = ?1, body_hash = 'rolled-back',
                 confirmed = json_object(?2, ?1), confirmed_count = 1
               WHERE store = ?3 AND region = 'us' AND check_key = ?4`,
            )
              .bind(at, `${product}0`, store, bucketKey(product))
              .run();
          // This code reads on, twice, so nothing the check keeps lists the product.
          for (const at of [HOUR_MS + 20_000, HOUR_MS + 25_000])
            await apply({ reader: "bucket", at, final: FULL }, { missing: true });
        },
      ],
    ];

    it.each(causes)("keeps the reading as a point when %s", async (_, setup) => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: FULL });
      await setup(started);
      const late = await started.apply(hot);
      expect(late.applied).toMatchObject({ changes: 0, priceRowsWritten: 1 });
      expect(late.current).toBe(`${FULL}@0`);
      const out = await started.outputs();
      expect(out.history).toEqual([{ at: 0, final: FULL }]);
      expect(out.points).toMatchObject([
        { at: HOUR_MS, final: SALE, ends: 10 * HOUR_MS, conflict: false },
      ]);
      expect(out.hourly).toEqual([`${FULL}`, `${SALE} point`, ...Array(4).fill("unknown")]);
      expect(out.alerts).toEqual([]);

      const again = await started.apply(hot);
      expect(again.applied).toMatchObject({ changes: 0, priceRowsWritten: 0, checkRowsWritten: 0 });
      expect(await started.outputs()).toEqual(out);
    });

    // The bucket confirms the full price at 1h+5s, five seconds after the HOT drop, and its read before
    // that was at 0. One more bucket refresh keeps the 1h+5s read as its previous read, so the HOT reading
    // is ordered against it the same way whether it is delivered before or after that refresh.
    it.each<[string, Reading, { rejected?: boolean; race?: boolean; restricted?: boolean }]>([
      ["an unchanged refresh", { reader: "bucket", at: 2 * HOUR_MS, final: FULL }, {}],
      ["a changed refresh", { reader: "bucket", at: 2 * HOUR_MS, final: 999 }, {}],
      [
        "a changed refresh committing during its retry",
        { reader: "bucket", at: 2 * HOUR_MS, final: 999 },
        { race: true },
      ],
      [
        "a refresh that rejected the product",
        { reader: "bucket", at: 2 * HOUR_MS, final: FULL },
        { rejected: true },
      ],
      [
        "a restricted reader's changed refresh",
        { reader: "bucket", at: 2 * HOUR_MS, final: 999 },
        { restricted: true },
      ],
    ])(
      "exports the same history when the 1h reading arrives after %s",
      async (_, refresh, options) => {
        // Both orders together exceed one Starter key's per-minute limit.
        key = (await createAccount({ plan: "starter" })).key;
        const run = async (late: boolean) => {
          const started = start();
          const bucket = { restricted: options.restricted };
          await started.apply({ reader: "bucket", at: 0, final: FULL }, bucket);
          await started.apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL }, bucket);
          const refreshed = () => started.apply(refresh, { ...bucket, rejected: options.rejected });
          let batches = 0;
          const racing = new Proxy(env.DB, {
            get(target, property) {
              const value: unknown = Reflect.get(target, property, target);
              if (property !== "batch")
                return typeof value === "function" ? value.bind(target) : value;
              return async (statements: D1PreparedStatement[]) => {
                batches += 1;
                if (batches === 3) await refreshed();
                return target.batch(statements);
              };
            },
          });
          if (late && !options.race) await refreshed();
          const delivered = await started.apply(hot, late && options.race ? { db: racing } : {});
          if (!late) await refreshed();
          const again = await started.apply(hot);
          const current = await env.DB.prepare(
            `SELECT changed_at - ?1 AS at, final_minor, low_minor, low_since - ?1 AS low_since, source_ref
             FROM price_current WHERE store = ?2 AND region = 'us' AND product_id = ?3`,
          )
            .bind(started.base, store, started.product)
            .first();
          const response = await call(`/v1/prices/${store}/${started.product}/history?region=us`, {
            key,
            origin: `https://${crypto.randomUUID()}.test`,
          });
          const { changes } = await response.json<{ changes: Exported[] }>();
          const sources = changes.map((change) => change.provenance.sourceRef);
          const out = await started.outputs();
          const pages = await paged(started.product, started.base);
          await started.apply({ reader: "bucket", at: 4 * HOUR_MS, final: 999 }, bucket);
          const later = await started.outputs();
          return { ...started, delivered, again, current, sources, out, pages, later, batches };
        };
        const control = await run(false);
        const late = await run(true);
        if (options.race) expect(late.batches).toBeGreaterThan(3);
        expect(late.again.applied).toMatchObject({ changes: 0, priceRowsWritten: 0 });
        expect(late.out).toEqual(control.out);
        expect(late.pages).toEqual(control.pages);
        expect(late.later).toEqual(control.later);
        expect({ ...late.current, source_ref: null }).toEqual({
          ...control.current,
          source_ref: null,
        });
        expect(late.out.points).toEqual([]);
        // The drop that held only until the bucket's confirmation five seconds later raises no alert.
        expect(late.out.alerts.map(({ final_minor }) => final_minor)).not.toContain(SALE);
        if (options.restricted) {
          // The restricted reader's prices stay private in either order: only the HOT drop is public.
          expect(late.out.history).toEqual([{ at: HOUR_MS, final: SALE }]);
          return;
        }
        const changed = refresh.final !== FULL;
        expect(late.out.history).toEqual([
          { at: 0, final: FULL },
          { at: HOUR_MS, final: SALE },
          { at: HOUR_MS + 5_000, final: FULL },
          ...(changed ? [{ at: 2 * HOUR_MS, final: 999 }] : []),
        ]);
        expect(late.current).toMatchObject({
          at: changed ? 2 * HOUR_MS : HOUR_MS + 5_000,
          // The drop is a recorded change in either order, so it is the low until 999.
          low_minor: changed ? 999 : SALE,
        });
        // Each change carries the source it was read from: the 1h+5s confirmation its own bucket read.
        const bodies = await Promise.all(
          late.sources.map(async (source) => (await rawSource(source))?.[0]?.body),
        );
        const at = (offset: number) => late.base + offset;
        expect(bodies.toReversed()).toEqual([
          `${store}:${late.product}:bucket:${FULL}:${at(0)}`,
          `${store}:${late.product}:hot:${SALE}:${at(HOUR_MS)}`,
          `${store}:${late.product}:bucket:${FULL}:${at(HOUR_MS + 5_000)}`,
          ...(changed ? [`${store}:${late.product}:bucket:999:${at(2 * HOUR_MS)}`] : []),
        ]);
      },
    );

    // The bucket records the drop at 1h+5s and the price rises at 2h. The HOT reading of the drop at 1h
    // then moves the drop's start to 1h, and the public all-time low with it, in either delivery order.
    // Readings in `then` follow the late delivery: a return to the low and a lower price stay distinct.
    it.each<[string, number, Reading[], { race?: boolean }]>([
      ["back to the full price", FULL, [], {}],
      ["to 18.00", 1800, [], {}],
      ["to 18.00 during its retry", 1800, [], { race: true }],
      [
        "back to the full price, then drops to it again",
        FULL,
        [{ reader: "bucket", at: 3 * HOUR_MS, final: SALE }],
        {},
      ],
      [
        "back to the full price, then lower",
        FULL,
        [{ reader: "bucket", at: 3 * HOUR_MS, final: 999 }],
        {},
      ],
    ])(
      "dates the public low from the 1h drop when the price rises %s",
      async (_, risen, then, options) => {
        key = (await createAccount({ plan: "starter" })).key;
        const run = async (late: boolean) => {
          const started = start();
          const drop = { ...hot, saleEndsAt: undefined };
          await started.apply({ reader: "bucket", at: 0, final: FULL });
          await started.apply({ reader: "bucket", at: HOUR_MS + 5_000, final: SALE });
          const rise = () => started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: risen });
          let batches = 0;
          const racing = new Proxy(env.DB, {
            get(target, property) {
              const value: unknown = Reflect.get(target, property, target);
              if (property !== "batch")
                return typeof value === "function" ? value.bind(target) : value;
              return async (statements: D1PreparedStatement[]) => {
                batches += 1;
                if (batches === 3) await rise();
                return target.batch(statements);
              };
            },
          });
          if (late && !options.race) await rise();
          await started.apply(drop, late && options.race ? { db: racing } : {});
          if (!late) await rise();
          const again = await started.apply(drop);
          for (const reading of then) await started.apply(reading);
          const before = { low: await allTimeLow(started), ...(await started.outputs()) };
          const last = then.at(-1)?.final ?? risen;
          await started.apply({ reader: "bucket", at: 4 * HOUR_MS, final: last });
          const after = { low: await allTimeLow(started), ...(await started.outputs()) };
          return { before, after, again, batches };
        };
        const control = await run(false);
        const late = await run(true);
        if (options.race) expect(late.batches).toBeGreaterThan(3);
        expect(late.again.applied).toMatchObject({ changes: 0, priceRowsWritten: 0 });
        expect(late.before).toEqual(control.before);
        expect(late.after).toEqual(control.after);
        expect(late.before.history.slice(0, 2)).toEqual([
          { at: 0, final: FULL },
          { at: HOUR_MS, final: SALE },
        ]);
        const next = then.at(-1);
        const low =
          next === undefined
            ? { finalMinor: SALE, since: HOUR_MS }
            : { finalMinor: next.final, since: next.at };
        expect(late.before.low).toEqual({ currency: "USD", ...low, sinceExact: true });
        // The drop's alert keeps the time it was raised at; a later distinct drop below the target alerts.
        expect(late.before.alerts).toEqual([
          { previous_minor: FULL, final_minor: SALE, at: HOUR_MS + 5_000 },
          ...(next !== undefined && next.final <= SALE
            ? [{ previous_minor: FULL, final_minor: next.final, at: next.at }]
            : []),
        ]);
      },
    );

    it("never moves the public drop or its low to a restricted reading of it, in either order", async () => {
      key = (await createAccount({ plan: "starter" })).key;
      const run = async (late: boolean) => {
        const started = start();
        const rise = () => started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: 1800 });
        await started.apply({ reader: "bucket", at: 0, final: FULL });
        await started.apply({ reader: "bucket", at: HOUR_MS + 5_000, final: SALE });
        if (late) await rise();
        await started.apply({ ...hot, saleEndsAt: undefined }, { restricted: true });
        if (!late) await rise();
        return { low: await allTimeLow(started), ...(await started.outputs()) };
      };
      const control = await run(false);
      expect(await run(true)).toEqual(control);
      expect(control.history).toEqual([
        { at: 0, final: FULL },
        { at: HOUR_MS + 5_000, final: SALE },
        { at: 2 * HOUR_MS, final: 1800 },
      ]);
      expect(control.points).toEqual([]);
      expect(control.low).toEqual({
        currency: "USD",
        finalMinor: SALE,
        since: HOUR_MS + 5_000,
        sinceExact: true,
      });
    });

    // Public 24.00 at 0, 11.99 at 1h+5s and 18.00 at 2h, with the 1h+5s reading delivered in order or after
    // the 2h one, and an unrelated product read in the 1h+5s response. A private or affiliate-feed reading of
    // 1h or of the public reading's own instant, delivered at any position, must leave every public output
    // exactly as the public readings alone leave it, and is itself kept.
    describe.each<["restricted" | "affiliate", number, number]>([
      ["restricted", SALE, HOUR_MS],
      ["restricted", 999, HOUR_MS],
      ["affiliate", SALE, HOUR_MS],
      ["affiliate", 999, HOUR_MS],
      ["restricted", SALE, HOUR_MS + 5_000],
      ["restricted", 999, HOUR_MS + 5_000],
      ["affiliate", SALE, HOUR_MS + 5_000],
      ["affiliate", 999, HOUR_MS + 5_000],
    ])("a %s reading of %d at %d", (kind, price, at) => {
      const hidden: Reading = { reader: "side", at, final: price };
      const publicReadings = (late: boolean): Reading[] => [
        { reader: "bucket", at: 0, final: FULL },
        ...(late
          ? [
              { reader: "bucket" as const, at: 2 * HOUR_MS, final: 1800 },
              { reader: "hot" as const, at: HOUR_MS + 5_000, final: SALE },
            ]
          : [
              { reader: "bucket" as const, at: HOUR_MS + 5_000, final: SALE },
              { reader: "bucket" as const, at: 2 * HOUR_MS, final: 1800 },
            ]),
      ];
      // `position` is how many public readings commit before the hidden one; "retry" commits it while the
      // late public reading retries.
      async function observe(late: boolean, position: number | "retry" | null) {
        const started = start();
        const alongside = start().product;
        const hide = () => started.apply(hidden, { [kind]: true });
        const readings = publicReadings(late);
        for (const [index, reading] of readings.entries()) {
          if (position === index) await hide();
          let batches = 0;
          const racing = new Proxy(env.DB, {
            get(target, property) {
              const value: unknown = Reflect.get(target, property, target);
              if (property !== "batch")
                return typeof value === "function" ? value.bind(target) : value;
              return async (statements: D1PreparedStatement[]) => {
                batches += 1;
                if (batches === 3) await hide();
                return target.batch(statements);
              };
            },
          });
          const last = index === readings.length - 1;
          await started.apply(reading, {
            ...(position === "retry" && last && { db: racing }),
            ...(reading.at === HOUR_MS + 5_000 && { alongside }),
          });
          // The third batch is the late reading's retry; the hidden reading commits just before it.
          if (position === "retry" && last) expect(batches).toBe(3);
        }
        if (position === readings.length) await hide();
        // Replays write nothing; an unchanged public refresh writes no price row.
        if (position !== null) expect((await hide()).applied.priceRowsWritten).toBe(0);
        expect((await started.apply(readings[1])).applied.priceRowsWritten).toBe(0);
        const before = await publicView(started);
        const refresh = await started.apply({ reader: "bucket", at: 3 * HOUR_MS, final: 1800 });
        expect(refresh.applied.priceRowsWritten).toBe(0);
        const other = await call(`/v1/prices/${store}/${alongside}?region=us`, { key }).then(
          (response) =>
            response.json<{ prices: { price: { finalMinor: number }; changedAt: string }[] }>(),
        );
        const { results: kept } = await env.DB.prepare(
          `SELECT observed_at - ?3 AS at, final_minor AS final, source_ref AS source FROM price_point
           WHERE store = ?1 AND product_id = ?2 AND (api_sellable = 0 OR source_route = 'affiliate_feed')`,
        )
          .bind(store, started.product, started.base)
          .all<{ at: number; final: number; source: string }>();
        const { results: snapshots } = await env.DB.prepare(
          "SELECT source_ref FROM game_price_snapshot WHERE store = ?1 AND product_id = ?2",
        )
          .bind(store, started.product)
          .all<{ source_ref: string }>();
        return {
          before,
          after: await publicView(started),
          alongside: other.prices.map(
            (row) => `${row.price.finalMinor}@${Date.parse(row.changedAt) - started.base}`,
          ),
          kept,
          publicSources: snapshots.map(({ source_ref }) => source_ref),
          started,
        };
      }

      for (const late of [false, true])
        it.each<number | "retry">(late ? [0, 1, 2, 3, "retry"] : [0, 1, 2, 3])(
          `leaves the public outputs of ${late ? "a late" : "an ordered"} 1h+5s reading unchanged at position %s`,
          async (position) => {
            key = (await createAccount({ plan: "starter" })).key;
            const control = await observe(late, null);
            const mixed = await observe(late, position);
            expect(mixed.before).toEqual(control.before);
            expect(mixed.after).toEqual(control.after);
            expect(mixed.before.history).toEqual([
              { at: 0, final: FULL },
              { at: HOUR_MS + 5_000, final: SALE },
              { at: 2 * HOUR_MS, final: 1800 },
            ]);
            expect(mixed.before.low).toEqual({
              currency: "USD",
              finalMinor: SALE,
              since: HOUR_MS + 5_000,
              sinceExact: true,
            });
            // The unrelated product of the same response is recorded either way.
            expect(mixed.alongside).toEqual([`${SALE}@${HOUR_MS + 5_000}`]);
            expect(mixed.alongside).toEqual(control.alongside);
            // The hidden reading is kept privately, under a source of its own.
            expect(mixed.kept).toEqual([{ at, final: price, source: expect.any(String) }]);
            expect(control.kept).toEqual([]);
            const [{ source }] = mixed.kept;
            expect(mixed.publicSources).not.toContain(source);
            // No public response carries the hidden reading's source, or its time when no public reading
            // shares it.
            const { raw } = mixed.before;
            expect(raw).not.toContain(source);
            if (at !== HOUR_MS + 5_000)
              expect(raw).not.toContain(new Date(mixed.started.base + at).toISOString());
          },
        );
    });

    // What a current row and its low looked like after a private reading on the code before this change.
    async function privateCurrent(started: ReturnType<typeof start>, at: number) {
      await env.DB.prepare(
        `UPDATE price_current SET (changed_at, status, currency, initial_minor, final_minor, discount_percent,
           sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref) = (
           SELECT observed_at, status, currency, initial_minor, final_minor, discount_percent, sale_ends_at,
             state_key, source_route, fetch_step, api_sellable, source_ref FROM game_price_snapshot
           WHERE store = ?1 AND region = 'us' AND product_id = ?2 AND observed_at = ?3),
           low_currency = 'USD', low_minor = MIN(low_minor, ?4), low_since = ?3,
           first_seen_at = MIN(first_seen_at, ?3)
         WHERE store = ?1 AND region = 'us' AND product_id = ?2`,
      )
        .bind(store, started.product, started.base + at, 999)
        .run();
    }

    // The public drop lands 5s after the old private snapshot, or at its very instant.
    it.each(
      (["restricted", "affiliate"] as const).flatMap((kind) =>
        (
          [
            ["after a public price", true, HOUR_MS + 5_000],
            ["as the product's first price", false, HOUR_MS + 5_000],
            ["after a public price, at the old snapshot's instant", true, HOUR_MS],
            ["as the product's first price, at the old snapshot's instant", false, HOUR_MS],
          ] as const
        ).map(([label, seen, drop]) => [`${label} (${kind})`, seen, drop, kind] as const),
      ),
    )(
      "replaces a current row a private reading wrote before this change %s",
      async (_, seen, drop, kind) => {
        key = (await createAccount({ plan: "starter" })).key;
        const observe = async (mixed: boolean) => {
          const started = start();
          const alongside = start().product;
          if (seen) await started.apply({ reader: "bucket", at: 0, final: FULL });
          if (mixed) {
            // That code kept the restricted reading as a snapshot.
            await env.DB.prepare(
              `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
               initial_minor, final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step,
               api_sellable, source_ref, member_program, member_price_minor)
             VALUES (?1, ?2, 'us', ?3, 'priced', 'USD', ?4, 999, 58, NULL, 'restricted', ?5, 'direct',
               ?6, 'raw/restricted', 'TEST', 599)`,
            )
              .bind(
                store,
                started.product,
                started.base + HOUR_MS,
                FULL,
                kind === "affiliate" ? "affiliate_feed" : "store_api",
                kind === "affiliate" ? 1 : 0,
              )
              .run();
            if (!seen)
              await env.DB.prepare(
                `INSERT INTO price_current (store, product_id, region, changed_at, status, currency, initial_minor,
                 final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable,
                 source_ref, first_seen_at, low_currency, low_minor, low_since)
               SELECT store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
                 discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
                 observed_at, currency, final_minor, observed_at
               FROM game_price_snapshot WHERE store = ?1 AND product_id = ?2`,
              )
                .bind(store, started.product)
                .run();
            else await privateCurrent(started, HOUR_MS);
          }
          // The code before this change raised an alert for an affiliate drop it made current; that alert is
          // part of the old state, not of what this change writes.
          const { results: inherited } = await env.DB.prepare(
            "SELECT previous_minor, final_minor, observed_at - ? AS at FROM price_alert_drops WHERE product_id = ?",
          )
            .bind(started.base, started.product)
            .all();
          await started.apply({ reader: "bucket", at: drop, final: SALE }, { alongside });
          const replay = await started.apply({ reader: "bucket", at: drop, final: SALE });
          expect(replay.applied.priceRowsWritten).toBe(0);
          await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: 1800 });
          const again = await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: 1800 });
          expect(again.applied.priceRowsWritten).toBe(0);
          const other = await call(`/v1/prices/${store}/${alongside}?region=us`, { key }).then(
            (response) =>
              response.json<{ prices: { price: { finalMinor: number }; changedAt: string }[] }>(),
          );
          const { results: kept } = await env.DB.prepare(
            `SELECT observed_at - ?3 AS at, final_minor AS final, source_ref AS source, check_key, member_program,
             member_price_minor FROM price_point WHERE store = ?1 AND product_id = ?2
             AND (api_sellable = 0 OR source_route = 'affiliate_feed')`,
          )
            .bind(store, started.product, started.base)
            .all();
          const view = await publicView(started);
          return {
            view,
            alerts: view.alerts.filter(
              (alert) => !inherited.some((old) => JSON.stringify(old) === JSON.stringify(alert)),
            ),
            kept,
            alongside: other.prices.map(
              (row) => `${row.price.finalMinor}@${Date.parse(row.changedAt) - started.base}`,
            ),
          };
        };
        const control = await observe(false);
        const mixed = await observe(true);
        expect({ ...mixed.view, alerts: mixed.alerts }).toEqual({ ...control.view });
        expect(mixed.view.low).toMatchObject({ finalMinor: SALE, since: drop });
        expect(mixed.alerts).toEqual(
          seen ? [{ previous_minor: FULL, final_minor: SALE, at: drop }] : [],
        );
        expect(mixed.alongside).toEqual([`${SALE}@${drop}`]);
        expect(mixed.alongside).toEqual(control.alongside);
        // The old snapshot is kept privately, unchanged, and never shown.
        expect(mixed.kept).toEqual([
          {
            at: HOUR_MS,
            final: 999,
            source: "raw/restricted",
            check_key: "",
            member_program: "TEST",
            member_price_minor: 599,
          },
        ]);
        expect(mixed.view.raw).not.toContain("raw/restricted");
      },
    );

    // A private reader's member quote held across a refresh that omits it, as a public reader's is: an
    // omitted quote is kept, while a removed or expired quote, a new member price or a new price is a change.
    it("keeps a private member quote across a refresh that omits it, as public snapshots do", async () => {
      const member = (priceMinor: number, endsAt: number | null = null) => ({
        program: "TEST",
        priceMinor,
        endsAt,
      });
      const steps: [number, number, ReturnType<typeof member> | null | undefined][] = [
        [0, SALE, member(599, 4 * HOUR_MS)],
        [HOUR_MS, SALE, undefined],
        [2 * HOUR_MS, SALE, member(599, 4 * HOUR_MS)],
        [3 * HOUR_MS, SALE, undefined],
        [5 * HOUR_MS, SALE, undefined],
        [6 * HOUR_MS, SALE, member(599)],
        [7 * HOUR_MS, SALE, member(499)],
        [8 * HOUR_MS, SALE, null],
        [9 * HOUR_MS, SALE, member(499)],
        [10 * HOUR_MS, 999, undefined],
        [11 * HOUR_MS, 999, undefined],
      ];
      const run = async (options: Parameters<typeof read>[3]) => {
        const started = start();
        const written = [];
        for (const [at, final, quote] of steps) {
          const reading = { reader: "side" as const, at, final };
          const shifted = quote?.endsAt ? { ...quote, endsAt: started.base + quote.endsAt } : quote;
          const { applied } = await started.apply(reading, { ...options, member: shifted });
          written.push(applied.changes > 0 || applied.priceRowsWritten > 0 ? 1 : 0);
          // The same reading delivered again writes nothing.
          expect(
            (await started.apply(reading, { ...options, member: shifted })).applied
              .priceRowsWritten,
          ).toBe(0);
        }
        const table =
          options?.restricted || options?.affiliate ? "price_point" : "game_price_snapshot";
        const { results } = await env.DB.prepare(
          `SELECT observed_at - ?3 AS at, state_key, member_program, member_price_minor, member_price_ends_at - ?3 AS ends
           FROM ${table} WHERE store = ?1 AND product_id = ?2 ORDER BY observed_at`,
        )
          .bind(store, started.product, started.base)
          .all<{
            at: number;
            state_key: string;
            member_program: string | null;
            member_price_minor: number | null;
            ends: number | null;
          }>();
        // State keys hold the quote's absolute end; made relative to compare runs.
        const rows = results.map((row) => ({
          ...row,
          state_key: row.state_key.replace(/\d{13}$/, (end) => String(Number(end) - started.base)),
        }));
        return { written, rows };
      };
      const visible = await run({});
      expect(visible.written).toEqual([1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 0]);
      expect(visible.rows.map((row) => row.at)).toEqual(
        [0, 5, 6, 7, 8, 9, 10].map((hour) => hour * HOUR_MS),
      );
      expect(visible.rows.at(-1)).toMatchObject({
        member_program: "TEST",
        member_price_minor: 499,
        ends: null,
      });
      for (const kind of ["restricted", "affiliate"] as const)
        expect(await run({ [kind]: true })).toEqual(visible);
    });

    // A write of the code before 0052: a snapshot whenever the price changed, and the current row it upserts,
    // whose low restarts on a lower price, on another currency, or on reaching the low from another price,
    // whatever the reading's sellability.
    async function oldWrite(
      started: ReturnType<typeof start>,
      at: number,
      final: number,
      kind: "restricted" | "affiliate" | null,
      currency = "USD",
    ) {
      const discount = Math.round(((FULL - final) * 100) / FULL);
      const values = [
        store,
        started.product,
        started.base + at,
        final,
        discount,
        `priced|${currency}|${FULL}|${final}|${discount}|`,
        kind === "affiliate" ? "affiliate_feed" : "store_api",
        kind === "restricted" ? 0 : 1,
        kind === null ? `raw/old-public-${at}` : "raw/old-private",
        currency,
      ];
      const restart = "low_currency IS NOT ?10 OR ?4 < low_minor";
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
             initial_minor, final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step,
             api_sellable, source_ref)
           SELECT ?1, ?2, 'us', ?3, 'priced', ?10, ${FULL}, ?4, ?5, NULL, ?6, ?7, 'direct', ?8, ?9
           WHERE (SELECT state_key FROM price_current WHERE store = ?1 AND region = 'us' AND product_id = ?2) IS NOT ?6`,
        ).bind(...values),
        env.DB.prepare(
          `UPDATE price_current SET changed_at = ?3, status = 'priced', currency = ?10, final_minor = ?4,
             discount_percent = ?5, sale_ends_at = NULL, state_key = ?6, source_route = ?7, api_sellable = ?8,
             source_ref = ?9,
             low_since = CASE WHEN ${restart}
               OR (?4 = low_minor AND NOT (status = 'priced' AND currency = ?10 AND final_minor = ?4)) THEN ?3
               ELSE low_since END,
             low_currency = CASE WHEN ${restart} THEN ?10 ELSE low_currency END,
             low_minor = CASE WHEN ${restart} THEN ?4 ELSE low_minor END
           WHERE store = ?1 AND region = 'us' AND product_id = ?2 AND state_key != ?6`,
        ).bind(...values),
      ]);
    }

    it("ignores invalid discounts in the low backfill and rollback trigger", async () => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: 1800 });
      await oldWrite(started, HOUR_MS, 2200, "restricted");
      await oldWrite(started, 2 * HOUR_MS, 2000, null);
      await env.DB.prepare(
        `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
           initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step,
           api_sellable, source_ref)
         VALUES (?1, ?2, 'us', ?3, 'priced', 'USD', 2400, 600, 0, 'invalid', 'store_api',
           'direct', 1, 'raw/invalid')`,
      )
        .bind(store, started.product, started.base + 1)
        .run();
      const low = () =>
        env.DB.prepare(
          "SELECT low_minor, low_since FROM price_current WHERE store = ?1 AND product_id = ?2",
        )
          .bind(store, started.product)
          .first();
      const expected = { low_minor: 1800, low_since: started.base };
      expect(await low()).toEqual(expected);
      const { queries } = env.TEST_MIGRATIONS.find(({ name }) => name.startsWith("0052"))!;
      const update = queries.find((query) => query.startsWith("UPDATE price_current SET"))!;
      await env.DB.prepare(update).run();
      expect(await low()).toEqual(expected);
      await oldWrite(started, 3 * HOUR_MS, 2200, "restricted");
      await oldWrite(started, 4 * HOUR_MS, 2000, null);
      expect(await low()).toEqual(expected);
    });

    // Public 24.00 at 0 and 18.00 at 2h with a private 9.99 at 1h between them, all written by the code before
    // 0052, which leaves a public current row with the private low. Stored before the upgrade, the migration
    // dates it again; written during a rollback, the trigger does as the public price is written. Either way
    // every public output, read before another refresh, after an unchanged refresh and after a normal and a
    // late change, is what the public readings alone give.
    describe.each(["restricted", "affiliate"] as const)(
      "a %s low the code before 0052 kept",
      (kind) => {
        // 0052's trigger and its update of the rows already stored.
        const { queries } = env.TEST_MIGRATIONS.find(({ name }) => name.startsWith("0052"))!;
        const trigger = queries.find((query) =>
          query.includes("CREATE TRIGGER price_current_public_dates"),
        )!;
        const update = queries.find((query) => query.startsWith("UPDATE price_current SET"))!;
        it.each(["before the upgrade", "during a rollback"])(
          "is replaced by the public low when stored %s",
          async (when) => {
            key = (await createAccount({ plan: "starter" })).key;
            const observe = async (mixed: boolean) => {
              const started = start();
              await started.apply({ reader: "bucket", at: 0, final: FULL });
              const upgrade = when === "before the upgrade";
              if (upgrade) await env.DB.prepare("DROP TRIGGER price_current_public_dates").run();
              try {
                if (mixed) await oldWrite(started, HOUR_MS, 999, kind);
                await oldWrite(started, 2 * HOUR_MS, 1800, null);
              } finally {
                if (upgrade) await env.DB.batch([env.DB.prepare(trigger), env.DB.prepare(update)]);
              }
              // Alerts the code before 0052 raised stay as they were.
              const { results: inherited } = await env.DB.prepare(
                "SELECT id FROM price_alert_drops WHERE product_id = ?",
              )
                .bind(started.product)
                .all<{ id: string }>();
              const views = [await publicView(started)];
              const unchanged = await started.apply({
                reader: "bucket",
                at: 3 * HOUR_MS,
                final: 1800,
              });
              expect(unchanged.applied.priceRowsWritten).toBe(0);
              views.push(await publicView(started));
              await started.apply({ reader: "bucket", at: 4 * HOUR_MS, final: SALE });
              views.push(await publicView(started));
              const late = await started.apply({ reader: "hot", at: 3.5 * HOUR_MS, final: 1500 });
              views.push(await publicView(started));
              const { results: alerts } = await env.DB.prepare(
                `SELECT previous_minor, final_minor, observed_at - ?3 AS at FROM price_alert_drops
               WHERE product_id = ?1 AND id NOT IN (SELECT value FROM json_each(?2)) ORDER BY observed_at`,
              )
                .bind(started.product, JSON.stringify(inherited.map(({ id }) => id)), started.base)
                .all();
              const { results: kept } = await env.DB.prepare(
                `SELECT observed_at - ?2 AS at, final_minor AS final, source_ref AS source FROM game_price_snapshot
               WHERE product_id = ?1 AND (api_sellable = 0 OR source_route = 'affiliate_feed')
               UNION ALL SELECT observed_at - ?2, final_minor, source_ref FROM price_point
               WHERE product_id = ?1 AND (api_sellable = 0 OR source_route = 'affiliate_feed')`,
              )
                .bind(started.product, started.base)
                .all();
              return {
                // Alerts are compared without those the code before 0052 raised.
                views: views.map((view) => ({ ...view, alerts: null })),
                raw: views.map(({ raw }) => raw).join(""),
                alerts,
                late: late.current,
                kept,
                started,
              };
            };
            const control = await observe(false);
            const mixed = await observe(true);
            expect(mixed.views).toEqual(control.views);
            expect(mixed.alerts).toEqual(control.alerts);
            expect(mixed.late).toEqual(control.late);
            expect(mixed.views.map(({ low }) => low)).toEqual([
              { currency: "USD", finalMinor: 1800, since: 2 * HOUR_MS, sinceExact: true },
              { currency: "USD", finalMinor: 1800, since: 2 * HOUR_MS, sinceExact: true },
              { currency: "USD", finalMinor: SALE, since: 4 * HOUR_MS, sinceExact: true },
              { currency: "USD", finalMinor: SALE, since: 4 * HOUR_MS, sinceExact: true },
            ]);
            expect(mixed.alerts).toEqual([
              { previous_minor: 1800, final_minor: SALE, at: 4 * HOUR_MS },
            ]);
            // The private reading is still stored, and no public output carries its price, time or source.
            expect(mixed.kept).toEqual([{ at: HOUR_MS, final: 999, source: "raw/old-private" }]);
            expect(mixed.raw).not.toContain("raw/old-private");
            expect(mixed.raw).not.toContain(new Date(mixed.started.base + HOUR_MS).toISOString());
            expect(mixed.raw).not.toContain('"finalMinor":999');
          },
        );
      },
    );

    // A public run at a price that private readings of the code before 0052 interrupted: that code restarted
    // the run, or reset the low on a private currency, at the next public price. Stored before the upgrade or
    // written during a rollback, every public output before and after an unchanged refresh is what the public
    // readings alone give, and the private readings stay stored. Steps after a public 18.00 at 0: hour, price,
    // and whether it is private, with its currency when not USD.
    const H = HOUR_MS;
    describe.each(["restricted", "affiliate"] as const)(
      "a public run the code before 0052 restarted after a %s reading",
      (kind) => {
        const { queries } = env.TEST_MIGRATIONS.find(({ name }) => name.startsWith("0052"))!;
        const trigger = queries.find((query) =>
          query.includes("CREATE TRIGGER price_current_public_dates"),
        )!;
        const update = queries.find((query) => query.startsWith("UPDATE price_current SET"))!;
        type Step = [at: number, final: number, hidden: boolean, currency?: string];
        // The all-time low restarts on a public currency switch; the windows cover any USD price in them.
        type Low = [final: number, since: number];
        const cases: [name: string, steps: Step[], allTime: Low, windows?: Low][] = [
          [
            "a lower private price",
            [
              [H, 999, true],
              [2 * H, 1800, false],
            ],
            [1800, 0],
          ],
          [
            "the same private price",
            [
              [H, 1800, true],
              [2 * H, 1800, false],
            ],
            [1800, 0],
          ],
          [
            "a higher private price",
            [
              [H, 1999, true],
              [2 * H, 1800, false],
            ],
            [1800, 0],
          ],
          [
            "a public change and a return to the low",
            [
              [H, 1999, true],
              [2 * H, 1920, false],
              [2.5 * H, 999, true],
              [3 * H, 1800, false],
            ],
            [1800, 3 * H],
          ],
          [
            "a private currency",
            [
              [H, 1500, true, "EUR"],
              [2 * H, 1920, false],
            ],
            [1800, 0],
          ],
          [
            "a public currency switch",
            [
              [H, 1500, false, "EUR"],
              [2 * H, 1920, false],
              [2.5 * H, 999, true],
              [3 * H, 1920, false],
            ],
            [1920, 2 * H],
            [1800, 0],
          ],
        ];
        describe.each(cases)("%s", (_, steps, allTime, windows = allTime) => {
          it.each(["before the upgrade", "during a rollback"])("stored %s", async (when) => {
            key = (await createAccount({ plan: "starter" })).key;
            const last = steps.at(-1)!;
            const observe = async (mixed: boolean) => {
              const started = start();
              await started.apply({ reader: "bucket", at: 0, final: 1800 });
              const upgrade = when === "before the upgrade";
              if (upgrade) await env.DB.prepare("DROP TRIGGER price_current_public_dates").run();
              try {
                for (const [at, final, hidden, currency] of steps)
                  if (mixed || !hidden)
                    await oldWrite(started, at, final, hidden ? kind : null, currency);
              } finally {
                if (upgrade) await env.DB.batch([env.DB.prepare(trigger), env.DB.prepare(update)]);
              }
              // Alerts the code before 0052 raised stay as they were.
              // Read after the synthetic observations, inside the rolling windows.
              vi.spyOn(Date, "now").mockReturnValue(started.base + last[0] + H);
              const inherited = new Set(
                (await publicView(started)).alerts.map((alert) => JSON.stringify(alert)),
              );
              const views = [await publicView(started)];
              const unchanged = await started.apply({
                reader: "bucket",
                at: last[0] + H,
                final: last[1],
              });
              expect(unchanged.applied.priceRowsWritten).toBe(0);
              views.push(await publicView(started));
              const { results: kept } = await env.DB.prepare(
                `SELECT observed_at - ?2 AS at, final_minor AS final FROM game_price_snapshot
                 WHERE product_id = ?1 AND (api_sellable = 0 OR source_route = 'affiliate_feed')
                 ORDER BY observed_at`,
              )
                .bind(started.product, started.base)
                .all();
              return {
                // The code before 0052 also stored the public price again after a private one, so history
                // and the current price's start can list that public reading; lows and alerts cannot.
                views: views.map(({ lows, low, alerts, current }) => ({
                  lows,
                  low,
                  alerts: alerts.filter((alert) => !inherited.has(JSON.stringify(alert))),
                  final: current.final,
                })),
                kept,
                raw: views.map(({ raw }) => raw).join(""),
              };
            };
            const control = await observe(false);
            const mixed = await observe(true);
            expect(mixed.views).toEqual(control.views);
            for (const view of mixed.views) {
              const [final, since] = allTime;
              expect(view.low).toEqual({
                currency: "USD",
                finalMinor: final,
                since,
                sinceExact: true,
              });
              const window = { finalMinor: windows[0], since: String(windows[1]) };
              expect(view.lows).toMatchObject({
                allTime: { finalMinor: final, since: String(since) },
                months12: window,
                months3: window,
              });
            }
            // The private readings that changed the price are still stored, and stay out of public outputs.
            expect(mixed.kept).toEqual(
              steps
                .filter(
                  ([, final, hidden], index) => hidden && final !== (steps[index - 1]?.[1] ?? 1800),
                )
                .map(([at, final]) => ({ at, final })),
            );
            expect(mixed.raw).not.toContain("raw/old-private");
          });
        });
      },
    );

    // The all-time low restarts when the public currency changes. A reading that commits behind newer ones on
    // either side of a change gives the same public outputs as the readings in time order, also delivered again;
    // only the alerts differ, as a late reading raises none. Readings in time order; the late one is the HOT
    // reader's.
    describe("a late reading across a currency change", () => {
      const EUR = (at: number, final: number): Reading => ({
        reader: "hot",
        at,
        final,
        currency: "EUR",
      });
      const usd = (at: number, final: number, reader: Reading["reader"] = "bucket"): Reading => ({
        reader,
        at,
        final,
      });
      // Alerts in time order, then delayed: a drop through the $12 target.
      type Alert = [at: number, previous: number, final: number];
      const cases: [
        string,
        Reading[],
        low: [final: number, since: number],
        alerts: [Alert[], Alert[]],
      ][] = [
        [
          "a currency change",
          [usd(0, 1800), EUR(H, 1500), usd(2 * H, 2100), usd(3 * H, 2000)],
          [2000, 3 * H],
          [[], []],
        ],
        [
          "a currency change and a drop",
          [usd(0, 1800), EUR(H, 1500), usd(2 * H, 2100), usd(3 * H, SALE)],
          [SALE, 3 * H],
          [[[3 * H, 2100, SALE]], [[3 * H, 2100, SALE]]],
        ],
        [
          "a low before a currency change",
          [
            usd(0, 1800),
            usd(H, 999, "hot"),
            { ...EUR(2 * H, 1500), reader: "bucket" },
            usd(3 * H, 2000),
          ],
          [2000, 3 * H],
          [[[H, 1800, 999]], []],
        ],
        [
          "a return to the first currency",
          [usd(0, 1800), EUR(H, 1500), usd(2 * H, 1800), usd(3 * H, 2000)],
          [1800, 2 * H],
          [[], []],
        ],
        [
          "a new low after a currency change",
          [
            usd(0, 1800),
            { ...EUR(H, 1500), reader: "bucket" },
            usd(2 * H, 2100),
            usd(2.5 * H, SALE, "hot"),
            usd(3 * H, 2000),
          ],
          [SALE, 2.5 * H],
          [[[2.5 * H, 2100, SALE]], []],
        ],
        [
          "one currency",
          [usd(0, 1800), usd(H, 999, "hot"), usd(2 * H, 1500), usd(3 * H, 2000)],
          [999, H],
          [[[H, 1800, 999]], []],
        ],
      ];
      it.each(cases)("%s", async (_, readings, [final, since], [inOrderAlerts, delayedAlerts]) => {
        key = (await createAccount({ plan: "starter" })).key;
        const late = readings.find(({ reader }) => reader === "hot")!;
        const observe = async (order: Reading[], again: boolean) => {
          const started = start();
          for (const reading of order) await started.apply(reading);
          if (again) {
            const repeat = await started.apply(late);
            expect(repeat.applied).toMatchObject({ changes: 0, priceRowsWritten: 0 });
          }
          const { alerts, ...view } = await publicView(started);
          return { view, alerts: alerts.map((a) => [a.at, a.previous_minor, a.final_minor]) };
        };
        const inOrder = await observe(readings, false);
        expect(inOrder.alerts).toEqual(inOrderAlerts);
        const delayed = [...readings.filter((reading) => reading !== late), late];
        for (const again of [false, true]) {
          const out = await observe(delayed, again);
          expect(out.view).toEqual(inOrder.view);
          expect(out.alerts).toEqual(delayedAlerts);
        }
        expect(inOrder.view.low).toEqual({
          currency: "USD",
          finalMinor: final,
          since,
          sinceExact: true,
        });
        expect(inOrder.view.lows).toMatchObject({
          allTime: { finalMinor: final, since: String(since) },
        });
      });
    });

    // Everything a customer can see about the product: history, export, alerts, the current offer and lows.
    async function publicView(started: ReturnType<typeof start>) {
      const ask = (path: string) =>
        call(path, { key, origin: `https://${crypto.randomUUID()}.test` }).then((response) =>
          response.text(),
        );
      const product = await ask(`/v1/prices/${store}/${started.product}?region=us`);
      const history = await ask(`/v1/prices/${store}/${started.product}/history?region=us`);
      const { prices } = JSON.parse(product) as {
        prices: { price: { finalMinor: number }; changedAt: string; lows: unknown }[];
      };
      const relative = (text: string) =>
        text.replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (iso) =>
          String(Date.parse(iso) - started.base),
        );
      const view = {
        ...(await started.outputs()),
        low: await allTimeLow(started),
        current: {
          final: prices[0].price.finalMinor,
          at: Date.parse(prices[0].changedAt) - started.base,
        },
        lows: JSON.parse(relative(JSON.stringify(prices[0].lows))) as unknown,
      };
      // The raw responses, to search for a hidden reading's time or source.
      Object.defineProperty(view, "raw", { value: product + history, enumerable: false });
      return view as typeof view & { readonly raw: string };
    }

    it("keeps the 1h drop as a point, and the low at its recorded start, when the bucket has read twice since", async () => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: FULL });
      await started.apply({ reader: "bucket", at: HOUR_MS + 5_000, final: SALE });
      await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: FULL });
      await started.apply({ reader: "bucket", at: 3 * HOUR_MS, final: FULL });
      // Whether the bucket still read the full price between 1h and 1h+5s is no longer known.
      await started.apply({ ...hot, saleEndsAt: undefined });
      const out = await started.outputs();
      expect(out.history).toEqual([
        { at: 0, final: FULL },
        { at: HOUR_MS + 5_000, final: SALE },
        { at: 2 * HOUR_MS, final: FULL },
      ]);
      expect(out.points).toMatchObject([{ at: HOUR_MS, final: SALE, conflict: false }]);
      expect(await allTimeLow(started)).toEqual({
        currency: "USD",
        finalMinor: SALE,
        since: HOUR_MS + 5_000,
        sinceExact: true,
      });
    });

    async function allTimeLow({ product, base }: { product: string; base: number }) {
      const response = await call(`/v1/prices/${store}/${product}?region=us`, {
        key,
        origin: `https://${crypto.randomUUID()}.test`,
      });
      const { prices } = await response.json<{
        prices: {
          lows: {
            currency: string;
            allTime: { finalMinor: number; since: string; sinceExact: boolean };
          };
        }[];
      }>();
      const { currency, allTime } = prices[0].lows;
      return { currency, ...allTime, since: Date.parse(allTime.since) - base };
    }

    // Every observation the history route exports, walking one change per page.
    async function paged(product: string, base: number) {
      const seen: { at: number; final: number; kind: string }[] = [];
      for (let before: number | null = Number.MAX_SAFE_INTEGER; before !== null;) {
        const response = await call(
          `/v1/prices/${store}/${product}/history?region=us&limit=1&before=${before}`,
          { key, origin: `https://${crypto.randomUUID()}.test` },
        );
        const page = await response.json<{
          changes: Exported[];
          points: Exported[];
          next: number | null;
        }>();
        for (const [kind, rows] of [
          ["change", page.changes],
          ["point", page.points],
        ] as const)
          for (const row of rows)
            seen.push({ at: Date.parse(row.observedAt) - base, final: row.price.finalMinor, kind });
        before = page.next;
      }
      return seen.toSorted((a, b) => a.at - b.at || a.final - b.final);
    }

    const atHour = (out: {
      history: { at: number; final: number }[];
      points: { at: number; final: number }[];
    }) =>
      [...out.history, ...out.points]
        .filter(({ at }) => at === HOUR_MS)
        .map(({ final }) => final)
        .toSorted();

    it("exports both readings of one instant once in either order, before and after the next refresh", async () => {
      const bucket: Reading = { reader: "bucket", at: HOUR_MS, final: FULL };
      const hotOnly = { ...hot, saleEndsAt: undefined };
      const run = async (first: Reading, second: Reading) => {
        const started = start();
        await started.apply({ reader: "bucket", at: 0, final: FULL });
        await started.apply(first);
        const late = await started.apply(second);
        const again = await started.apply(second);
        const before = await started.outputs();
        const { low } = (await env.DB.prepare(
          "SELECT low_minor AS low FROM price_current WHERE store = ? AND product_id = ?",
        )
          .bind(store, started.product)
          .first<{ low: number }>())!;
        const refresh = await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: 999 });
        const after = await started.outputs();
        const pages = await paged(started.product, started.base);
        return { ...started, late, again, before, low, refresh, after, pages };
      };
      const body = (product: string, base: number, reader: string, final: number) =>
        `${store}:${product}:${reader}:${final}:${base + HOUR_MS}`;

      const bucketFirst = await run(bucket, hotOnly);
      const hotFirst = await run(hotOnly, bucket);
      for (const order of [bucketFirst, hotFirst]) {
        expect(atHour(order.before)).toEqual([SALE, FULL]);
        expect(atHour(order.after)).toEqual([SALE, FULL]);
        expect(order.after.points).toEqual(order.before.points);
        expect(order.after.hourly.slice(2)).toEqual(["999", "unknown", "unknown", "unknown"]);
        expect(order.pages).toEqual(
          [
            ...order.after.history.map((row) => ({ ...row, kind: "change" })),
            ...order.after.points.map(({ at, final }) => ({ at, final, kind: "point" })),
          ].toSorted((a, b) => a.at - b.at || a.final - b.final),
        );
        expect(order.again.applied).toMatchObject({ changes: 0, priceRowsWritten: 0 });
        expect(order.refresh.current).toBe(`999@${2 * HOUR_MS}`);
        // Each exported point opens the exact response its reader fetched.
        for (const point of order.after.points)
          expect(await rawSource(point.source)).toEqual([
            expect.objectContaining({
              body: body(
                order.product,
                order.base,
                point.final === FULL ? "bucket" : "hot",
                point.final,
              ),
            }),
          ]);
      }

      // The bucket's unchanged confirmation came first: both readings become conflict points, and the
      // price, its start, its low and the alerts stay as they were.
      expect(bucketFirst.before.history).toEqual([{ at: 0, final: FULL }]);
      expect(bucketFirst.before.points.toSorted((a, b) => a.final - b.final)).toEqual([
        { at: HOUR_MS, final: SALE, ends: null, conflict: true, source: expect.any(String) },
        { at: HOUR_MS, final: FULL, ends: null, conflict: true, source: expect.any(String) },
      ]);
      expect(bucketFirst.late.current).toBe(`${FULL}@0`);
      expect(bucketFirst.late.applied).toMatchObject({ changes: 0, priceRowsWritten: 2 });
      expect(bucketFirst.low).toBe(FULL);
      expect(bucketFirst.before.alerts).toEqual([]);
      expect(bucketFirst.after.alerts).toEqual([
        { previous_minor: FULL, final_minor: 999, at: 2 * HOUR_MS },
      ]);

      // The drop came first: it stays the change, and its delivered alert is not withdrawn or repeated.
      expect(hotFirst.before.history).toEqual([
        { at: 0, final: FULL },
        { at: HOUR_MS, final: SALE },
      ]);
      expect(hotFirst.before.points).toMatchObject([{ at: HOUR_MS, final: FULL, conflict: true }]);
      expect(hotFirst.late.current).toBe(`${SALE}@${HOUR_MS}`);
      expect(hotFirst.late.applied).toMatchObject({ changes: 0, priceRowsWritten: 1 });
      expect(hotFirst.before.alerts).toEqual([
        { previous_minor: FULL, final_minor: SALE, at: HOUR_MS },
      ]);
    });

    it.each([
      [
        "was last read by the code before 0052",
        async ({ apply, base, product }: ReturnType<typeof start>) => {
          await apply({ reader: "bucket", at: 0, final: FULL });
          // That code's check upsert at the instant: the read, not the columns 0052 added.
          await env.DB.prepare(
            `UPDATE price_check SET checked_at = ?1, last_success_at = ?1, body_hash = 'rolled-back',
               confirmed = json_object(?2, ?1), confirmed_count = 1
             WHERE store = ?3 AND region = 'us' AND check_key = ?4`,
          )
            .bind(base + HOUR_MS, product, store, bucketKey(product))
            .run();
        },
      ],
      [
        "has since rejected the product twice",
        async ({ apply }: ReturnType<typeof start>) => {
          await apply({ reader: "bucket", at: 0, final: FULL });
          await apply({ reader: "bucket", at: HOUR_MS, final: FULL });
          await apply({ reader: "bucket", at: HOUR_MS + 5_000, final: FULL }, { rejected: true });
          await apply({ reader: "bucket", at: HOUR_MS + 10_000, final: FULL }, { rejected: true });
        },
      ],
    ])(
      "exports a confirmation of the same instant without a source when its reader %s",
      async (_, setup) => {
        const started = start();
        await setup(started);
        const late = await started.apply({ ...hot, saleEndsAt: undefined });
        expect(late.current).toBe(`${FULL}@0`);
        const response = await call(`/v1/prices/${store}/${started.product}/history?region=us`, {
          key,
          origin: `https://${crypto.randomUUID()}.test`,
        });
        const { points } = await response.json<{ points: Exported[] }>();
        const confirmation = points.find((point) => point.price.finalMinor === FULL);
        expect(points).toHaveLength(2);
        expect(confirmation).toMatchObject({
          observedAt: new Date(started.base + HOUR_MS).toISOString(),
          saleEndsAt: null,
          conflict: true,
          provenance: { store, route: null, fetchStep: null, apiSellable: null, sourceRef: null },
        });
        expect(
          points.find((point) => point.price.finalMinor === SALE)?.provenance.sourceRef,
        ).toMatch(/^raw\//);
      },
    );

    it("exports a confirmation of the same instant with its source when its reader has since rejected the product", async () => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: FULL });
      await started.apply({ reader: "bucket", at: HOUR_MS, final: FULL });
      await started.apply(
        { reader: "bucket", at: HOUR_MS + 10_000, final: FULL },
        { rejected: true },
      );
      await started.apply({ ...hot, saleEndsAt: undefined });
      const out = await started.outputs();
      expect(out.history).toEqual([{ at: 0, final: FULL }]);
      expect(out.points.toSorted((a, b) => a.final - b.final)).toEqual([
        { at: HOUR_MS, final: SALE, ends: null, conflict: true, source: expect.any(String) },
        { at: HOUR_MS, final: FULL, ends: null, conflict: true, source: expect.any(String) },
      ]);
      for (const point of out.points)
        expect(await rawSource(point.source)).toEqual([
          expect.objectContaining({
            body: `${store}:${started.product}:${point.final === FULL ? "bucket" : "hot"}:${point.final}:${started.base + HOUR_MS}`,
          }),
        ]);
    });

    // The bucket confirms the full price at 1h; the HOT reading of 1h commits only after the bucket has
    // read again. The check row keeps one previous read per product, so one refresh is the bound.
    async function afterRefreshes(
      refreshes: Reading[],
      options: {
        race?: boolean;
        restricted?: boolean;
        beforeRefresh?: (s: ReturnType<typeof start>) => Promise<unknown>;
        beforeLate?: (s: ReturnType<typeof start>) => Promise<unknown>;
      } = {},
    ) {
      const started = start();
      const restricted = { restricted: options.restricted };
      await started.apply({ reader: "bucket", at: 0, final: FULL }, restricted);
      await started.apply({ reader: "bucket", at: HOUR_MS, final: FULL }, restricted);
      await options.beforeRefresh?.(started);
      let batches = 0;
      const racing = new Proxy(env.DB, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
          return async (statements: D1PreparedStatement[]) => {
            batches += 1;
            // The retry carrying the late statements: the refresh commits just before it.
            if (batches === 3)
              for (const refresh of refreshes) await started.apply(refresh, restricted);
            return target.batch(statements);
          };
        },
      });
      if (!options.race) for (const refresh of refreshes) await started.apply(refresh, restricted);
      await options.beforeLate?.(started);
      const delayed = { ...hot, saleEndsAt: undefined };
      const late = await started.apply(delayed, options.race ? { db: racing } : {});
      const again = await started.apply(delayed);
      const out = await started.outputs();
      const pages = await paged(started.product, started.base);
      await started.apply({ reader: "bucket", at: 4 * HOUR_MS, final: 999 }, restricted);
      const later = await started.outputs();
      return { ...started, late, again, out, pages, later, batches };
    }
    const refresh: Reading = { reader: "bucket", at: 2 * HOUR_MS, final: 999 };
    // The bucket's 1h read as a row written before 0052 holds it; its 2h refresh then runs on this code.
    const premigration = ({ product }: ReturnType<typeof start>) =>
      env.DB.prepare(
        `UPDATE price_check SET source_ref = NULL, source_route = NULL, fetch_step = NULL, api_sellable = NULL,
           previous_success_at = NULL, source_read_at = NULL, previous_read = NULL
         WHERE store = ?1 AND region = 'us' AND check_key = ?2`,
      )
        .bind(store, bucketKey(product))
        .run();

    it.each([
      ["committed before it", false],
      ["committing during its retry", true],
    ])("keeps both readings of 1h when the bucket's 2h refresh is %s", async (_, race) => {
      const run = await afterRefreshes([refresh], { race });
      if (race) expect(run.batches).toBeGreaterThan(3);
      expect(run.late.current).toBe(`999@${2 * HOUR_MS}`);
      expect(run.late.applied).toMatchObject({ changes: 0, priceRowsWritten: 2 });
      expect(run.again.applied).toMatchObject({ changes: 0, priceRowsWritten: 0 });
      expect(run.out.history).toEqual([
        { at: 0, final: FULL },
        { at: 2 * HOUR_MS, final: 999 },
      ]);
      expect(run.out.points.toSorted((a, b) => a.final - b.final)).toEqual([
        { at: HOUR_MS, final: SALE, ends: null, conflict: true, source: expect.any(String) },
        { at: HOUR_MS, final: FULL, ends: null, conflict: true, source: expect.any(String) },
      ]);
      for (const point of run.out.points)
        expect(await rawSource(point.source)).toEqual([
          expect.objectContaining({
            body: `${store}:${run.product}:${point.final === FULL ? "bucket" : "hot"}:${point.final}:${run.base + HOUR_MS}`,
          }),
        ]);
      expect(run.out.hourly).toEqual([
        `${FULL}`,
        expect.stringMatching(/^(1199 point\/2400 point|2400 point\/1199 point)$/),
        "999",
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(run.out.alerts).toEqual([{ previous_minor: FULL, final_minor: 999, at: 2 * HOUR_MS }]);
      expect(run.pages.filter(({ kind }) => kind === "point")).toHaveLength(2);
      expect(run.pages).toHaveLength(4);
      // A later refresh changes neither point.
      expect(run.later.points).toEqual(run.out.points);
    });

    it("keeps only the late reading, unordered, when the bucket has read twice since", async () => {
      const run = await afterRefreshes([
        refresh,
        { reader: "bucket", at: 3 * HOUR_MS, final: 999 },
      ]);
      expect(run.out.points).toEqual([
        { at: HOUR_MS, final: SALE, ends: null, conflict: false, source: expect.any(String) },
      ]);
      expect(run.late.current).toBe(`999@${2 * HOUR_MS}`);
      expect(run.again.applied).toMatchObject({ priceRowsWritten: 0 });
    });

    it.each([["the 1h read predates 0052", premigration]])(
      "exports the 1h confirmation without a source when %s",
      async (_, beforeRefresh) => {
        const run = await afterRefreshes([refresh], { beforeRefresh });
        const response = await call(`/v1/prices/${store}/${run.product}/history?region=us`, {
          key,
          origin: `https://${crypto.randomUUID()}.test`,
        });
        const { points } = await response.json<{ points: Exported[] }>();
        expect(points.find((point) => point.price.finalMinor === FULL)).toMatchObject({
          observedAt: new Date(run.base + HOUR_MS).toISOString(),
          conflict: true,
          provenance: { route: null, fetchStep: null, apiSellable: null, sourceRef: null },
        });
        expect(points).toHaveLength(2);
      },
    );

    it("keeps the 1h confirmation private when the 2h refresh ran on the code before 0052", async () => {
      const run = await afterRefreshes([], {
        beforeLate: async ({ base, product }) =>
          // That code's upsert of the 2h read: last_success_at and confirmed, nothing 0052 added.
          env.DB.prepare(
            `UPDATE price_check SET checked_at = ?1, last_success_at = ?1, body_hash = 'rolled-back',
               confirmed = json_object(?2, ?1), confirmed_count = 1
             WHERE store = ?3 AND region = 'us' AND check_key = ?4`,
          )
            .bind(base + 2 * HOUR_MS, product, store, bucketKey(product))
            .run(),
      });
      // Nothing recorded what the bucket read before its 2h read, so only the late reading is kept.
      expect(run.out.points).toEqual([
        { at: HOUR_MS, final: SALE, ends: null, conflict: false, source: expect.any(String) },
      ]);
    });

    it.each([
      ["recorded", async () => undefined],
      ["missing", premigration],
    ])(
      "exports only the HOT reading, as if the restricted bucket never read, when its 1h provenance is %s",
      async (_, beforeRefresh) => {
        const run = await afterRefreshes([refresh], { restricted: true, beforeRefresh });
        // The public-only control: the HOT reading alone.
        const control = start();
        const delayed = { ...hot, saleEndsAt: undefined };
        await control.apply(delayed);
        await control.apply(delayed);
        const out = await control.outputs();
        const strip = ({ history, points, alerts, hourly }: typeof out) => ({
          history,
          points,
          alerts,
          hourly,
        });
        expect(strip(run.out)).toEqual(strip(out));
        expect(strip(run.later)).toEqual(strip(out));
        expect(run.out.history).toEqual([{ at: HOUR_MS, final: SALE }]);
        expect(run.again.applied).toMatchObject({ priceRowsWritten: 0 });
      },
    );

    it.each([
      ["before its first write", 1],
      ["before it is classified", 2],
      ["before its retry", 3],
    ])("records a point once when the same reading also commits %s", async (_, batch) => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: FULL });
      await causes[0][1](started);
      let batches = 0;
      let delivered: Awaited<ReturnType<typeof started.apply>> | undefined;
      const racing = new Proxy(env.DB, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
          return async (statements: D1PreparedStatement[]) => {
            batches += 1;
            if (batches === batch) delivered = await started.apply(hot);
            return target.batch(statements);
          };
        },
      });
      const first = await started.apply(hot, { db: racing });
      expect(delivered?.applied).toMatchObject({ changes: 0, priceRowsWritten: 1 });
      expect(first.applied).toMatchObject({ changes: 0, priceRowsWritten: 0, checkRowsWritten: 0 });
      expect((await started.outputs()).points).toHaveLength(1);
    });

    // The bucket's 1h response commits after its own 2h response.
    describe("and is a check's own older response", () => {
      const own: Reading = { reader: "bucket", at: HOUR_MS, final: SALE };

      it.each<[string, Reading, { missing?: boolean }, [number, number][]]>([
        [
          "ends at its next confirmation",
          { reader: "bucket", at: 2 * HOUR_MS, final: FULL },
          {},
          [[2, FULL]],
        ],
        [
          "ends at its next change",
          { reader: "bucket", at: 2 * HOUR_MS, final: 999 },
          {},
          [[2, 999]],
        ],
        [
          "starts the change its next read found",
          { reader: "bucket", at: 2 * HOUR_MS, final: SALE },
          {},
          [],
        ],
        [
          "holds when its next read missed the product",
          { reader: "bucket", at: 2 * HOUR_MS, final: FULL },
          { missing: true },
          [],
        ],
      ])("%s", async (_, newer, options, then) => {
        const started = start();
        await started.apply({ reader: "bucket", at: 0, final: FULL });
        await started.apply(newer, options);
        await started.apply(own);
        const out = await started.outputs();
        expect(out.history).toEqual([
          { at: 0, final: FULL },
          { at: HOUR_MS, final: SALE },
          ...then.map(([hour, final]) => ({ at: hour * HOUR_MS, final })),
        ]);
        expect(out.points).toEqual([]);
        const again = await started.apply(own);
        expect(again.applied).toMatchObject({
          changes: 0,
          priceRowsWritten: 0,
          checkRowsWritten: 0,
        });
        expect(await started.outputs()).toEqual(out);
      });

      it("is a point when the check has read three times since", async () => {
        const started = start();
        for (const at of [0, 2, 3, 4])
          await started.apply({ reader: "bucket", at: at * HOUR_MS, final: FULL });
        const late = await started.apply(own);
        expect(late.current).toBe(`${FULL}@0`);
        const out = await started.outputs();
        expect(out.history).toEqual([{ at: 0, final: FULL }]);
        expect(out.points).toMatchObject([{ at: HOUR_MS, final: SALE, conflict: false }]);
        const again = await started.apply(own);
        expect(again.applied).toMatchObject({
          changes: 0,
          priceRowsWritten: 0,
          checkRowsWritten: 0,
        });
      });

      it("ends another reader's older drop where it confirmed the price", async () => {
        const started = start();
        await started.apply({ reader: "bucket", at: 0, final: FULL });
        await started.apply({ reader: "bucket", at: 3 * HOUR_MS, final: FULL });
        await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: FULL });
        await started.apply(hot);
        const { history } = await started.outputs();
        expect(history).toEqual([
          { at: 0, final: FULL },
          { at: HOUR_MS, final: SALE },
          { at: 2 * HOUR_MS, final: FULL },
        ]);
      });
    });

    // Each product is stored once, at its first offer that changes the price, as when it is read on time.
    it.each([
      ["the same price", {}],
      ["the price in effect first", { listedFirst: FULL }],
    ])("places a product once when a late response lists it twice, with %s", async (_, options) => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: FULL });
      await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: 999 });
      const late = await started.apply(hot, { alongside: started.product, ...options });
      expect(late.applied.changes).toBe(1);
      expect(late.applied.changedProductIds).toEqual([started.product]);
      expect((await started.outputs()).history).toEqual([
        { at: 0, final: FULL },
        { at: HOUR_MS, final: SALE },
        { at: 2 * HOUR_MS, final: 999 },
      ]);
    });

    // The HOT drop is a point, because the bucket's confirmation after it has no source. HOT read that drop at 1h,
    // not the full price, so an even older reading must not end there at the full price.
    it("does not take a reader's own point for a confirmation of the recorded price", async () => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: FULL });
      await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: FULL }, { offers: false });
      await started.apply(hot);
      await started.apply({ reader: "warm", at: HOUR_MS / 2, final: 999 });
      const { history, points } = await started.outputs();
      expect(history).toEqual([{ at: 0, final: FULL }]);
      expect(points.map(({ at, final }) => [at / HOUR_MS, final])).toEqual([
        [0.5, 999],
        [1, SALE],
      ]);
    });

    it("keeps a point once when a later reading can be placed beside it", async () => {
      const started = start();
      await started.apply({ reader: "bucket", at: 0, final: FULL });
      await causes[0][1](started);
      await started.apply(hot);
      await started.apply({ reader: "bucket", at: 2 * HOUR_MS, final: 999 });
      // A HOT reading after the bucket's last confirmation of the full price can be ordered.
      const placed = await started.apply({ reader: "hot", at: HOUR_MS + 30 * 60_000, final: SALE });
      expect(placed.applied.changes).toBe(1);
      const out = await started.outputs();
      expect(out.history).toEqual([
        { at: 0, final: FULL },
        { at: HOUR_MS + 30 * 60_000, final: SALE },
        { at: 2 * HOUR_MS, final: 999 },
      ]);
      expect(out.points).toMatchObject([{ at: HOUR_MS, final: SALE, conflict: false }]);
      expect(out.hourly).toEqual([
        `${FULL}`,
        `${SALE} point/${SALE}`,
        "999",
        "unknown",
        "unknown",
        "unknown",
      ]);
    });
  });

  // Every read of every store updates its check, so what that keeps of earlier reads must stay linear.
  it("reads a few rows per product when a check of 100 products repeats", async () => {
    let rowsRead = 0;
    const counting = new Proxy(env.DB, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          rowsRead = results.reduce((sum, { meta }) => sum + meta.rows_read, 0);
          return results;
        };
      },
    });
    const { adapter, crossCheckKeys } = caller(store, "9200000", "side");
    // A day after one product left the listing, its confirmation is dropped and nothing is merged again.
    for (const [hour, size] of [
      [0, 101],
      [1, 100],
      [2, 100],
      [30, 100],
      [31, 100],
    ])
      await applyOffers({ ...env, DB: counting }, adapter, {
        region: "us",
        checkKey: `repeated:${store}`,
        crossCheckKeys,
        unconfirmedIds: [],
        fetchedAt: day + hour * HOUR_MS,
        rawResponses: [],
        bodyHash: "same",
        offers: Array.from({ length: size }, (_, index) => ({
          productId: `${index}-repeated`,
          status: "priced" as const,
          currency: "USD",
          initialMinor: FULL,
          finalMinor: FULL,
          discountPercent: 0,
        })),
      });
    expect(rowsRead).toBeGreaterThan(100);
    expect(rowsRead).toBeLessThan(500);
  });

  it("writes nothing when a late reading is delivered again", async () => {
    const events = readings(SALE, FULL);
    const late = await replay(store, events, HOT_COMMITS_LATE);
    const again = await read(store, late.product, { ...events[1], at: late.base + events[1].at });
    expect(again.applied).toMatchObject({ changes: 0, priceRowsWritten: 0 });
    expect((await outputs(store, late.product, late.base)).history).toHaveLength(4);
  });
});
