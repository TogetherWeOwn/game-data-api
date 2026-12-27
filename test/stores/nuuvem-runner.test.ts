import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { HOUR_MS } from "../../src/prices/engine";
import { refreshListingEntry, type EntryFetcher } from "../../src/prices/listing";
import { priceHandlers } from "../../src/prices/read";
import type { PriceListingMessage } from "../../src/prices/types";
import { nuuvemAdapter } from "../../src/stores/nuuvem/adapter";
import { NUUVEM_REGIONS, sellersEntry } from "../../src/stores/nuuvem/plan";
import promo from "../fixtures/nuuvem/br_promo_p1.html?raw";

const br = NUUVEM_REGIONS[0];
const DARKSIDERS = "563ba53769702d0c6b004c3d";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const serve =
  (body: string): EntryFetcher =>
  async () =>
    new Response(body, { status: 200 });

describe("nuuvem prices", () => {
  it("serves a discount past its published end without an amount (sale ends are firm)", async () => {
    const now = Date.now();
    const message: PriceListingMessage = {
      kind: "price.listing",
      store: "nuuvem",
      region: "br",
      entry: sellersEntry(br),
      sweep: "full",
      sweepAt: now - HOUR_MS,
      first: true,
    };
    const cards = promo.match(/<article[\s\S]*<\/article>/)?.[0] ?? "";
    const active = cards.replaceAll(
      "2026-12-04T23:59:59.000-03:00",
      new Date(now + HOUR_MS).toISOString(),
    );
    const widget = `<section id="home-products-best-sellers">${active}</section>`;
    const outcome = await refreshListingEntry(
      env,
      nuuvemAdapter,
      message,
      serve(widget),
      () => now - HOUR_MS,
    );
    expect(outcome).toMatchObject({ result: "written", storeCalls: 1 });
    const product = async () => {
      const path = `/v1/prices/nuuvem/${DARKSIDERS}?region=br`;
      const response = await priceHandlers.product({
        request: new Request(`https://game-data-api.test${path}`),
        env,
        ctx: {} as ExecutionContext,
        url: new URL(`https://game-data-api.test${path}`),
        params: { store: "nuuvem", productId: DARKSIDERS },
        requestId: "test",
      });
      return (await response.json<{ prices: { status: string; price: unknown }[] }>()).prices[0];
    };
    await env.DB.prepare(
      "UPDATE price_current SET sale_ends_at = ?1 WHERE store = 'nuuvem' AND product_id = ?2",
    )
      .bind(now + HOUR_MS, DARKSIDERS)
      .run();
    expect(await product()).toMatchObject({ status: "priced", price: { finalMinor: 839 } });
    await env.DB.prepare(
      "UPDATE price_current SET sale_ends_at = ?1 WHERE store = 'nuuvem' AND product_id = ?2",
    )
      .bind(now - 1000, DARKSIDERS)
      .run();
    expect(await product()).toMatchObject({ status: "stale", price: null });
  });
});
