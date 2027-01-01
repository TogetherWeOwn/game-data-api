import { env } from "cloudflare:workers";
import { archivedText } from "./archived-text";
import { admin, call, createAccount, migrate } from "./helpers";
import worker from "../src/index";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  bucketCheckKey,
  bucketOf,
  BUCKETS,
  DAY_MS,
  HOUR_MS,
  sha256Hex,
  stateKey,
} from "../src/prices/engine";
import { STEAM_DAILY_HOURS } from "../src/prices/heat";
import { BLOCK_BACKOFF_MS } from "../src/prices/health";
import { priceHandlers, readCurrentPrices } from "../src/prices/read";
import {
  addRefreshDay,
  applyOffers,
  collectRefreshDays,
  KeyedSteamWebApiRead,
  MAX_BATCH_READ_BYTES,
  refreshBucket,
  type Fetcher,
} from "../src/prices/refresh";
import type { PricedOffer } from "../src/prices/types";
import { dueBucketMessages, runScheduler } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import type { PriceRefreshMessage, PriceSeedMessage } from "../src/prices/types";
import { handleQueue } from "../src/queue";
import { archiveDay } from "../src/prices/archive";
import { getStoreHealth, recordBlock, recordRecovery } from "../src/prices/health";
import {
  resumeStalledSeed,
  SEED_PAGES_PER_STEP,
  SEED_STALL_MS,
  seedSteamTopList,
} from "../src/prices/seed";
import us from "./fixtures/steam-appdetails-us.json";

const ids = ["730", "1091500", "1675200", "620", "99999999"];
const t0 = Date.parse("2026-12-02T12:00:00Z");

let apiKey = "";
beforeAll(async () => {
  await migrate();
  apiKey = (await createAccount({ plan: "internal" })).key;
});

const priceGet = (path: string) => call(path, { key: apiKey });

function message(productIds: string[], region = "us", bucket = 900): PriceRefreshMessage {
  return { kind: "price.refresh", store: "steam", region, bucket, productIds, scheduledAt: t0 };
}

function fetcherFor(body: unknown, calls: string[] = []): Fetcher {
  return async (url) => {
    calls.push(url);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
  };
}

async function count(sql: string, ...bindings: unknown[]): Promise<number> {
  return (
    (await env.DB.prepare(sql)
      .bind(...bindings)
      .first<number>("n")) ?? 0
  );
}

