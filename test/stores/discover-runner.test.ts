import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS } from "../../src/prices/engine";
import { getStoreHealth, isBackingOff } from "../../src/prices/health";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import type { PlanEntry, PriceDetailMessage, PriceListingMessage } from "../../src/prices/types";
import { discoverAdapter } from "../../src/stores/discover/adapter";
import {
  DISCOVER_REGIONS,
  discoverListingEntry,
  discoverProductEntry,
} from "../../src/stores/discover/plan";
import page0 from "../fixtures/discover/page0-de.json";
import product from "../fixtures/discover/product-de.json";
import { createAccount } from "../helpers";

const t0 = Date.parse("2026-11-20T12:00:00Z");
const de = DISCOVER_REGIONS[0];
const SALE_ID =
  "brazilian-drug-dealer-3-i-opened-a-portal-to-hell-in-the-favela-trying-to-revive-mit-aia-i-need-to-close-it";
const pageEntry = discoverListingEntry(de);
const sale = page0.content[0];
const saleEntry = discoverProductEntry(de, SALE_ID, sale.productId);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "store_health",
      "store_canary",
      "store_product_slug",
      "listing_dispatch",
      "listing_signal",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

const listing = (sweepAt: number): PriceListingMessage => ({
  kind: "price.listing",
  store: "discover",
  region: "de",
  entry: pageEntry,
  sweep: "full",
  sweepAt,
  first: true,
});
const detail = (
  sweepAt: number,
  entry: PlanEntry = saleEntry,
  requestedAt?: number,
): PriceDetailMessage => ({
  kind: "price.detail",
  store: "discover",
  region: "de",
  entry,
  sweepAt,
  ...(requestedAt !== undefined && { requestedAt }),
});
const serve =
  (body: unknown, status = 200): EntryFetcher =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const confirmed = () =>
  env.DB.prepare(
    "SELECT json_extract(confirmed, '$.\"' || ?1 || '\"') AS at FROM price_check WHERE store = 'discover' AND check_key = ?2",
  )
    .bind(SALE_ID, pageEntry.key)
    .first<number | null>("at");

