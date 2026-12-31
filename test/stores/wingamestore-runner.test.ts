import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import { applyOffers } from "../../src/prices/refresh";
import type { PriceDetailMessage, PriceListingMessage } from "../../src/prices/types";
import { wingamestoreAdapter } from "../../src/stores/wingamestore/adapter";
import {
  WINGAMESTORE_REGIONS,
  wingamestoreDetailEntry,
  wingamestorePageEntry,
} from "../../src/stores/wingamestore/plan";
import all from "../fixtures/wingamestore/all_p1.html?raw";
import product8093 from "../fixtures/wingamestore/product_8093.html?raw";

const t0 = Date.parse("2026-12-03T12:00:00Z");
const region = WINGAMESTORE_REGIONS[0];
const page1 = wingamestorePageEntry(region, "full", 1);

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
      "job_lease",
      "store_product_slug",
      "listing_dispatch",
      "listing_signal",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

const listing = (sweepAt: number): PriceListingMessage => ({
  kind: "price.listing",
  store: "wingamestore",
  region: "us",
  entry: page1,
  sweep: "full",
  sweepAt,
  first: true,
});
const detail = (productId: string, sweepAt: number, requestedAt?: number): PriceDetailMessage => ({
  kind: "price.detail",
  store: "wingamestore",
  region: "us",
  entry: wingamestoreDetailEntry(productId, region),
  sweepAt,
  ...(requestedAt !== undefined && { requestedAt }),
});
const serve =
  (body: string): EntryFetcher =>
  async () =>
    new Response(body, { status: 200 });
const current = (productId: string) =>
  env.DB.prepare(
    "SELECT status, initial_minor, final_minor, sale_ends_at FROM price_current WHERE store = 'wingamestore' AND region = 'us' AND product_id = ?",
  )
    .bind(productId)
    .first<{
      status: string;
      initial_minor: number;
      final_minor: number;
      sale_ends_at: number | null;
    }>();
const readAt = (productId: string) =>
  env.DB.prepare(
    "SELECT read_at FROM listing_signal WHERE store = 'wingamestore' AND region = 'us' AND product_id = ?",
  )
    .bind(productId)
    .first<number>("read_at");

describe("wingamestore over the listing engine", () => {
  it("writes only exact regular prices from the listing and takes a sale from its product page", async () => {
    const outcome = await refreshListingEntry(
      env,
      wingamestoreAdapter,
      listing(t0),
      serve(all),
      () => t0,
    );
    expect(await current("8093")).toBeNull();
    expect(await current("6398")).toBeNull();
    expect(await current("18719")).toEqual({
      status: "priced",
      initial_minor: 1999,
      final_minor: 1999,
      sale_ends_at: null,
    });
    expect(outcome.details.length).toBeGreaterThan(0);
    const page = await refreshListingEntry(
      env,
      wingamestoreAdapter,
      detail("8093", t0, t0 + 1),
      serve(product8093),
      () => t0 + 60_000,
    );
    expect(page.result).toBe("written");
    expect(await current("8093")).toEqual({
      status: "priced",
      initial_minor: 4999,
      final_minor: 499,
      sale_ends_at: Date.parse("2026-12-03T17:00:00Z"),
    });
    expect(await readAt("8093")).toBe(t0 + 1);
  });

  it("checks a product page's read time against the product's newest read when its prices commit", async () => {
    await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(all), () => t0);
    await env.DB.prepare(
      "UPDATE listing_signal SET read_at = ?1 WHERE store = 'wingamestore' AND product_id = '8093'",
    )
      .bind(t0 + 10)
      .run();
    const sale = {
      productId: "8093",
      status: "priced",
      currency: "USD",
      initialMinor: 4999,
      finalMinor: 499,
      discountPercent: 90,
    } as const;
    const write = (pageReadAt: number) =>
      applyOffers(env, wingamestoreAdapter, {
        region: "us",
        checkKey: wingamestoreDetailEntry("8093", region).key,
        recordCheck: false,
        pageReadAt,
        offers: [sale],
        unconfirmedIds: [],
        rawResponses: [{ url: "https://example.test/", body: "" }],
        bodyHash: "h",
        fetchedAt: t0 + 60_000,
      });
    expect((await write(t0 + 5)).changes).toBe(0);
    expect(await current("8093")).toBeNull();
    expect((await write(t0 + 20)).changes).toBe(1);
    expect((await current("8093"))?.final_minor).toBe(499);
  });
});