describe("refreshBucket", () => {
  it("writes once, then writes nothing for an identical or replayed read", async () => {
    const calls: string[] = [];
    const first = await refreshBucket(
      env,
      steamAdapter,
      message(ids),
      fetcherFor(us, calls),
      () => t0,
    );
    expect(first).toMatchObject({
      result: "written",
      storeCalls: 1,
      productsChecked: 5,
      changes: 5,
      rejected: 0,
    });
    expect(calls).toHaveLength(1);
    expect(await count("SELECT COUNT(*) AS n FROM game_price_snapshot WHERE region = 'us'")).toBe(
      5,
    );

    const replay = await refreshBucket(
      env,
      steamAdapter,
      message(ids),
      fetcherFor(us),
      () => t0 + HOUR_MS,
    );
    expect(replay).toMatchObject({ result: "unchanged", changes: 0, priceRowsWritten: 0 });

    const reformatted = JSON.stringify(us, null, 1);
    const again = await refreshBucket(
      env,
      steamAdapter,
      message(ids),
      fetcherFor(reformatted),
      () => t0 + 2 * HOUR_MS,
    );
    expect(again).toMatchObject({ result: "unchanged", changes: 0, priceRowsWritten: 0 });
    expect(await count("SELECT COUNT(*) AS n FROM game_price_snapshot WHERE region = 'us'")).toBe(
      5,
    );

    const check = await env.DB.prepare(
      "SELECT * FROM price_check WHERE region = 'us' AND check_key = ?",
    )
      .bind(bucketCheckKey(900))
      .first<{ last_success_at: number }>();
    expect(check?.last_success_at).toBe(t0 + 2 * HOUR_MS);
  });

  it("writes exactly one snapshot per changed product, with provenance", async () => {
    const changed = structuredClone(us);
    changed["620"].data.price_overview = {
      currency: "USD",
      initial: 999,
      final: 499,
      discount_percent: 50,
      initial_formatted: "$9.99",
      final_formatted: "$4.99",
    };
    const at = t0 + 3 * HOUR_MS;
    const outcome = await refreshBucket(
      env,
      steamAdapter,
      message(ids),
      fetcherFor(changed),
      () => at,
    );
    expect(outcome).toMatchObject({ result: "written", changes: 1 });
    // D1 counts the snapshot/current rows, deal, region, history and archive indexes, and trigger writes.
    expect(outcome.priceRowsWritten).toBe(12);

    const current = await env.DB.prepare(
      "SELECT * FROM price_current WHERE product_id = '620' AND region = 'us'",
    ).first();
    expect(current).toMatchObject({
      status: "priced",
      currency: "USD",
      initial_minor: 999,
      final_minor: 499,
      discount_percent: 50,
      changed_at: at,
      source_route: "store_api",
      fetch_step: "direct",
      api_sellable: 1,
    });
    const raw = await env.DATA.get(current!.source_ref as string);
    expect(raw).not.toBeNull();
    const archived = await raw!.json<{ url: string; body: string }[]>();
    expect(JSON.parse(archived[0].body)["620"].data.price_overview.final).toBe(499);
  });

  it("bounds a bucket's bodies by a shared budget, not per read", async () => {
    const calls: string[] = [];
    const big = "{" + " ".repeat(1.9 * 1024 * 1024);
    const oneByOne = { ...steamAdapter, maxBatch: 1 };
    await expect(
      refreshBucket(
        env,
        oneByOne,
        message(ids, "us", 950),
        fetcherFor(big, calls),
        () => t0 + 20 * HOUR_MS,
      ),
    ).rejects.toThrow("body_too_large");
    expect(calls).toHaveLength(5);
  });

  it("caps each batch read at 2 MiB", async () => {
    const calls: string[] = [];
    const over = "{" + " ".repeat(MAX_BATCH_READ_BYTES);
    await expect(
      refreshBucket(
        env,
        steamAdapter,
        message(ids, "us", 951),
        fetcherFor(over, calls),
        () => t0 + 21 * HOUR_MS,
      ),
    ).rejects.toThrow("body_too_large");
    expect(calls).toHaveLength(1);
  });

  it.each(["declared", "streamed"])(
    "keeps a %s oversize Steam response retryable when cancellation rejects",
    async (mode) => {
      const size = MAX_BATCH_READ_BYTES + 1;
      const cancel = vi.fn(async () => {
        throw new Error("cleanup failed");
      });
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(new Uint8Array(size));
      });
      const response = new Response(
        new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }),
        { headers: mode === "declared" ? { "Content-Length": String(size) } : {} },
      );
      const bucket = mode === "declared" ? 952 : 953;
      const at = t0 + 2 * DAY_MS;
      await expect(
        refreshBucket(
          env,
          steamAdapter,
          message(ids, "us", bucket),
          async () => response,
          () => at,
        ),
      ).rejects.toMatchObject({ signal: "body_too_large", blocked: false });
      expect(pull).toHaveBeenCalledTimes(mode === "declared" ? 0 : 1);
      expect(cancel).toHaveBeenCalledOnce();
      expect(await getStoreHealth(env.DB, "steam")).toBeNull();
      expect(
        await env.DB.prepare(
          "SELECT last_error, checked_at, last_success_at FROM price_check WHERE store = 'steam' AND region = 'us' AND check_key = ?",
        )
          .bind(bucketCheckKey(bucket))
          .first(),
      ).toEqual({ last_error: "body_too_large", checked_at: at, last_success_at: null });
    },
  );

  it("ignores a read older than the stored change", async () => {
    const outcome = await refreshBucket(
      env,
      steamAdapter,
      message(ids, "us", 901),
      fetcherFor(us),
      () => t0 + HOUR_MS,
    );
    expect(outcome.changes).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT final_minor FROM price_current WHERE product_id = '620' AND region = 'us'",
      ).first("final_minor"),
    ).toBe(499);
  });

  it("backs off 15 min, then 1 h, then 6 h on repeated blocks and resets after a clean read", async () => {
    const blocked: Fetcher = async () => new Response("Access Denied", { status: 403 });
    const at = t0 + 10 * HOUR_MS;
    expect(
      (await refreshBucket(env, steamAdapter, message(ids, "gb", 1), blocked, () => at)).result,
    ).toBe("blocked");
    let health = await env.DB.prepare("SELECT * FROM store_health WHERE store = 'steam'").first<{
      blocked_until: number;
    }>();
    expect(health?.blocked_until).toBe(at + BLOCK_BACKOFF_MS[0]);

    expect(
      (await refreshBucket(env, steamAdapter, message(ids, "gb", 1), blocked, () => at + 60_000))
        .result,
    ).toBe("skipped_backoff");
    const second = at + BLOCK_BACKOFF_MS[0] + 1;
    await refreshBucket(env, steamAdapter, message(ids, "gb", 1), blocked, () => second);
    health = await env.DB.prepare("SELECT * FROM store_health WHERE store = 'steam'").first();
    expect(health?.blocked_until).toBe(second + BLOCK_BACKOFF_MS[1]);

    const challenge: Fetcher = async () => new Response("<html>challenge</html>", { status: 200 });
    const third = second + BLOCK_BACKOFF_MS[1] + 1;
    await refreshBucket(env, steamAdapter, message(ids, "gb", 1), challenge, () => third);
    health = await env.DB.prepare("SELECT * FROM store_health WHERE store = 'steam'").first();
    expect(health).toMatchObject({
      blocked_until: third + BLOCK_BACKOFF_MS[2],
      last_signal: "non_json_body",
    });

    const gb = JSON.stringify(us).replaceAll("USD", "GBP").replaceAll("$", "£");
    const clean = third + BLOCK_BACKOFF_MS[2] + 1;
    expect(
      (await refreshBucket(env, steamAdapter, message(ids, "gb", 1), fetcherFor(gb), () => clean))
        .result,
    ).toBe("written");
    health = await env.DB.prepare("SELECT * FROM store_health WHERE store = 'steam'").first();
    expect(health).toMatchObject({ state: "ok", consecutive_blocks: 0, blocked_until: null });
  });

  it("treats a mostly unparseable batch as a block and writes no prices", async () => {
    await env.DB.prepare("DELETE FROM store_health").run();
    const broken = Object.fromEntries(ids.map((id) => [id, { success: "maybe" }]));
    const outcome = await refreshBucket(
      env,
      steamAdapter,
      message(ids, "ca", 2),
      fetcherFor(broken),
      () => t0,
    );
    expect(outcome).toMatchObject({ result: "blocked", rejected: 5 });
    expect(await count("SELECT COUNT(*) AS n FROM price_current WHERE region = 'ca'")).toBe(0);
    await env.DB.prepare("DELETE FROM store_health").run();
  });

  it("does not let a delayed read overwrite a newer confirmation", async () => {
    const jpIds = ["8000001"];
    const yen = (final: number) => ({
      "8000001": {
        success: true,
        data: {
          price_overview: {
            currency: "JPY",
            initial: 200000,
            final,
            discount_percent: final === 200000 ? 0 : 50,
            initial_formatted: final === 200000 ? "" : "¥ 2,000",
            final_formatted: final === 200000 ? "¥ 2,000" : "¥ 1,000",
          },
        },
      },
    });
    await refreshBucket(
      env,
      steamAdapter,
      message(jpIds, "jp", 950),
      fetcherFor(yen(200000)),
      () => t0,
    );
    await refreshBucket(
      env,
      steamAdapter,
      message(jpIds, "jp", 950),
      fetcherFor(JSON.stringify(yen(200000), null, 1)),
      () => t0 + 2 * HOUR_MS,
    );
    const late = await refreshBucket(
      env,
      steamAdapter,
      message(jpIds, "jp", 950),
      fetcherFor(yen(100000)),
      () => t0 + HOUR_MS,
    );
    // It is recorded in its place: the drop at 1h, and the return to the full price at 2h.
    expect(late.changes).toBe(2);
    expect(
      await env.DB.prepare(
        "SELECT final_minor FROM price_current WHERE product_id = '8000001'",
      ).first("final_minor"),
    ).toBe(2000);
  });

  it("lets a newer unchanged read win over an older change that commits while it runs", async () => {
    const offer = (finalMinor: number): PricedOffer => ({
      productId: "8100001",
      status: "priced",
      currency: "GBP",
      initialMinor: 1000,
      finalMinor,
      discountPercent: finalMinor === 1000 ? 0 : 50,
    });
    const apply = (target: typeof env, finalMinor: number, fetchedAt: number) =>
      applyOffers(target, steamAdapter, {
        region: "gb",
        checkKey: "bucket:race",
        offers: [offer(finalMinor)],
        unconfirmedIds: [],
        rawResponses: [{ url: "https://store.steampowered.com/", body: String(finalMinor) }],
        bodyHash: `h${finalMinor}`,
        fetchedAt,
      });
    await apply(env, 1000, t0);
    let older: Promise<unknown> | undefined;
    let calls = 0;
    const interleaved = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          calls += 1;
          if (calls === 1) {
            older = apply(env, 500, t0 + HOUR_MS);
            await older;
          }
          return target.batch(statements);
        };
      },
    });
    await apply({ ...env, DB: interleaved }, 1000, t0 + 2 * HOUR_MS);
    expect(older).toBeDefined();
    const current = await env.DB.prepare(
      "SELECT final_minor, changed_at FROM price_current WHERE product_id = '8100001'",
    ).first();
    expect(current).toEqual({ final_minor: 1000, changed_at: t0 + 2 * HOUR_MS });
    const check = await env.DB.prepare(
      "SELECT last_success_at, body_hash FROM price_check WHERE check_key = 'bucket:race'",
    ).first();
    expect(check).toEqual({ last_success_at: t0 + 2 * HOUR_MS, body_hash: "h1000" });
  });

  it("does not lock in an older price when an identical newer body commits after it", async () => {
    const body = (final: number) =>
      JSON.stringify({
        "8300001": {
          success: true,
          data: {
            price_overview: {
              currency: "JPY",
              initial: 199900,
              final,
              discount_percent: final === 199900 ? 0 : 50,
              initial_formatted: final === 199900 ? "" : "¥ 1,999",
              final_formatted: final === 199900 ? "¥ 1,999" : "¥ 999",
            },
          },
        },
      });
    const msg = message(["8300001"], "jp", 951);
    await refreshBucket(env, steamAdapter, msg, fetcherFor(body(99900)), () => t0);
    let calls = 0;
    const interleaved = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          calls += 1;
          if (calls === 1) {
            await refreshBucket(
              env,
              steamAdapter,
              msg,
              fetcherFor(body(199900)),
              () => t0 + HOUR_MS,
            );
          }
          return target.batch(statements);
        };
      },
    });
    await refreshBucket(
      { ...env, DB: interleaved },
      steamAdapter,
      msg,
      fetcherFor(body(99900)),
      () => t0 + 2 * HOUR_MS,
    );
    expect(
      await env.DB.prepare(
        "SELECT final_minor FROM price_current WHERE product_id = '8300001'",
      ).first("final_minor"),
    ).toBe(999);
    await refreshBucket(env, steamAdapter, msg, fetcherFor(body(99900)), () => t0 + 3 * HOUR_MS);
    expect(
      await env.DB.prepare(
        "SELECT final_minor FROM price_current WHERE product_id = '8300001'",
      ).first("final_minor"),
    ).toBe(999);
  });

  it("keeps a confirmation a concurrent read committed for a product this read rejects", async () => {
    const offer: PricedOffer = {
      productId: "8400001",
      status: "priced",
      currency: "USD",
      initialMinor: 999,
      finalMinor: 999,
      discountPercent: 0,
    };
    const apply = (target: typeof env, validated: boolean, at: number) =>
      applyOffers(target, steamAdapter, {
        region: "us",
        checkKey: "bucket:confirm-race",
        offers: validated ? [offer] : [],
        unconfirmedIds: validated ? [] : ["8400001"],
        rawResponses: [{ url: "https://store.steampowered.com/", body: String(at) }],
        bodyHash: `h${at}`,
        fetchedAt: at,
      });
    await apply(env, true, t0);
    let calls = 0;
    const interleaved = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          calls += 1;
          if (calls === 1) await apply(env, true, t0 + HOUR_MS);
          return target.batch(statements);
        };
      },
    });
    await apply({ ...env, DB: interleaved }, false, t0 + 2 * HOUR_MS);
    const confirmed = await env.DB.prepare(
      "SELECT confirmed FROM price_check WHERE check_key = 'bucket:confirm-race'",
    ).first<string>("confirmed");
    expect(JSON.parse(confirmed!)).toEqual({ "8400001": t0 + HOUR_MS });
  });

  it("names each raw response by the digest of exactly what is stored", async () => {
    const ref = await env.DB.prepare(
      "SELECT source_ref FROM price_current WHERE product_id = '620' AND region = 'us'",
    ).first<string>("source_ref");
    const stored = await (await env.DATA.get(ref!))!.text();
    expect(ref!.endsWith(`/${await sha256Hex(stored)}.json`)).toBe(true);
  });

  it("dates a product as checked only when the read validated it", async () => {
    const target = bucketOf("9000000");
    const sameBucket: string[] = [];
    for (let id = 9_000_000; sameBucket.length < 5; id += 1) {
      if (bucketOf(String(id)) === target) sameBucket.push(String(id));
    }
    const priced = Object.fromEntries(
      sameBucket.map((id) => [
        id,
        {
          success: true,
          data: {
            price_overview: {
              currency: "CAD",
              initial: 1999,
              final: 1999,
              discount_percent: 0,
              initial_formatted: "",
              final_formatted: "CDN$ 19.99",
            },
          },
        },
      ]),
    );
    const now = Date.now();
    const first = now - 10 * HOUR_MS;
    const second = now - HOUR_MS;
    const unchanged = now - 5 * HOUR_MS;
    await refreshBucket(
      env,
      steamAdapter,
      message(sameBucket, "ca", target),
      fetcherFor(priced),
      () => first,
    );
    await refreshBucket(
      env,
      steamAdapter,
      message(sameBucket, "ca", target),
      fetcherFor(priced),
      () => unchanged,
    );
    const oneGarbled = {
      ...priced,
      [sameBucket[0]]: { success: true, data: { price_overview: "garbled" } },
    };
    const outcome = await refreshBucket(
      env,
      steamAdapter,
      message(sameBucket, "ca", target),
      fetcherFor(oneGarbled),
      () => second,
    );
    expect(outcome).toMatchObject({ result: "unchanged", rejected: 1 });

    const read = async (id: string) =>
      (
        await (
          await priceGet(`/v1/prices/steam/${id}?region=ca`)
        ).json<{
          prices: { checkedAt: string }[];
        }>()
      ).prices[0].checkedAt;
    expect(await read(sameBucket[0])).toBe(new Date(unchanged).toISOString());
    expect(await read(sameBucket[1])).toBe(new Date(second).toISOString());
    await refreshBucket(
      env,
      steamAdapter,
      message(sameBucket, "ca", target),
      fetcherFor(oneGarbled),
      () => second + 60_000,
    );
    expect(await read(sameBucket[0])).toBe(new Date(unchanged).toISOString());
    const listing = await (
      await priceGet(`/v1/prices/steam?region=ca&limit=1000`)
    ).json<{ items: { productId: string; checkedAt: string }[] }>();
    expect(listing.items.find((item) => item.productId === sameBucket[0])?.checkedAt).toBe(
      new Date(unchanged).toISOString(),
    );
    expect(listing.items.find((item) => item.productId === sameBucket[1])?.checkedAt).toBe(
      new Date(second + 60_000).toISOString(),
    );
  });

  it("splits a bucket larger than one request", async () => {
    const calls: string[] = [];
    const echo: Fetcher = async (url) => {
      calls.push(url);
      const appids = new URL(url).searchParams.get("appids")!.split(",");
      return Response.json(Object.fromEntries(appids.map((id) => [id, { success: false }])));
    };
    const big = Array.from({ length: 150 }, (_, index) => String(5_000_000 + index));
    const outcome = await refreshBucket(env, steamAdapter, message(big, "br", 4), echo, () => t0);
    expect(outcome).toMatchObject({ storeCalls: 2, productsChecked: 150, changes: 150 });
    expect(calls.map((url) => new URL(url).searchParams.get("appids")!.split(",").length)).toEqual([
      100, 50,
    ]);
  });

  it("counts calls, changes and D1 rows per day", async () => {
    const day = await env.DB.prepare(
      "SELECT * FROM price_refresh_day WHERE day = '2026-12-02' AND store = 'steam' AND region = 'us'",
    ).first();
    expect(day).toMatchObject({
      store_calls: 5,
      products_checked: 25,
      changes: 6,
      unchanged_bodies: 1,
    });
    expect(day?.price_rows_written).toBe(45);
  });

  it("revalidates an exact batch and writes one heartbeat on the next UTC day", async () => {
    const productId = "181234567";
    const body = structuredClone(us["620"]);
    body.data.price_overview.currency = "GBP";
    body.data.price_overview.final_formatted = "£9.99";
    const work = message([productId], "gb", 940);
    const beforeMidnight = Date.parse("2026-12-10T23:59:00Z");
    const midnight = beforeMidnight + 60_000;
    const tag = 'W/"store-batch"';
    const modified = "Thu, 10 Dec 2026 23:00:00 GMT";
    const first = await refreshBucket(
      env,
      steamAdapter,
      work,
      async (_url, headers) => {
        expect(headers).toBeUndefined();
        return Response.json(
          { [productId]: body },
          { headers: { ETag: tag, "Last-Modified": modified } },
        );
      },
      () => beforeMidnight,
    );
    expect(first).toMatchObject({ result: "written", changes: 1 });
    const unchanged: Fetcher = async (_url, headers) => {
      expect(headers).toEqual({ "If-None-Match": tag, "If-Modified-Since": modified });
      return new Response(null, { status: 304 });
    };
    const heartbeat = await refreshBucket(env, steamAdapter, work, unchanged, () => midnight);
    expect(heartbeat).toMatchObject({
      result: "unchanged",
      storeCalls: 1,
      changes: 0,
      priceRowsWritten: 0,
    });
    const replay = await refreshBucket(
      env,
      steamAdapter,
      work,
      unchanged,
      () => midnight + HOUR_MS,
    );
    expect(replay).toMatchObject({ changes: 0, priceRowsWritten: 0 });

    const snapshots = await env.DB.prepare(
      "SELECT observed_at, state_key, source_ref FROM game_price_snapshot WHERE store = 'steam' AND region = 'gb' AND product_id = ? ORDER BY observed_at",
    )
      .bind(productId)
      .all();
    expect(snapshots.results).toHaveLength(1);
    const archived = (day: string) =>
      env.DATA.list({ prefix: `history/steam/2026/12/${day}/confirmations/gb/` });
    for (const [day, fetchedAt] of [
      ["10", beforeMidnight],
      ["11", midnight],
    ] as const) {
      const { objects } = await archived(day);
      expect(objects).toHaveLength(1);
      const row = JSON.parse(await archivedText(objects[0].key));
      expect(row).toMatchObject({
        productIds: [productId],
        fetchedAt,
        sourceRef: snapshots.results[0].source_ref,
        sourceRoute: "store_api",
        fetchStep: "direct",
        notModifiedReads: day === "10" ? 0 : 1,
      });
    }
    expect(
      await env.DB.prepare(
        "SELECT changed_at, low_since FROM price_current WHERE store = 'steam' AND region = 'gb' AND product_id = ?",
      )
        .bind(productId)
        .first(),
    ).toMatchObject({ changed_at: beforeMidnight, low_since: beforeMidnight });
    expect(
      await env.DB.prepare(
        "SELECT store_calls, changes, price_rows_written, not_modified_reads FROM price_refresh_day WHERE store = 'steam' AND region = 'gb' AND day = '2026-12-11'",
      ).first(),
    ).toMatchObject({ store_calls: 2, changes: 0, price_rows_written: 0, not_modified_reads: 2 });
    expect(
      await env.DB.prepare(
        "SELECT store_calls, not_modified_reads FROM price_refresh_day WHERE store = 'steam' AND region = 'gb' AND day = '2026-12-10'",
      ).first(),
    ).toMatchObject({ store_calls: 1, not_modified_reads: 0 });

    const expiresAt = beforeMidnight + DAY_MS;
    const fullRead = await refreshBucket(
      env,
      steamAdapter,
      work,
      async (_url, headers) => {
        expect(headers).toBeUndefined();
        return Response.json(
          { [productId]: body },
          { headers: { ETag: tag, "Last-Modified": modified } },
        );
      },
      () => expiresAt,
    );
    expect(fullRead).toMatchObject({ result: "unchanged", changes: 0, priceRowsWritten: 0 });
    const restored = await refreshBucket(
      env,
      steamAdapter,
      work,
      unchanged,
      () => midnight + DAY_MS,
    );
    expect(restored).toMatchObject({ result: "unchanged", changes: 0, priceRowsWritten: 0 });

    const blockedAt = midnight + 2 * DAY_MS;
    const blocked = await refreshBucket(
      env,
      steamAdapter,
      work,
      async () => new Response(null, { status: 429 }),
      () => blockedAt,
    );
    expect(blocked).toMatchObject({ result: "blocked", priceRowsWritten: 0 });
    expect((await archived("13")).objects).toHaveLength(0);
    expect(
      await env.DB.prepare(
        "SELECT last_success_at, checked_at FROM price_check WHERE region = 'gb' AND check_key = ?",
      )
        .bind(bucketCheckKey(940))
        .first(),
    ).toEqual({ last_success_at: midnight + DAY_MS, checked_at: blockedAt });
    await env.DB.prepare("DELETE FROM store_health WHERE store = 'steam'").run();
  });

  it("counts each 304 once when a later request, the parse or the stored body fails", async () => {
    const at = Date.parse("2026-11-05T01:00:00Z");
    const products = Array.from({ length: 150 }, (_, index) => String(7_600_001 + index));
    const work = message(products, "br", 941);
    const priced = structuredClone(us["620"]);
    priced.data.price_overview.currency = "BRL";
    priced.data.price_overview.final_formatted = "R$ 9,99";
    const isFirst = (url: string) => new URL(url).searchParams.get("appids")!.includes(products[0]);
    const answer = (url: string, entry: unknown = priced) =>
      Object.fromEntries(
        new URL(url).searchParams
          .get("appids")!
          .split(",")
          .map((id) => [id, entry]),
      );
    const refresh = (minute: number, second: (url: string) => Response) =>
      refreshBucket(
        env,
        steamAdapter,
        work,
        async (url, conditional) => {
          if (!isFirst(url)) return second(url);
          return conditional
            ? new Response(null, { status: 304 })
            : Response.json(answer(url), { headers: { ETag: '"first"' } });
        },
        () => at + minute * 60_000,
      );
    const counted = () =>
      env.DB.prepare(
        "SELECT store_calls, not_modified_reads, failures FROM price_refresh_day WHERE store = 'steam' AND region = 'br' AND day = '2026-11-05'",
      ).first();
    const valid = (url: string) => Response.json(answer(url));

    await refresh(0, valid);
    expect(await counted()).toEqual({ store_calls: 2, not_modified_reads: 0, failures: 0 });
    await expect(refresh(10, () => new Response(null, { status: 404 }))).rejects.toThrow(
      "http_404",
    );
    expect(await counted()).toEqual({ store_calls: 4, not_modified_reads: 1, failures: 1 });
    expect(await refresh(12, valid)).toMatchObject({ result: "unchanged" });
    expect(await counted()).toEqual({ store_calls: 6, not_modified_reads: 2, failures: 1 });

    const unpriced = (url: string) => Response.json(answer(url, { success: true, data: {} }));
    expect(await refresh(20, unpriced)).toMatchObject({ result: "blocked" });
    expect(await counted()).toEqual({ store_calls: 8, not_modified_reads: 3, failures: 2 });
    await env.DB.prepare("DELETE FROM store_health WHERE store = 'steam'").run();

    const { objects } = await env.DATA.list({ prefix: "raw/validators/v1/steam/" });
    for (const { key } of objects) {
      const { customMetadata } = (await env.DATA.head(key))!;
      await env.DATA.put(key, "not json", { customMetadata });
    }
    expect(await refresh(30, valid)).toMatchObject({ result: "blocked", storeCalls: 1 });
    expect(await counted()).toEqual({ store_calls: 9, not_modified_reads: 4, failures: 3 });
    await env.DB.prepare("DELETE FROM store_health WHERE store = 'steam'").run();
  });
});

