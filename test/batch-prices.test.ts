import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { call, createAccount, migrate } from "./helpers";
import { DAY_MS } from "../src/prices/engine";
import { WINDOWS } from "../src/prices/lows";
import { BATCH_IDS_MAX, priceHandlers } from "../src/prices/read";

let apiKey = "";
const get = (path: string) => call(path, { key: apiKey });
const now = Date.now();

interface Change {
  at: number;
  initial: number;
  final: number;
}

/** Records a Steam product's price changes in one region, ending in its current row. */
async function track(productId: string, region: string, currency: string, changes: Change[]) {
  const statements = changes.map((change) =>
    env.DB.prepare(
      `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
         final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES ('steam', ?1, ?2, ?3, 'priced', ?4, ?5, ?6, ?7, ?8, 'store_api', 'direct', 1, 'test')`,
    ).bind(productId, region, change.at, currency, change.initial, change.final, Math.round(100 - (change.final * 100) / change.initial), `${change.initial}:${change.final}`),
  );
  const last = changes[changes.length - 1];
  const low = changes.reduce((min, change) => (change.final < min.final ? change : min), changes[0]);
  statements.push(
    env.DB.prepare(
      `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
         discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
         low_currency, low_minor, low_since)
       VALUES ('steam', ?1, ?2, 'priced', ?3, ?4, ?5, ?6, ?7, ?8, 'store_api', 'direct', 1, 'test', ?9, ?3, ?10, ?11)`,
    ).bind(
      productId,
      region,
      currency,
      last.initial,
      last.final,
      Math.round(100 - (last.final * 100) / last.initial),
      `${last.initial}:${last.final}`,
      last.at,
      changes[0].at,
      low.final,
      low.at,
    ),
  );
  await env.DB.batch(statements);
}

interface BatchBody {
  store: string;
  region: string | null;
  items: { store: string; productId: string; prices: Record<string, unknown>[] | null; error?: string }[];
}

beforeAll(async () => {
  await migrate();
  apiKey = (await createAccount({ plan: "internal" })).key;
  await track("9100001", "us", "USD", [
    { at: now - 40 * DAY_MS, initial: 1999, final: 1999 },
    { at: now - 2 * DAY_MS, initial: 1999, final: 999 },
  ]);
  await track("9100001", "ca", "CAD", [{ at: now - 3 * DAY_MS, initial: 2599, final: 2599 }]);
  await track("9100002", "us", "USD", [{ at: now - DAY_MS, initial: 499, final: 499 }]);
  // A 500 run of 60 changes (the initial price alternates) before the 12-month window, then 900.
  const windowStart = now - WINDOWS.months12;
  const run = Array.from({ length: 60 }, (_, index) => ({
    at: windowStart - (60 - index) * DAY_MS,
    initial: index % 2 === 0 ? 1000 : 1100,
    final: 500,
  }));
  await track("9100003", "us", "USD", [...run, { at: now - 10 * DAY_MS, initial: 1000, final: 900 }]);
});

describe("batch current prices", () => {
  it("returns each id's product body in request order, with untracked and malformed ids as entries", async () => {
    const response = await get("/v1/prices/steam?ids=9100001,123,abc,9100001,%209100002%20&region=us");
    expect(response.status).toBe(200);
    const body = await response.json<BatchBody>();
    expect(body.store).toBe("steam");
    expect(body.region).toBe("us");
    expect(body.items.map((item) => [item.productId, item.error ?? "ok"])).toEqual([
      ["9100001", "ok"],
      ["123", "not_tracked"],
      ["abc", "invalid_product_id"],
      ["9100002", "ok"],
    ]);
    expect(body.items[1]).toEqual({ store: "steam", productId: "123", prices: null, error: "not_tracked" });
    for (const item of [body.items[0], body.items[3]]) {
      const single = await (await get(`/v1/prices/steam/${item.productId}?region=us`)).json();
      expect(item).toEqual(single);
    }
  });

  it("serves every region without a region filter, like the product route", async () => {
    const body = await (await get("/v1/prices/steam?ids=9100001,9100002")).json<BatchBody>();
    expect(body.region).toBeNull();
    expect(body.items[0].prices?.map((price) => price.region)).toEqual(["ca", "us"]);
    expect(body.items[0]).toEqual(await (await get("/v1/prices/steam/9100001")).json());
    expect(body.items[1]).toEqual(await (await get("/v1/prices/steam/9100002")).json());
  });

  it("bounds the 12-month low's lookback to the last 50 changes before the window", async () => {
    const body = await (await get("/v1/prices/steam?ids=9100003&region=us")).json<BatchBody>();
    const lows = body.items[0].prices?.[0].lows as { months12: { finalMinor: number; since: string; sinceExact: boolean } };
    // The 500 run started 60 changes before the window; the read sees only the last 50 of them.
    expect(lows.months12).toEqual({
      finalMinor: 500,
      since: new Date(now - WINDOWS.months12 - 50 * DAY_MS).toISOString(),
      sinceExact: false,
    });
    expect(body.items[0]).toEqual(await (await get("/v1/prices/steam/9100003?region=us")).json());
  });

  it("reads 50 ids in one D1 batch of three statements", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => String(9100001 + index));
    const calls: string[] = [];
    const counting = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === "batch") {
          return (statements: D1PreparedStatement[]) => {
            calls.push(`batch:${statements.length}`);
            return target.batch(statements);
          };
        }
        if (property === "exec" || property === "dump") calls.push(String(property));
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const url = new URL(`https://game-data-api.test/v1/prices/steam?ids=${ids.join(",")}`);
    const response = await priceHandlers.list({
      request: new Request(url),
      env: { ...env, DB: counting },
      ctx: {} as ExecutionContext,
      url,
      params: { store: "steam" },
      requestId: "test",
    });
    const body = await response.json<BatchBody>();
    expect(body.items).toHaveLength(50);
    expect(body.items.filter((item) => item.prices !== null).map((item) => item.productId)).toEqual(["9100001", "9100002", "9100003"]);
    expect(calls).toEqual(["batch:3"]);
  });

  it("enforces the id limit after dropping duplicates", async () => {
    const ids = Array.from({ length: BATCH_IDS_MAX }, (_, index) => String(9200001 + index));
    const full = await get(`/v1/prices/steam?ids=${[...ids, ...ids].join(",")}&region=us`);
    expect(full.status).toBe(200);
    expect((await full.json<BatchBody>()).items).toHaveLength(BATCH_IDS_MAX);
    const over = await get(`/v1/prices/steam?ids=${[...ids, "9300001"].join(",")}&region=us`);
    expect(over.status).toBe(400);
    expect((await over.json<{ error: { code: string } }>()).error.code).toBe("too_many_ids");
  });

  it("rejects an empty id list, a bad region and listing parameters", async () => {
    const code = async (path: string) => {
      const response = await get(path);
      return [response.status, (await response.json<{ error: { code: string } }>()).error.code];
    };
    expect(await code("/v1/prices/steam?ids=")).toEqual([400, "ids_required"]);
    expect(await code("/v1/prices/steam?ids=,,")).toEqual([400, "ids_required"]);
    expect(await code("/v1/prices/steam?ids=620&region=zz")).toEqual([400, "invalid_region"]);
    expect(await code("/v1/prices/steam?ids=620&region=us&limit=5")).toEqual([400, "invalid_query"]);
    expect(await code("/v1/prices/steam?ids=620&after=1")).toEqual([400, "invalid_query"]);
    expect(await code("/v1/prices/nostore?ids=620")).toEqual([404, "unknown_store"]);
  });
});