describe("discover signal-only sweeps", () => {
  it("writes the German SKU from the product read, and stops confirming it once the product is gone", async () => {
    const first = await refreshListingEntry(
      env,
      discoverAdapter,
      listing(t0),
      serve(page0),
      () => t0,
    );
    expect(first).toMatchObject({ priceRowsWritten: 0, storeCalls: 1 });
    expect(first.details).toHaveLength(page0.content.length);
    const queuedEntry = first.details.find((entry) => entry.key === saleEntry.key);
    expect(queuedEntry).toEqual(saleEntry);
    const matched = await refreshListingEntry(
      env,
      discoverAdapter,
      detail(t0, queuedEntry),
      serve(product),
      () => t0 + 60_000,
    );
    expect(matched).toMatchObject({ storeCalls: 1, changes: 1 });
    const row = await env.DB.prepare(
      "SELECT final_minor, initial_minor, currency FROM price_current WHERE store = 'discover' AND product_id = ?",
    )
      .bind(SALE_ID)
      .first();
    expect(row).toEqual({ final_minor: 349, initial_minor: 499, currency: "EUR" });
    const unchanged = await refreshListingEntry(
      env,
      discoverAdapter,
      listing(t0 + 6 * HOUR_MS),
      serve(page0),
      () => t0 + 6 * HOUR_MS,
    );
    expect(unchanged).toMatchObject({ storeCalls: 1, details: [] });
    expect(await confirmed()).toBe(t0 + 6 * HOUR_MS);

    const goneAt = t0 + 2 * DAY_MS + HOUR_MS;
    const gone = await refreshListingEntry(
      env,
      discoverAdapter,
      detail(goneAt, saleEntry, goneAt),
      serve('{"status":404,"message":"No value present"}', 404),
      () => goneAt + 1000,
    );
    expect(gone.result).not.toBe("broken");
    const next = await refreshListingEntry(
      env,
      discoverAdapter,
      listing(goneAt + 6 * HOUR_MS),
      serve(page0),
      () => goneAt + 6 * HOUR_MS,
    );
    expect(await confirmed()).toBeNull();
    expect(next.details).toContainEqual(saleEntry);
  });

  it("preserves price, confirmation, history and alert state for wrong or missing detail UUIDs", async () => {
    const { keyId } = await createAccount({ plan: "starter" });
    await env.DB.prepare(`INSERT INTO price_alerts
      (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, target_minor, created_at, verified_at)
      VALUES ('discover-eur', ?, 'https://example.com/price', 'fixture', 'fixture', '', 'discover', 'de', 'EUR', 200, ?, ?)`)
      .bind(keyId, t0, t0)
      .run();
    await refreshListingEntry(env, discoverAdapter, listing(t0), serve(page0), () => t0);
    await refreshListingEntry(env, discoverAdapter, detail(t0), serve(product), () => t0 + 1);
    await refreshListingEntry(
      env,
      discoverAdapter,
      listing(t0 + HOUR_MS),
      serve(page0),
      () => t0 + HOUR_MS,
    );
    const readState = async () =>
      (
        await env.DB.batch([
          env.DB.prepare("SELECT * FROM price_current WHERE store = 'discover'"),
          env.DB.prepare("SELECT * FROM game_price_snapshot WHERE store = 'discover'"),
          env.DB.prepare(
            "SELECT * FROM listing_signal WHERE store = 'discover' AND product_id = ?",
          ).bind(SALE_ID),
          env.DB.prepare("SELECT * FROM price_check WHERE store = 'discover'"),
          env.DB.prepare("SELECT * FROM price_alert_drops WHERE store = 'discover'"),
        ])
      ).map(({ results }) => results);
    const before = await readState();
    expect(await confirmed()).toBe(t0 + HOUR_MS);
    expect(before[4]).toEqual([]);

    const cheaper = {
      ...product.sellableProductDetail,
      skus: product.sellableProductDetail.skus.map((sku) => ({
        ...sku,
        pricing: { ...sku.pricing, price: 250, finalPrice: 175 },
      })),
    };
    const wrongUuid = page0.content[1].productId;
    const cases = [
      { ...cheaper, productId: wrongUuid },
      { ...cheaper, productId: wrongUuid, isOutOfStock: true },
      { ...cheaper, productId: undefined, isOutOfStock: true },
    ];
    const at = t0 + 2 * HOUR_MS;
    for (const [index, response] of cases.entries()) {
      const result = await refreshListingEntry(
        env,
        discoverAdapter,
        detail(at),
        serve({ sellableProductDetail: response }),
        () => at + index,
      );
      expect(result).toMatchObject({ result: "broken", storeCalls: 1, priceRowsWritten: 0 });
      expect(await readState()).toEqual(before);
    }

    const matched = await refreshListingEntry(
      env,
      discoverAdapter,
      detail(at),
      serve({ sellableProductDetail: cheaper }),
      () => at + 10,
    );
    expect(matched).toMatchObject({ result: "written", changes: 1, storeCalls: 1 });
    expect((await readState())[4]).toMatchObject([{ previous_minor: 349, final_minor: 175 }]);
  });

  it("looks up a pre-change queued detail's exact alias on an official listing page", async () => {
    const legacy = { ...saleEntry, productUuid: undefined };
    const secondPage = discoverListingEntry(de, 1);
    const reads: PlanEntry[] = [];
    const result = await refreshListingEntry(
      env,
      discoverAdapter,
      detail(t0, legacy),
      async (entry) => {
        reads.push(entry);
        if (entry.key === pageEntry.key)
          return Response.json({ content: [page0.content[1]], totalPages: 2 });
        if (entry.key === secondPage.key) return Response.json({ content: [sale] });
        return Response.json(product);
      },
      () => t0,
    );
    expect(reads).toEqual([pageEntry, secondPage, saleEntry]);
    expect(result).toMatchObject({ result: "written", storeCalls: 3 });
    const stored = await env.DB.prepare(
      "SELECT final_minor, currency FROM price_current WHERE store = 'discover'",
    ).first();
    expect(stored).toEqual({ final_minor: 349, currency: "EUR" });
  });

  it("never fetches a legacy detail if the listing cannot verify its UUID", async () => {
    const legacy = { ...saleEntry, productUuid: undefined };
    const read = async (entry: PlanEntry) => {
      expect(entry).toEqual(pageEntry);
      return Response.json({ content: [{ ...sale, productId: undefined }], totalPages: 1 });
    };
    const result = await refreshListingEntry(
      env,
      discoverAdapter,
      detail(t0, legacy),
      read,
      () => t0,
    );
    expect(result).toMatchObject({ result: "broken", storeCalls: 1, priceRowsWritten: 0 });
  });

  it("stops a legacy lookup when its shared fetch deadline expires", async () => {
    const legacy = { ...saleEntry, productUuid: undefined };
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    try {
      const result = await refreshListingEntry(
        env,
        discoverAdapter,
        detail(t0, legacy),
        async (entry, signal) => {
          expect(entry.key).toBe(pageEntry.key);
          expect(signal).toBe(controller.signal);
          controller.abort();
          return Response.json({ content: [page0.content[1]], totalPages: 50 });
        },
        () => t0,
      );
      expect(result).toMatchObject({ result: "broken", storeCalls: 1, priceRowsWritten: 0 });
      expect(isBackingOff(await getStoreHealth(env.DB, "discover"), t0 + 1)).toBe(false);
    } finally {
      timeout.mockRestore();
    }
  });

  it("queues a new UUID at the same discount and ignores an older matching detail", async () => {
    await refreshListingEntry(env, discoverAdapter, listing(t0), serve(page0), () => t0);
    await refreshListingEntry(env, discoverAdapter, detail(t0), serve(product), () => t0 + 1);
    const sweep = t0 + HOUR_MS;
    await refreshListingEntry(env, discoverAdapter, listing(sweep), serve(page0), () => sweep);
    expect(await confirmed()).toBe(sweep);

    const newUuid = "d34db33f-0000-4000-8000-0123456789ab";
    const replacement = discoverProductEntry(de, SALE_ID, newUuid);
    const reboundPage = {
      ...page0,
      content: [{ ...sale, productId: newUuid }, ...page0.content.slice(1)],
    };
    const olderPage = {
      ...page0,
      content: [{ ...sale, pricing: { ...sale.pricing, discount: 40 } }, ...page0.content.slice(1)],
    };
    let batches = 0;
    const interleaved = new Proxy(env.DB, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
        return async (statements: D1PreparedStatement[]) => {
          batches += 1;
          if (batches === 2) {
            const rebound = await refreshListingEntry(
              env,
              discoverAdapter,
              listing(sweep),
              serve(reboundPage),
              () => sweep + 10,
            );
            expect(rebound).toMatchObject({ storeCalls: 1, details: [replacement] });
          }
          return target.batch(statements);
        };
      },
    });
    const replay = await refreshListingEntry(
      { ...env, DB: interleaved },
      discoverAdapter,
      listing(sweep),
      serve(olderPage),
      () => sweep + 5,
    );
    expect(replay.details).toEqual([]);
    expect(await confirmed()).toBeNull();

    const readSignal = () =>
      env.DB.prepare("SELECT * FROM listing_signal WHERE store = 'discover' AND product_id = ?")
        .bind(SALE_ID)
        .first();
    const pending = await readSignal();
    const oldStock = { ...product.sellableProductDetail, isOutOfStock: true };
    const stale = await refreshListingEntry(
      env,
      discoverAdapter,
      detail(t0),
      serve({ sellableProductDetail: oldStock }),
      () => sweep + 20,
    );
    expect(stale).toMatchObject({ changes: 0, storeCalls: 1, priceRowsWritten: 0 });
    expect(await readSignal()).toEqual(pending);
    expect(
      await env.DB.prepare(
        "SELECT status, final_minor FROM price_current WHERE store = 'discover'",
      ).first(),
    ).toEqual({ status: "priced", final_minor: 349 });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM game_price_snapshot WHERE store = 'discover'",
      ).first("count"),
    ).toBe(1);

    const matched = await refreshListingEntry(
      env,
      discoverAdapter,
      detail(sweep, replacement),
      serve({ sellableProductDetail: { ...product.sellableProductDetail, productId: newUuid } }),
      () => sweep + 30,
    );
    expect(matched).toMatchObject({ storeCalls: 1, changes: 0 });
    await refreshListingEntry(
      env,
      discoverAdapter,
      listing(sweep + HOUR_MS),
      serve(reboundPage),
      () => sweep + HOUR_MS,
    );
    expect(await confirmed()).toBe(sweep + HOUR_MS);
  });

  it("fails a listing page that gets the not-found answer as broken, without backing the store off", async () => {
    const page = await refreshListingEntry(
      env,
      discoverAdapter,
      listing(t0),
      serve('{"status":404,"message":"No value present"}', 404),
      () => t0,
    );
    expect(page.result).toBe("broken");
    expect(isBackingOff(await getStoreHealth(env.DB, "discover"), t0 + 1000)).toBe(false);
  });
});