describe("store health", () => {
  it("keeps a block recorded while another consumer's probe was in flight", async () => {
    await env.DB.prepare("DELETE FROM store_health").run();
    await recordBlock(env.DB, "steam", "http_429", t0);
    const seenByProbe = await getStoreHealth(env.DB, "steam");
    await recordBlock(env.DB, "steam", "http_403", t0 + 20 * 60_000);
    await recordRecovery(env.DB, seenByProbe, t0 + 21 * 60_000);
    expect(await getStoreHealth(env.DB, "steam")).toMatchObject({
      state: "blocked",
      consecutive_blocks: 2,
    });
    await env.DB.prepare("DELETE FROM store_health").run();
  });

  it("ignores a delayed failure older than a recovery", async () => {
    await env.DB.prepare("DELETE FROM store_health").run();
    await recordBlock(env.DB, "steam", "http_429", t0);
    await recordRecovery(env.DB, await getStoreHealth(env.DB, "steam"), t0 + HOUR_MS);
    await recordBlock(env.DB, "steam", "timeout", t0 + HOUR_MS / 2);
    expect(await getStoreHealth(env.DB, "steam")).toMatchObject({
      state: "ok",
      updated_at: t0 + HOUR_MS,
    });
    await env.DB.prepare("DELETE FROM store_health").run();
  });
});

