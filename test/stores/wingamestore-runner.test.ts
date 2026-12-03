import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HOUR_MS } from "../../src/prices/engine";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import type { PriceDetailMessage, PriceListingMessage } from "../../src/prices/types";
import { WINGAMESTORE_DETAILS_PER_PAGE, wingamestoreAdapter } from "../../src/stores/wingamestore/adapter";
import { WINGAMESTORE_REGIONS, wingamestoreDetailEntry, wingamestorePageEntry } from "../../src/stores/wingamestore/plan";
import all from "../fixtures/wingamestore/all_p1.html?raw";
import product8093 from "../fixtures/wingamestore/product_8093.html?raw";

// The engine side of a signal-only store with exact offers (ListingParse.exactIds): products the
// listing shows off sale are written from the listing; discounted ones wait for their product page.
const t0 = Date.parse("2026-12-03T12:00:00Z");
const region = WINGAMESTORE_REGIONS[0];
const page1 = wingamestorePageEntry(region, "full", 1);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    ["price_current", "game_price_snapshot", "price_check", "store_health", "store_canary", "job_lease", "store_product_slug", "listing_dispatch", "listing_signal"].map(
      (table) => env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

const listing = (sweepAt: number): PriceListingMessage => ({ kind: "price.listing", store: "wingamestore", region: "us", entry: page1, sweep: "full", sweepAt, first: true });
const detail = (productId: string, sweepAt: number): PriceDetailMessage => ({
  kind: "price.detail",
  store: "wingamestore",
  region: "us",
  entry: wingamestoreDetailEntry(productId, region),
  sweepAt,
});
const serve = (body: string): EntryFetcher => async () => new Response(body, { status: 200 });
const current = (productId: string) =>
  env.DB.prepare("SELECT status, initial_minor, final_minor, sale_ends_at FROM price_current WHERE store = 'wingamestore' AND region = 'us' AND product_id = ?")
    .bind(productId)
    .first<{ status: string; initial_minor: number; final_minor: number; sale_ends_at: number | null }>();

/** The listing after .hack//G.U.'s sale ended: listed at its regular $49.99, no discount. */
function saleEnded(): string {
  const start = all.indexOf("product/8093/");
  const end = all.indexOf("</li>", start);
  const entry = all.slice(start, end).replace(/<span class="percentoff">-90<i>%<\/i>\s*<\/span>/, "").replace("<em><i>$</i>4.99</em>", "<em><i>$</i>49.99</em>");
  return all.slice(0, start) + entry + all.slice(end);
}

describe("wingamestore over the listing engine", () => {
  it("writes off-sale products from the listing and asks product pages only for discounted ones", async () => {
    const outcome = await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(all), () => t0);
    expect(await current("18719")).toEqual({ status: "priced", initial_minor: 1999, final_minor: 1999, sale_ends_at: null });
    // Discounted: a signal only, no price until its page is read.
    expect(await current("6398")).toBeNull();
    expect(outcome.details.length).toBeGreaterThan(0);
    expect(outcome.details.length).toBeLessThanOrEqual(WINGAMESTORE_DETAILS_PER_PAGE);
    const exact = new Set(["18719"]);
    for (const asked of outcome.details) expect(exact.has(asked.key.split(":").at(-1)!)).toBe(false);
    expect(outcome.next).toEqual([wingamestorePageEntry(region, "full", 2)]);
  });

  it("writes a product page's sale, then the listing's regular price as soon as the sale ends", async () => {
    await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(all), () => t0);
    const page = await refreshListingEntry(env, wingamestoreAdapter, detail("8093", t0), serve(product8093), () => t0 + 60_000);
    expect(page.result).toBe("written");
    expect(await current("8093")).toEqual({ status: "priced", initial_minor: 4999, final_minor: 499, sale_ends_at: Date.parse("2026-12-03T17:00:00Z") });

    // After the sale's end the listing shows the regular price: written from the listing, with no
    // product page read, so the price is never hidden as an ended sale.
    const later = t0 + 6 * HOUR_MS;
    const after = await refreshListingEntry(env, wingamestoreAdapter, listing(later), serve(saleEnded()), () => later);
    expect(await current("8093")).toEqual({ status: "priced", initial_minor: 4999, final_minor: 4999, sale_ends_at: null });
    expect(after.details.map((asked) => asked.key)).not.toContain(wingamestoreDetailEntry("8093", region).key);
    const signal = await env.DB.prepare("SELECT read_at FROM listing_signal WHERE store = 'wingamestore' AND product_id = '8093'").first<number>("read_at");
    expect(signal).toBe(later);
  });
});
