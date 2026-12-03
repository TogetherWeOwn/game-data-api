import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HOUR_MS } from "../../src/prices/engine";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import { applyOffers } from "../../src/prices/refresh";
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
const detail = (productId: string, sweepAt: number, requestedAt?: number): PriceDetailMessage => ({
  kind: "price.detail",
  store: "wingamestore",
  region: "us",
  entry: wingamestoreDetailEntry(productId, region),
  sweepAt,
  ...(requestedAt !== undefined && { requestedAt }),
});
const signalRow = (productId: string) =>
  env.DB.prepare("SELECT read_at, attempts, attempted_at FROM listing_signal WHERE store = 'wingamestore' AND region = 'us' AND product_id = ?")
    .bind(productId)
    .first<{ read_at: number | null; attempts: number; attempted_at: number | null }>();
const serve = (body: string): EntryFetcher => async () => new Response(body, { status: 200 });
const current = (productId: string) =>
  env.DB.prepare("SELECT status, initial_minor, final_minor, sale_ends_at FROM price_current WHERE store = 'wingamestore' AND region = 'us' AND product_id = ?")
    .bind(productId)
    .first<{ status: string; initial_minor: number; final_minor: number; sale_ends_at: number | null }>();

/** The listing after .hack//G.U.'s sale ended: listed at its regular $49.99, no discount. */
function saleEnded(): string {
  const start = all.indexOf("product/8093/");
  const end = all.indexOf("</li>", start);
  const entry = all
    .slice(start, end)
    .replace(/<span class="percentoff">-90<i>%<\/i>\s*<\/span>/, "")
    .replace("<em><i>$</i>4.99</em>", "<em><i>$</i>49.99</em>")
    .replace('<div class="cost onsale">', '<div class="cost">')
    .replace(" salebadge", "");
  const cardStart = all.lastIndexOf("<li ", start);
  const card = all.slice(cardStart, start).replace(/class="prodband (odd|even) onsale"/, 'class="prodband $1"');
  return all.slice(0, cardStart) + card + entry + all.slice(end);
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

  it("confirms off-sale products in the page's check row, so their listing price never goes stale", async () => {
    await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(all), () => t0);
    const confirmed = await env.DB.prepare("SELECT confirmed FROM price_check WHERE store = 'wingamestore' AND check_key = ?")
      .bind(page1.key)
      .first<string>("confirmed");
    expect(JSON.parse(confirmed!)).toMatchObject({ "18719": t0 });
  });

  it("writes nothing from a product page asked for before the listing showed its sale ended", async () => {
    await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(all), () => t0);
    const later = t0 + 6 * HOUR_MS;
    await refreshListingEntry(env, wingamestoreAdapter, listing(later), serve(saleEnded()), () => later);
    // The page was asked for before the listing read and relayed after it: it still shows the sale.
    const stale = await refreshListingEntry(env, wingamestoreAdapter, detail("8093", t0, later - 1), serve(product8093), () => later + 60_000);
    expect(stale.changes).toBe(0);
    expect(await current("8093")).toEqual({ status: "priced", initial_minor: 4999, final_minor: 4999, sale_ends_at: null });
  });

  it("checks a product page's read time against the product's newest read when its prices commit", async () => {
    await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(saleEnded()), () => t0);
    const sale = { productId: "8093", status: "priced", currency: "USD", initialMinor: 4999, finalMinor: 499, discountPercent: 90 } as const;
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
    // Asked for before the listing's exact read: overtaken, so nothing is written.
    expect((await write(t0 - 1)).changes).toBe(0);
    expect((await current("8093"))?.final_minor).toBe(4999);
    // Asked for after it: a newer read, written.
    expect((await write(t0 + 1)).changes).toBe(1);
    expect((await current("8093"))?.final_minor).toBe(499);
  });

  it("leaves a product alone when a newer listing read changed its signal or asked for its page", async () => {
    await env.DB.prepare(
      `INSERT INTO listing_signal (store, region, product_id, signal_key, signal_since, read_at, attempts, attempted_at)
       VALUES ('wingamestore', 'us', '18719', 'newer-sale', ?1, NULL, 2, ?1)`,
    )
      .bind(t0 + 10)
      .run();
    await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(all), () => t0);
    expect(await signalRow("18719")).toEqual({ read_at: null, attempts: 2, attempted_at: t0 + 10 });
  });

  it("writes nothing from an exact listing offer once a newer product read is recorded", async () => {
    await refreshListingEntry(env, wingamestoreAdapter, listing(t0), serve(all), () => t0);
    // A product page asked for after the listing read below reconfirms the sale.
    await refreshListingEntry(env, wingamestoreAdapter, detail("8093", t0, t0 + 2 * HOUR_MS), serve(product8093), () => t0 + 2 * HOUR_MS);
    // An older listing read (fetched before that page was asked for) shows the product off sale.
    const older = await refreshListingEntry(env, wingamestoreAdapter, listing(t0 + HOUR_MS), serve(saleEnded()), () => t0 + HOUR_MS);
    expect(older.changes).toBe(0);
    expect(await current("8093")).toMatchObject({ initial_minor: 4999, final_minor: 499 });
    expect((await signalRow("8093"))?.read_at).toBe(t0 + 2 * HOUR_MS);
  });
});