describe("seed", () => {
  it("builds the list in bounded steps and ignores replayed steps", async () => {
    await env.DB.prepare("DELETE FROM store_health").run();
    let calls = 0;
    const pages: Fetcher = async (url) => {
      calls += 1;
      const params = new URL(url).searchParams;
      const start = Number(params.get("start"));
      const reviews = params.get("sort_by") !== null;
      const ids =
        reviews || start >= 3_000
          ? []
          : Array.from({ length: 100 }, (_, index) => start + index + 1);
      return Response.json({
        success: 1,
        total_count: reviews ? 0 : 3_000,
        results_html: ids.map((id) => `<a data-ds-appid="${id}"></a>`).join(""),
      });
    };
    const sent: PriceSeedMessage[] = [];
    const queue = {
      send: async (body: PriceSeedMessage) => void sent.push(body),
    } as unknown as Queue;
    const seedEnv = { ...env, REFRESH_QUEUE: queue };
    const first = await seedSteamTopList(
      seedEnv,
      { kind: "price.seed", store: "steam", scheduledAt: t0 },
      pages,
      () => t0,
      0,
    );
    expect(first).toMatchObject({ result: "continued", found: 100 * SEED_PAGES_PER_STEP });
    expect(calls).toBe(SEED_PAGES_PER_STEP);
    const step = sent[0];
    const second = await seedSteamTopList(seedEnv, step, pages, () => t0 + 60_000, 0);
    expect(second).toEqual({ result: "done", products: 3_000 });
    expect(await seedSteamTopList(seedEnv, step, pages, () => t0 + 120_000, 0)).toEqual({
      result: "skipped",
      reason: "stale_step",
    });
    const manifest = await (await env.DATA.get("manifests/steam/top.json"))!.json<{
      productIds: string[];
      firstGeneratedAt: number;
    }>();
    expect(manifest.productIds).toHaveLength(3_000);
    expect(manifest.productIds[0]).toBe("1");
    expect(manifest.firstGeneratedAt).toBe(t0 + 60_000);
    await env.DATA.delete("manifests/steam/top.json");
    for (const step of [
      null,
      { run: t0, listing: "x", start: 0, version: 0 },
      { run: t0, listing: "topsellers", start: 50, version: 0 },
    ]) {
      expect(
        await seedSteamTopList(
          seedEnv,
          {
            kind: "price.seed",
            store: "steam",
            scheduledAt: t0,
            step,
          } as unknown as PriceSeedMessage,
          pages,
          () => t0,
          0,
        ),
      ).toEqual({ result: "skipped", reason: "invalid_message" });
    }
    expect(
      await seedSteamTopList(
        seedEnv,
        { kind: "price.seed", store: "steam", scheduledAt: t0 },
        pages,
        () => t0,
        0,
      ),
    ).toEqual({
      result: "skipped",
      reason: "run_active_or_replayed",
    });
  });

  it("keeps a run unfinished until its manifest is published, and never starts over it", async () => {
    const run = t0 + 3 * DAY_MS;
    const pages: Fetcher = async (url) => {
      const start = Number(new URL(url).searchParams.get("start"));
      const reviews = new URL(url).searchParams.get("sort_by") !== null;
      const ids =
        reviews || start >= 1_500
          ? []
          : Array.from({ length: 100 }, (_, index) => 20_000 + start + index);
      return Response.json({
        success: 1,
        total_count: reviews ? 0 : 1_500,
        results_html: ids.map((id) => `<a data-ds-appid="${id}"></a>`).join(""),
      });
    };
    let failPublish = true;
    const flakyData = new Proxy(env.DATA, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "put") return typeof value === "function" ? value.bind(target) : value;
        return async (key: string, ...rest: unknown[]) => {
          if (failPublish && key === "manifests/steam/top.json") throw new Error("R2 unavailable");
          return (target.put as (...args: unknown[]) => unknown)(key, ...rest);
        };
      },
    });
    const sent: PriceSeedMessage[] = [];
    const queue = {
      send: async (body: PriceSeedMessage) => void sent.push(body),
    } as unknown as Queue;
    const seedEnv = { ...env, DATA: flakyData, REFRESH_QUEUE: queue };
    await expect(
      seedSteamTopList(
        seedEnv,
        { kind: "price.seed", store: "steam", scheduledAt: run },
        pages,
        () => run,
        0,
      ),
    ).rejects.toThrow("R2 unavailable");
    expect(
      await env.DB.prepare("SELECT done FROM seed_state WHERE store = 'steam'").first("done"),
    ).toBe(0);
    expect(
      await seedSteamTopList(
        seedEnv,
        { kind: "price.seed", store: "steam", scheduledAt: run + HOUR_MS },
        pages,
        () => run + HOUR_MS,
        0,
      ),
    ).toEqual({ result: "skipped", reason: "run_active_or_replayed" });
    failPublish = false;
    expect(await resumeStalledSeed(seedEnv, run + SEED_STALL_MS + 60_000)).toBe(true);
    expect(await seedSteamTopList(seedEnv, sent[0], pages, () => run + HOUR_MS, 0)).toEqual({
      result: "done",
      products: 1_500,
    });
    expect(
      await env.DB.prepare("SELECT done FROM seed_state WHERE store = 'steam'").first("done"),
    ).toBe(1);
    await env.DATA.delete("manifests/steam/top.json");
  });

  it("resumes a run whose continuation was lost, exactly once", async () => {
    const run = t0 + 5 * DAY_MS;
    const pages: Fetcher = async (url) => {
      const start = Number(new URL(url).searchParams.get("start"));
      const reviews = new URL(url).searchParams.get("sort_by") !== null;
      const ids =
        reviews || start >= 2_500
          ? []
          : Array.from({ length: 100 }, (_, index) => start + index + 1);
      return Response.json({
        success: 1,
        total_count: reviews ? 0 : 2_500,
        results_html: ids.map((id) => `<a data-ds-appid="${id}"></a>`).join(""),
      });
    };
    let sendFails = true;
    const sent: PriceSeedMessage[] = [];
    const queue = {
      send: async (body: PriceSeedMessage) => {
        if (sendFails) throw new Error("queue unavailable");
        sent.push(body);
      },
    } as unknown as Queue;
    const seedEnv = { ...env, REFRESH_QUEUE: queue };
    await expect(
      seedSteamTopList(
        seedEnv,
        { kind: "price.seed", store: "steam", scheduledAt: run },
        pages,
        () => run,
        0,
      ),
    ).rejects.toThrow("queue unavailable");
    sendFails = false;
    expect(await resumeStalledSeed(seedEnv, run + 60_000)).toBe(false);
    expect(await resumeStalledSeed(seedEnv, run + SEED_STALL_MS + 60_000)).toBe(true);
    const resumed = sent[0];
    expect(resumed.step).toMatchObject({ listing: "topsellers", start: 2_000, version: 1 });
    expect(await seedSteamTopList(seedEnv, resumed, pages, () => run + HOUR_MS, 0)).toEqual({
      result: "done",
      products: 2_500,
    });
    expect(await seedSteamTopList(seedEnv, resumed, pages, () => run + HOUR_MS, 0)).toEqual({
      result: "skipped",
      reason: "stale_step",
    });
    await env.DATA.delete("manifests/steam/top.json");
  });
});

