import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS } from "../../src/prices/engine";
import { getStoreHealth, isBackingOff } from "../../src/prices/health";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import type { PriceDetailMessage, PriceListingMessage } from "../../src/prices/types";
import { discoverAdapter } from "../../src/stores/discover/adapter";
import { DISCOVER_REGIONS, discoverListingEntry, discoverProductEntry } from "../../src/stores/discover/plan";
import page0 from "../fixtures/discover/page0-de.json";
import product from "../fixtures/discover/product-de.json";

const t0 = Date.parse("2026-11-20T12:00:00Z");
const de = DISCOVER_REGIONS[0];
const SALE_ID = "brazilian-drug-dealer-3-i-opened-a-portal-to-hell-in-the-favela-trying-to-revive-mit-aia-i-need-to-close-it";
const pageEntry = discoverListingEntry(de);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    ["price_current", "game_price_snapshot", "price_check", "store_health", "store_canary", "store_product_slug", "listing_dispatch", "listing_signal"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

const listing = (sweepAt: number): PriceListingMessage => ({ kind: "price.listing", store: "discover", region: "de", entry: pageEntry, sweep: "full", sweepAt, first: true });
const detail = (sweepAt: number, requestedAt?: number): PriceDetailMessage => ({
  kind: "price.detail",
  store: "discover",
  region: "de",
  entry: discoverProductEntry(de, SALE_ID),
  sweepAt,
  ...(requestedAt !== undefined && { requestedAt }),
});
const serve =
  (body: unknown, status = 200): EntryFetcher =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const confirmed = () =>
  env.DB.prepare("SELECT json_extract(confirmed, '$.\"' || ?1 || '\"') AS at FROM price_check WHERE store = 'discover' AND check_key = ?2")
    .bind(SALE_ID, pageEntry.key)
    .first<number | null>("at");

describe("discover signal-only sweeps", () => {
  it("writes the German SKU from the product read, and stops confirming it once the product is gone", async () => {
    const first = await refreshListingEntry(env, discoverAdapter, listing(t0), serve(page0), () => t0);
    expect(first.details.map((entry) => entry.key)).toContain(discoverProductEntry(de, SALE_ID).key);
    expect(first.priceRowsWritten).toBe(0);
    await refreshListingEntry(env, discoverAdapter, detail(t0), serve(product), () => t0 + 60_000);
    const row = await env.DB.prepare("SELECT final_minor, initial_minor, currency FROM price_current WHERE store = 'discover' AND product_id = ?").bind(SALE_ID).first();
    expect(row).toEqual({ final_minor: 349, initial_minor: 499, currency: "EUR" });
    await refreshListingEntry(env, discoverAdapter, listing(t0 + 6 * HOUR_MS), serve(page0), () => t0 + 6 * HOUR_MS);
    expect(await confirmed()).toBe(t0 + 6 * HOUR_MS);

    const goneAt = t0 + 2 * DAY_MS + HOUR_MS;
    const gone = await refreshListingEntry(env, discoverAdapter, detail(goneAt, goneAt), serve('{"status":404,"message":"No value present"}', 404), () => goneAt + 1000);
    expect(gone.result).not.toBe("broken");
    const next = await refreshListingEntry(env, discoverAdapter, listing(goneAt + 6 * HOUR_MS), serve(page0), () => goneAt + 6 * HOUR_MS);
    expect(await confirmed()).toBeNull();
    expect(next.details.map((entry) => entry.key)).toContain(discoverProductEntry(de, SALE_ID).key);
  });

  it("fails a listing page that gets the not-found answer as broken, without backing the store off", async () => {
    const page = await refreshListingEntry(env, discoverAdapter, listing(t0), serve('{"status":404,"message":"No value present"}', 404), () => t0);
    expect(page.result).toBe("broken");
    expect(isBackingOff(await getStoreHealth(env.DB, "discover"), t0 + 1000)).toBe(false);
  });
});