describe("applyOffers", () => {
  it("only checks overlapping confirmations per product when another unit has a newer read", async () => {
    const offers: PricedOffer[] = Array.from({ length: 100 }, (_, index) => ({
      productId: String(7_400_000 + index),
      status: "priced",
      currency: "USD",
      initialMinor: 2000,
      finalMinor: 2000,
      discountPercent: 0,
    }));
    const snapshotReads: number[] = [];
    const db = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          snapshotReads.push(results[0].meta.rows_read ?? 0);
          return results;
        };
      },
    });
    const input = {
      region: "us",
      checkKey: "bucket:overlap-test",
      offers,
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: "overlap-test",
      fetchedAt: t0,
    };
    const hotKey = "bucket:overlap-hot";
    await applyOffers(env, steamAdapter, input);
    await applyOffers(env, steamAdapter, {
      ...input,
      checkKey: hotKey,
      offers: [],
      confirmedIds: [offers[0].productId],
      fetchedAt: t0 + 2,
    });
    const overlapping = {
      ...input,
      offers: offers.map((offer) => ({ ...offer, finalMinor: 1000, discountPercent: 50 })),
      crossCheckKeys: () => [hotKey],
    };
    const late = await applyOffers(env, steamAdapter, { ...overlapping, fetchedAt: t0 + 1 });
    expect(late.changedProductIds).toEqual(offers.slice(1).map((offer) => offer.productId));

    const later = await applyOffers({ ...env, DB: db }, steamAdapter, {
      ...overlapping,
      offers,
      fetchedAt: t0 + 3,
    });
    expect(later.changedProductIds).toEqual(offers.slice(1).map((offer) => offer.productId));
    const repeat = await applyOffers({ ...env, DB: db }, steamAdapter, {
      ...input,
      fetchedAt: t0 + 4,
    });
    expect(repeat.changes).toBe(0);
    const noOverlap = await applyOffers({ ...env, DB: db }, steamAdapter, {
      ...input,
      fetchedAt: t0 + 5,
      crossCheckKeys: () => [hotKey],
    });
    expect(noOverlap.changes).toBe(0);
    expect(snapshotReads[2] - snapshotReads[1]).toBeLessThan(10);
  });

  it("writes a large read with a bounded statement count and keeps the first change for a repeated ID", async () => {
    const offers: PricedOffer[] = Array.from({ length: 251 }, (_, index) => ({
      productId: String(7_500_000 + index),
      status: "priced",
      currency: "USD",
      initialMinor: 2000,
      finalMinor: 1000,
      discountPercent: 50,
    }));
    const statementsPerBatch: number[] = [];
    const db = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return (statements: D1PreparedStatement[]) => {
          statementsPerBatch.push(statements.length);
          return target.batch(statements);
        };
      },
    });
    const input = {
      region: "us",
      checkKey: "listing:bulk-test",
      offers: [...offers, { ...offers[0], finalMinor: 2000, discountPercent: 0 }],
      rawResponses: [],
      bodyHash: "bulk-test",
      fetchedAt: t0,
      unconfirmedIds: [],
    };
    const result = await applyOffers({ ...env, DB: db }, steamAdapter, input);
    expect(result.changedProductIds).toEqual(offers.map((offer) => offer.productId));
    expect(statementsPerBatch).toEqual([6]);
    expect(
      await env.DB.prepare("SELECT final_minor FROM price_current WHERE product_id = ?1")
        .bind(offers[0].productId)
        .first("final_minor"),
    ).toBe(1000);
    expect((await applyOffers(env, steamAdapter, input)).changes).toBe(0);
  });

  it("keeps a stored sale end when the source does not report one, and clears it on null", async () => {
    const base: PricedOffer = {
      productId: "7000001",
      status: "priced",
      currency: "EUR",
      initialMinor: 2000,
      finalMinor: 1000,
      discountPercent: 50,
    };
    const apply = (offer: PricedOffer, fetchedAt: number) =>
      applyOffers(env, steamAdapter, {
        region: "de",
        checkKey: "listing:test",
        offers: [offer],
        rawResponses: [],
        bodyHash: String(fetchedAt),
        fetchedAt,
        unconfirmedIds: [],
      });
    const saleEndsAt = t0 + 48 * HOUR_MS;
    expect(await apply({ ...base, saleEndsAt }, t0)).toMatchObject({
      changes: 1,
      changedProductIds: ["7000001"],
    });
    expect((await apply(base, t0 + HOUR_MS)).changes).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT sale_ends_at FROM price_current WHERE product_id = '7000001'",
      ).first("sale_ends_at"),
    ).toBe(saleEndsAt);
    expect((await apply({ ...base, saleEndsAt: null }, t0 + 2 * HOUR_MS)).changes).toBe(1);
  });
});

describe("sale end inheritance", () => {
  const sale = (productId: string, initialMinor = 2000, finalMinor = 1000): PricedOffer => ({
    productId,
    status: "priced",
    currency: "EUR",
    initialMinor,
    finalMinor,
    discountPercent: Math.round((1 - finalMinor / initialMinor) * 100),
  });
  const apply = (target: typeof env, offer: PricedOffer, at: number) =>
    applyOffers(target, steamAdapter, {
      region: "de",
      checkKey: `listing:${offer.productId}`,
      offers: [offer],
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: String(at),
      fetchedAt: at,
    });
  const endOf = (productId: string) =>
    env.DB.prepare("SELECT sale_ends_at FROM price_current WHERE product_id = ?")
      .bind(productId)
      .first("sale_ends_at");

  it("does not carry an end to a different sale or past its expiry", async () => {
    await apply(env, { ...sale("7100001"), saleEndsAt: t0 + 10 * HOUR_MS }, t0);
    await apply(env, sale("7100001", 4000, 2000), t0 + HOUR_MS);
    expect(await endOf("7100001")).toBeNull();

    await apply(env, { ...sale("7100002"), saleEndsAt: t0 + 2 * HOUR_MS }, t0);
    await apply(env, sale("7100002"), t0 + 3 * HOUR_MS);
    expect(await endOf("7100002")).toBeNull();
  });

  it("keeps the end of a sale too small to round to 1%", async () => {
    await apply(env, { ...sale("7100009", 1999, 1990), saleEndsAt: t0 + 10 * HOUR_MS }, t0);
    await apply(env, { ...sale("7100009", 1999, 1990), saleEndsAt: undefined }, t0 + HOUR_MS);
    expect(await endOf("7100009")).toBe(t0 + 10 * HOUR_MS);
  });

  it("keeps an extension that commits while a listing read without an end is in flight", async () => {
    await apply(env, { ...sale("7100003"), saleEndsAt: t0 + HOUR_MS / 2 }, t0);
    let calls = 0;
    const interleaved = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          calls += 1;
          if (calls === 1) {
            await apply(
              env,
              { ...sale("7100003"), saleEndsAt: t0 + 48 * HOUR_MS },
              t0 + HOUR_MS / 4,
            );
          }
          return target.batch(statements);
        };
      },
    });
    await apply({ ...env, DB: interleaved }, sale("7100003"), t0 + HOUR_MS / 3);
    expect(await endOf("7100003")).toBe(t0 + 48 * HOUR_MS);
  });
});

describe("stored all-time low", () => {
  it.each([
    { productId: "8200002", finalMinor: 1900, discountPercent: 5, legacyDiscount: 90, low: 1900 },
    { productId: "8200003", finalMinor: 1950, discountPercent: 3, legacyDiscount: 90, low: 1950 },
    { productId: "8200004", finalMinor: 1950, discountPercent: 3, legacyDiscount: 5, low: 1900 },
  ])(
    "keeps a valid cached low when the old discount was $legacyDiscount% and the new price is $finalMinor",
    async ({ productId, finalMinor, discountPercent, legacyDiscount, low }) => {
      const offer: PricedOffer = {
        productId,
        status: "priced",
        currency: "USD",
        initialMinor: 2000,
        finalMinor: 1900,
        discountPercent: 5,
      };
      const replacementAt = t0 + HOUR_MS;
      const observe = (fetchedAt: number, price = offer) =>
        applyOffers(env, steamAdapter, {
          region: "us",
          checkKey: `bucket:lows:${productId}`,
          offers: [price],
          unconfirmedIds: [],
          rawResponses: [],
          bodyHash: String(fetchedAt),
          fetchedAt,
        });
      const read = async (now: number) => {
        const prices = await readCurrentPrices(env, steamAdapter, [offer.productId], ["us"], now);
        return prices.get(offer.productId)?.[0];
      };

      await observe(t0);
      // Simulate an observation stored before discount validation was enforced.
      await env.DB.batch(
        ["price_current", "game_price_snapshot"].map((table) =>
          env.DB.prepare(`UPDATE ${table} SET discount_percent = ?, state_key = ?
          WHERE store = 'steam' AND product_id = ? AND region = 'us'`).bind(
            legacyDiscount,
            stateKey({ ...offer, discountPercent: legacyDiscount }),
            offer.productId,
          ),
        ),
      );
      if (legacyDiscount === 90)
        expect(await read(t0)).toMatchObject({ price: null, lows: { allTime: null } });

      const next = { ...offer, finalMinor, discountPercent };
      expect(await observe(replacementAt, next)).toMatchObject({ changes: 1 });
      expect(await read(replacementAt)).toMatchObject({
        price: { finalMinor, discountPercent },
        lows: {
          allTime: {
            finalMinor: low,
            since: new Date(legacyDiscount === 90 ? replacementAt : t0).toISOString(),
            sinceExact: true,
          },
        },
      });
      expect(await observe(replacementAt, next)).toMatchObject({ changes: 0, priceRowsWritten: 0 });
    },
  );

  it("keeps the start of a low across a list-price-only change and moves it for a new lower price", async () => {
    const offer = (initialMinor: number, finalMinor: number): PricedOffer => ({
      productId: "8200001",
      status: "priced",
      currency: "BRL",
      initialMinor,
      finalMinor,
      discountPercent: Math.round((1 - finalMinor / initialMinor) * 100),
    });
    const apply = (initial: number, final: number, at: number) =>
      applyOffers(env, steamAdapter, {
        region: "br",
        checkKey: "bucket:lows",
        offers: [offer(initial, final)],
        unconfirmedIds: [],
        rawResponses: [],
        bodyHash: String(at),
        fetchedAt: at,
      });
    const low = () =>
      env.DB.prepare(
        "SELECT low_minor, low_since, first_seen_at FROM price_current WHERE product_id = '8200001'",
      ).first();
    await apply(2000, 2000, t0);
    await apply(2000, 1000, t0 + HOUR_MS);
    await apply(1600, 1000, t0 + 2 * HOUR_MS);
    expect(await low()).toEqual({ low_minor: 1000, low_since: t0 + HOUR_MS, first_seen_at: t0 });
    await apply(2000, 2000, t0 + 3 * HOUR_MS);
    await apply(2000, 1000, t0 + 4 * HOUR_MS);
    expect(await low()).toEqual({
      low_minor: 1000,
      low_since: t0 + 4 * HOUR_MS,
      first_seen_at: t0,
    });
    await apply(2000, 800, t0 + 5 * HOUR_MS);
    expect(await low()).toEqual({ low_minor: 800, low_since: t0 + 5 * HOUR_MS, first_seen_at: t0 });
  });
});

describe("queue", () => {
  it("dispatches by kind and acks unknown kinds without retrying", async () => {
    const acked: string[] = [];
    const retried: string[] = [];
    const msg = (id: string, body: unknown) => ({
      id,
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => acked.push(id),
      retry: () => retried.push(id),
    });
    const batch = {
      queue: "test",
      messages: [
        msg("a", { kind: "catalog.unknown" }),
        msg("b", { ...message(["620"], "de", 3), store: "nostore" }),
      ],
      ackAll: () => undefined,
      retryAll: () => undefined,
    } as unknown as MessageBatch<unknown>;
    const failing: Fetcher = async () => {
      throw new TypeError("network down");
    };
    await handleQueue(batch, env, { fetcher: failing, now: () => t0 });
    expect(acked).toEqual(["a"]);
    expect(retried).toEqual(["b"]);
  });
});

describe("keyed Steam Web API reads", () => {
  it("are refused before anything reaches R2 or D1", async () => {
    const keyedUrl = "https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?key=SECRETKEY";
    const before = (await env.DATA.list({ prefix: "raw/steam/us/bucket_77/" })).objects.length;
    await expect(
      applyOffers(env, steamAdapter, {
        region: "us",
        checkKey: "bucket:77",
        offers: [
          {
            productId: "424242",
            status: "priced",
            currency: "USD",
            initialMinor: 999,
            finalMinor: 999,
            discountPercent: 0,
          },
        ],
        unconfirmedIds: [],
        rawResponses: [{ url: keyedUrl, body: "{}" }],
        bodyHash: "0".repeat(64),
        fetchedAt: t0,
      }),
    ).rejects.toBeInstanceOf(KeyedSteamWebApiRead);
    expect((await env.DATA.list({ prefix: "raw/steam/us/bucket_77/" })).objects.length).toBe(
      before,
    );
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM price_check WHERE store = 'steam' AND check_key = 'bucket:77'",
      ).first("n"),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM game_price_snapshot WHERE store = 'steam' AND product_id = '424242' AND observed_at = ?",
      )
        .bind(t0)
        .first("n"),
    ).toBe(0);
  });
});

describe("queue dispatch", () => {
  const batchOf = (...bodies: unknown[]) => {
    const acked: number[] = [];
    const retried: number[] = [];
    const messages = bodies.map((body, index) => ({
      id: String(index),
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => acked.push(index),
      retry: () => retried.push(index),
    }));
    return {
      batch: {
        queue: "test",
        messages,
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<unknown>,
      acked,
      retried,
    };
  };

  it("runs archive and seed jobs, and retries a seed for a store without one", async () => {
    const { batch, acked, retried } = batchOf(
      { kind: "price.archive", store: "steam", day: "2026-11-20" },
      { kind: "price.seed", store: "gog", scheduledAt: t0 },
      { kind: "price.seed", store: "steam", scheduledAt: t0 - DAY_MS },
      null,
    );
    await handleQueue(batch, env, { fetcher: fetcherFor({}), now: () => t0 });
    expect(acked).toEqual([0, 2, 3]);
    expect(retried).toEqual([1]);
    expect(await env.DATA.head("history/steam/2026/11/20/_complete.json")).not.toBeNull();
  });

  it("acks a Steam refresh delivered before the canary gate opened without reading the store", async () => {
    await env.DB.prepare("DELETE FROM store_canary WHERE store = 'steam'").run();
    let storeCalls = 0;
    const counting: Fetcher = async () => {
      storeCalls += 1;
      return new Response("{}");
    };
    const { batch, acked } = batchOf(message(["620"], "us", 5));
    await handleQueue(batch, env, { fetcher: counting, now: () => t0 });
    expect(acked).toEqual([0]);
    expect(storeCalls).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM price_check WHERE store = 'steam' AND check_key = 'bucket:5'",
      ).first("n"),
    ).toBe(0);
  });

  it("keeps each unit confirmation and combines the daily counters of a queue batch", async () => {
    const at = Date.parse("2026-11-29T04:05:00Z");
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('steam', ?1, ?1)",
    )
      .bind(at)
      .run();
    const { batch, acked, retried } = batchOf(
      ...[1800, 1801, 1802].map((bucket) => message(ids, "us", bucket)),
    );
    await handleQueue(batch, env, { fetcher: fetcherFor(us), now: () => at });
    expect(acked).toEqual([0, 1, 2]);
    expect(retried).toEqual([]);
    expect(
      await count(
        "SELECT count(*) AS n FROM price_check WHERE store = 'steam' AND last_success_at = ?",
        at,
      ),
    ).toBe(3);
    expect(
      await env.DB.prepare(`
      SELECT store_calls, products_checked, bookkeeping_batches, counter_rows_saved, check_rows_written
      FROM price_refresh_day WHERE day = '2026-11-29' AND store = 'steam' AND region = 'us'
    `).first(),
    ).toEqual({
      store_calls: 3,
      products_checked: 15,
      bookkeeping_batches: 3,
      counter_rows_saved: 2,
      check_rows_written: 3,
    });
    await env.DB.prepare("DELETE FROM store_canary WHERE store = 'steam'").run();
  });

  it("reports changes a lost counter flush missed, and corrects the gap when counters arrive late", async () => {
    const day = "2026-11-10";
    const at = Date.parse(`${day}T04:05:00Z`);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO store_canary (store, last_run_at, enabled_at) VALUES ('steam', ?1, ?1)",
    )
      .bind(at)
      .run();
    const failing = <T extends object>(target: T, overrides: Partial<T>) =>
      new Proxy(target, {
        get(_, property) {
          if (property in overrides) return overrides[property as keyof T];
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    let flushing = false;
    const overloaded = failing(env.DB, {
      prepare: (sql: string) => {
        flushing ||= sql.includes("INTO price_refresh_day");
        return env.DB.prepare(sql);
      },
      batch: (<T>(statements: D1PreparedStatement[]) =>
        flushing
          ? Promise.reject(new Error("D1_ERROR: D1 DB is overloaded."))
          : env.DB.batch<T>(statements)) as D1Database["batch"],
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { batch, acked } = batchOf(message(["8800901", "8800902"], "us", 1901));
    await handleQueue(
      batch,
      { ...env, DB: overloaded },
      {
        fetcher: fetcherFor({ "8800901": us["620"], "8800902": us["620"] }),
        now: () => at,
      },
    );
    expect(acked).toEqual([0]);
    const [lost] = logged.mock.calls[0][0].unconfirmed;
    expect(lost).toMatchObject({ day, store: "steam", region: "us", counters: { changes: 2 } });
    logged.mockRestore();

    const gap = async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: at });
      const url = new URL("https://game-data-api.test/v1/prices/status?days=1");
      const response = await priceHandlers.status({
        request: new Request(url),
        env,
        ctx: {} as ExecutionContext,
        url,
        params: {},
        requestId: "test",
      });
      vi.useRealTimers();
      const { days } = await response.json<{
        days: { day: string; store: string; changes: number; uncountedChanges: number | null }[];
      }>();
      const row = days.find((entry) => entry.day === day && entry.store === "steam");
      return row && [row.changes, row.uncountedChanges];
    };
    const markerDown = failing(env.DATA, {
      put: ((key: string, value: string) =>
        key.endsWith("_complete.json")
          ? Promise.reject(new Error("marker failed"))
          : env.DATA.put(key, value)) as R2Bucket["put"],
    });
    await expect(archiveDay({ ...env, DATA: markerDown }, "steam", day)).rejects.toThrow(
      "marker failed",
    );
    expect(await gap()).toEqual([0, 2]);
    const late = { ...lost.counters, changes: 1 };
    await addRefreshDay(env.DB, day, "steam", "us", late);
    expect((await archiveDay(env, "steam", day)).rows).toBe(2);
    expect(await gap()).toEqual([1, 1]);
    await addRefreshDay(env.DB, day, "steam", "us", late);
    expect(await gap()).toEqual([2, 0]);
  });

  it("samples unchanged first deliveries while retaining changes, redeliveries and skips", async () => {
    const body = message(["8800808"], "us", 808);
    const storefront = {
      "8800808": {
        success: true,
        data: {
          price_overview: {
            currency: "USD",
            initial: 999,
            final: 613,
            discount_percent: 39,
            initial_formatted: "$9.99",
            final_formatted: "$6.13",
          },
        },
      },
    };
    const deps = { fetcher: fetcherFor(storefront), now: () => t0 + 2 * DAY_MS };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const random = vi.spyOn(Math, "random").mockReturnValue(0.9);
    try {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO store_canary (store, last_run_at, enabled_at) VALUES ('steam', ?, ?)",
      )
        .bind(t0, t0)
        .run();
      await handleQueue(batchOf(body).batch, env, deps);
      const omitted = batchOf(body);
      await handleQueue(omitted.batch, env, deps);
      expect(omitted.acked).toEqual([0]);
      const retry = batchOf(body);
      await handleQueue(
        { ...retry.batch, messages: [{ ...retry.batch.messages[0], attempts: 2 }] },
        env,
        deps,
      );
      random.mockReturnValue(0.05);
      await handleQueue(batchOf(body).batch, env, deps);
      await env.DB.prepare("DELETE FROM store_canary WHERE store = 'steam'").run();
      await handleQueue(batchOf(body).batch, env, deps);
      expect(
        log.mock.calls
          .filter(([entry]) => entry.event === "queue_done")
          .map(([entry]) => [entry.attempts, entry.outcome.result]),
      ).toEqual([
        [1, "written"],
        [2, "unchanged"],
        [1, "unchanged"],
        [1, "skipped_canary_gate"],
      ]);
    } finally {
      random.mockRestore();
      log.mockRestore();
    }
  });
});

describe("archive", () => {
  it("exports every change of a day in parts with a completion marker, and refuses impossible days", async () => {
    const start = Date.parse("2026-12-02T00:00:00Z");
    const expected = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM game_price_snapshot WHERE store = 'steam' AND observed_at >= ?1 AND observed_at < ?2",
    )
      .bind(start, start + DAY_MS)
      .first<number>("n");
    expect(expected).toBeGreaterThan(0);
    const result = await archiveDay(env, "steam", "2026-12-02");
    expect(result.rows).toBe(expected);
    const part = await archivedText("history/steam/2026/12/02/part-00000.ndjson");
    expect(part.trim().split("\n")).toHaveLength(Math.min(expected!, 5_000));
    const marker = await (await env.DATA.get("history/steam/2026/12/02/_complete.json"))!.json<{
      rows: number;
    }>();
    expect(marker.rows).toBe(expected);
    await expect(archiveDay(env, "steam", "2026-02-30")).rejects.toThrow("Invalid archive day");
  });
});

describe("scheduler", () => {
  const manifest = {
    store: "steam",
    generatedAt: t0,
    firstGeneratedAt: t0,
    productIds: Array.from({ length: 10_000 }, (_, index) => String(10 + index * 10)),
    sources: [],
  };

  it("covers every product in every region exactly once per cycle", () => {
    const seen = new Map<string, number>();
    let messages = 0;
    for (let hour = 0; hour < STEAM_DAILY_HOURS; hour += 1) {
      for (const msg of dueBucketMessages(manifest, ["us", "jp"], t0 + hour * HOUR_MS)) {
        messages += 1;
        expect(msg.productIds.length).toBeLessThan(2 * steamAdapter.maxBatch);
        for (const id of msg.productIds) {
          seen.set(`${msg.region}:${id}`, (seen.get(`${msg.region}:${id}`) ?? 0) + 1);
          expect(bucketOf(id)).toBe(msg.bucket);
        }
      }
    }
    expect(seen.size).toBe(20_000);
    expect([...seen.values()].every((times) => times === 1)).toBe(true);
    expect(messages).toBe(BUCKETS * 2);
  });

  it("queues the seed when there is no list yet, once per lease", async () => {
    const sent: unknown[] = [];
    const queue = {
      sendBatch: async (batch: { body: unknown }[]) => void sent.push(...batch.map((m) => m.body)),
    };
    const scheduledEnv = { ...env, REFRESH_QUEUE: queue as unknown as Queue };
    await env.DB.prepare("DELETE FROM store_health").run();
    const [first] = await runScheduler(scheduledEnv, t0);
    expect(first).toMatchObject({ seedQueued: true, archiveQueued: 7, refreshQueued: 1 });
    expect(sent).toContainEqual({ kind: "price.canary", store: "steam", scheduledAt: t0 });
    const [second] = await runScheduler(scheduledEnv, t0 + HOUR_MS);
    expect(second).toMatchObject({ seedQueued: false, archiveQueued: 0 });
    expect(sent).toContainEqual({ kind: "price.archive", store: "steam", day: "2026-12-01" });
    expect(sent).toContainEqual({ kind: "price.seed", store: "steam", scheduledAt: t0 });
    expect(sent).toContainEqual({
      kind: "price.canary",
      store: "steam",
      scheduledAt: t0 + HOUR_MS,
    });
    expect(sent.filter((body) => (body as { store?: string }).store === "steam")).toHaveLength(10);

    await archiveDay(env, "steam", "2026-12-01");
    sent.length = 0;
    const [retry] = await runScheduler(scheduledEnv, t0 + 3 * HOUR_MS);
    expect(retry.archiveQueued).toBe(6);
    expect(sent).not.toContainEqual({ kind: "price.archive", store: "steam", day: "2026-12-01" });

    await env.DATA.put("manifests/steam/top.json", JSON.stringify(manifest));
    sent.length = 0;
    await runScheduler(scheduledEnv, t0 + 4 * HOUR_MS);
    expect(sent.filter((body) => (body as { kind: string }).kind === "price.refresh")).toEqual([]);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, streak_runs, enabled_at) VALUES ('steam', ?1, ?2, ?2, 6, 6, 6, ?2)",
    )
      .bind(t0 - DAY_MS, t0)
      .run();
    const [third] = await runScheduler(scheduledEnv, t0 + 4 * HOUR_MS);
    expect(third.refreshQueued).toBeGreaterThan(0);
    expect(third.seedQueued).toBe(false);
    expect(third.staleRegions).toEqual([]);
    await env.DATA.put(
      "manifests/steam/top.json",
      JSON.stringify({ ...manifest, firstGeneratedAt: t0 - 2 * 24 * HOUR_MS }),
    );
    const [later] = await runScheduler(scheduledEnv, t0 + 5 * HOUR_MS);
    expect(later.staleRegions).toEqual(steamAdapter.regions.map((region) => region.code));

    await recordBlock(env.DB, "steam", "http_429", t0 + 6 * HOUR_MS);
    const [blocked] = await runScheduler(scheduledEnv, t0 + 6 * HOUR_MS + 60_000);
    expect(blocked).toMatchObject({ backingOff: true, refreshQueued: 0 });
    expect(blocked.staleRegions).toEqual(steamAdapter.regions.map((region) => region.code));
    await env.DB.prepare("DELETE FROM store_health").run();

    // With a daily list stored over a day ago, only buckets it already had are expected. R2 dates
    // objects by real upload time, so this step runs the scheduler a day after the upload.
    const oneProduct = { ...manifest, productIds: [manifest.productIds[0]] };
    await env.DATA.put("manifests/steam/2026-12-01.json", JSON.stringify(oneProduct));
    const dayLater = Date.now() + DAY_MS + HOUR_MS;
    const bucket = bucketOf(manifest.productIds[0]);
    for (const region of steamAdapter.regions) {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES ('steam', ?, ?, ?, ?)",
      )
        .bind(region.code, bucketCheckKey(bucket), dayLater, dayLater)
        .run();
    }
    await env.DATA.put(
      "manifests/steam/top.json",
      JSON.stringify({ ...manifest, generatedAt: dayLater, firstGeneratedAt: t0 - 2 * DAY_MS }),
    );
    const [graced] = await runScheduler(scheduledEnv, dayLater);
    expect(graced.staleRegions).toEqual([]);

    const failingList = new Proxy(env.DATA, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === "list")
          return async (options?: R2ListOptions) => {
            if (options?.prefix === "manifests/steam/") throw new Error("R2 list unavailable");
            return target.list(options);
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const [degraded] = await runScheduler(
      { ...scheduledEnv, DATA: failingList },
      dayLater + HOUR_MS,
    );
    expect(degraded.store).toBe("steam");
    expect(degraded.staleRegions).toEqual(steamAdapter.regions.map((region) => region.code));
  }, 30_000);
});

describe("listing snapshot", () => {
  it("never pairs an old price with a confirmation committed during the read", async () => {
    const offer = (finalMinor: number): PricedOffer => ({
      productId: "8500001",
      status: "priced",
      currency: "CAD",
      initialMinor: 1000,
      finalMinor,
      discountPercent: finalMinor === 1000 ? 0 : 50,
    });
    const checkKey = bucketCheckKey(bucketOf("8500001"));
    const apply = (finalMinor: number, at: number) =>
      applyOffers(env, steamAdapter, {
        region: "ca",
        checkKey,
        offers: [offer(finalMinor)],
        unconfirmedIds: [],
        rawResponses: [{ url: "https://store.steampowered.com/", body: `${finalMinor}@${at}` }],
        bodyHash: `listing-${finalMinor}-${at}`,
        fetchedAt: at,
      });
    const old = Date.now() - 96 * HOUR_MS;
    await apply(1000, old);
    let committed = false;
    const interleaved = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          if (!committed) {
            committed = true;
            await apply(500, Date.now());
          }
          return target.batch(statements);
        };
      },
    });
    const response = await priceHandlers.list({
      request: new Request(
        "https://game-data-api.test/v1/prices/steam?region=ca&after=8500000&limit=1",
      ),
      env: { ...env, DB: interleaved },
      ctx: {} as ExecutionContext,
      url: new URL("https://game-data-api.test/v1/prices/steam?region=ca&after=8500000&limit=1"),
      params: { store: "steam" },
      requestId: "test",
    });
    const item = (
      await response.json<{
        items: { productId: string; status: string; price: { finalMinor: number } | null }[];
      }>()
    ).items[0];
    expect(item).toMatchObject({
      productId: "8500001",
      status: "priced",
      price: { finalMinor: 500 },
    });
  });
});

describe("read path", () => {
  it("serves current prices with freshness, lows and provenance", async () => {
    // The 499 snapshot above was recorded three hours after t0.
    vi.useFakeTimers({ toFake: ["Date"], now: t0 + 3 * HOUR_MS });
    const response = await priceGet("/v1/prices/steam/620?region=us").finally(() =>
      vi.useRealTimers(),
    );
    expect(response.status).toBe(200);
    const body = await response.json<{ prices: Record<string, unknown>[] }>();
    expect(body.prices).toHaveLength(1);
    expect(body.prices[0]).toMatchObject({
      region: "us",
      price: {
        currency: "USD",
        exponent: 2,
        initialMinor: 999,
        finalMinor: 499,
        discountPercent: 50,
      },
      provenance: {
        store: "steam",
        storeUrl: "https://store.steampowered.com/app/620/?cc=us",
        route: "store_api",
        fetchStep: "direct",
        apiSellable: true,
      },
      lows: {
        currency: "USD",
        allTime: { finalMinor: 499 },
        months3: { finalMinor: 499, since: new Date(t0 + 3 * HOUR_MS).toISOString() },
      },
    });
  });

  it("serves change history and a keyset-paged listing", async () => {
    const history = await priceGet("/v1/prices/steam/620/history?region=us");
    const changes = (await history.json<{ changes: { price: { finalMinor: number } }[] }>())
      .changes;
    expect(changes.map((change) => change.price.finalMinor)).toEqual([499, 999]);
    const first = await (
      await priceGet("/v1/prices/steam/620/history?region=us&limit=1")
    ).json<{ changes: { price: { finalMinor: number } }[]; next: number }>();
    expect(first.changes.map((change) => change.price.finalMinor)).toEqual([499]);
    const older = await (
      await priceGet(`/v1/prices/steam/620/history?region=us&limit=1&before=${first.next}`)
    ).json<{ changes: { price: { finalMinor: number } }[] }>();
    expect(older.changes.map((change) => change.price.finalMinor)).toEqual([999]);

    const page = await priceGet("/v1/prices/steam?region=us&limit=2");
    const listing = await page.json<{ items: { productId: string }[]; next: string | null }>();
    expect(listing.items.map((item) => item.productId)).toEqual(["1091500", "1675200"]);
    expect(listing.next).toBe("1675200");
    const nextPage = await (
      await priceGet(`/v1/prices/steam?region=us&limit=2&after=${listing.next}`)
    ).json<{ items: { productId: string }[] }>();
    expect(nextPage.items.map((item) => item.productId)).toEqual(["620", "730"]);
  });

  it("rejects bad input and unknown products", async () => {
    const get = (path: string) => priceGet(path);
    expect((await get("/v1/prices/steam/620?region=zz")).status).toBe(400);
    expect((await get("/v1/prices/steam/abc")).status).toBe(400);
    expect((await get("/v1/prices/steam/123456")).status).toBe(404);
    expect((await get("/v1/prices/nostore/1")).status).toBe(404);
    expect((await get("/v1/prices/steam?region=us&limit=5000")).status).toBe(400);
  });

  it("reports refresh volume and D1 writes", async () => {
    const response = await admin("/v1/prices/status");
    const status = await response.json<{
      days: {
        store: string;
        storeCalls: number;
        notModifiedReads: number;
        d1RowsWritten: number;
      }[];
    }>();
    expect(status.days.find((day) => day.store === "steam")?.storeCalls).toBeGreaterThan(0);
    expect(
      status.days.every(
        (day) => Number.isInteger(day.notModifiedReads) && day.notModifiedReads <= day.storeCalls,
      ),
    ).toBe(true);
    const freshness = (status as unknown as { freshness: { productsTracked: number }[] }).freshness;
    expect(freshness.some((row) => Number(row.productsTracked) > 0)).toBe(true);
  });

  it("adds up 304 reads when a queue batch coalesces its day counters", async () => {
    const counters = {
      storeCalls: 1,
      productsChecked: 1,
      unchangedBodies: 0,
      changes: 0,
      rejected: 0,
      failures: 0,
      priceRowsWritten: 0,
      checkRowsWritten: 0,
      bookkeepingBatches: 1,
    };
    // Other tests write Steam counters using the current date in this shared database.
    const key = ["2026-12-30", "batch-304-fixture", "ca"] as const;
    const batch = collectRefreshDays(env.DB);
    await batch.record(...key, counters);
    await batch.record(...key, { ...counters, notModifiedReads: 1 });
    await batch.record(...key, { ...counters, notModifiedReads: 1 });
    await batch.record(...key, counters);
    await batch.flush();
    expect(
      await env.DB.prepare(
        "SELECT store_calls, not_modified_reads FROM price_refresh_day WHERE day = ? AND store = ? AND region = ?",
      )
        .bind(...key)
        .first(),
    ).toMatchObject({ store_calls: 4, not_modified_reads: 2 });
  });

  it("shows operators each store's canary with its last failure text", async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, last_failure, runs, passes, streak_runs, enabled_at) VALUES ('discover', NULL, ?1, NULL, 'only 12 products listed', 1, 0, 0, NULL)",
    )
      .bind(t0)
      .run();
    const status = await (
      await admin("/v1/prices/status")
    ).json<{ canaries: Record<string, unknown>[] }>();
    expect(status.canaries.find((row) => row.store === "discover")).toEqual({
      store: "discover",
      runs: 1,
      passes: 0,
      streakRuns: 0,
      lastRunAt: new Date(t0).toISOString(),
      lastPassAt: null,
      lastFailure: "only 12 products listed",
      gateOpenedAt: null,
    });
  });
});

describe("worker entry points", () => {
  it("runs the scheduler on cron and the dispatcher on queue batches", async () => {
    const sent: unknown[] = [];
    const queue = {
      sendBatch: async (batch: { body: unknown }[]) => void sent.push(...batch.map((m) => m.body)),
      send: async () => undefined,
    } as unknown as Queue;
    await worker.scheduled(
      { scheduledTime: t0 + 20 * DAY_MS, cron: "7 * * * *", noRetry: () => undefined },
      { ...env, REFRESH_QUEUE: queue },
    );
    expect(sent.length).toBeGreaterThan(0);
    let acked = 0;
    await worker.queue(
      {
        queue: "test",
        messages: [
          {
            id: "1",
            body: { kind: "nothing" },
            attempts: 1,
            timestamp: new Date(),
            ack: () => (acked += 1),
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<unknown>,
      env,
    );
    expect(acked).toBe(1);
  });
});

it("logs a batch's rejected rows as counts by fixed code and writes its other prices", async () => {
  await env.DB.prepare("DELETE FROM store_health").run();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const at = Date.parse("2027-02-02T12:00:00Z");
  const reasons = ["missing", "missing", 'price "FAKE region"', "FAKE_UNKNOWN"];
  const { offers } = steamAdapter.parseBatch(JSON.stringify(us), ids, steamAdapter.regions[0]);
  const outcome = await refreshBucket(
    env,
    {
      ...steamAdapter,
      parseBatch: () => ({
        offers,
        rejected: reasons.map((reason) => ({ productId: "FAKE-ID", reason })),
      }),
    },
    message(ids, "us", 3),
    fetcherFor(us),
    () => at,
  );
  expect(outcome).toMatchObject({ productsChecked: 5, rejected: 4 });
  const stored = await env.DB.prepare(
    `SELECT product_id AS productId, final_minor AS finalMinor FROM price_current
     WHERE store = 'steam' AND region = 'us' AND status = 'priced' AND product_id IN (${ids.join()}) ORDER BY product_id`,
  ).all();
  expect(stored.results).toEqual(
    offers
      .flatMap((offer) =>
        offer.status === "priced"
          ? [{ productId: offer.productId, finalMinor: offer.finalMinor }]
          : [],
      )
      .sort((a, b) => (a.productId < b.productId ? -1 : 1)),
  );
  expect(warn.mock.calls).toEqual([
    [
      {
        event: "price_rejected",
        store: "steam",
        region: "us",
        checkKey: bucketCheckKey(3),
        rejected: { availability: 2, price: 1, other: 1 },
        count: 4,
      },
    ],
  ]);
});
