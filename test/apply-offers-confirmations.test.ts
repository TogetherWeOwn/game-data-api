import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { applyOffers, type ApplyInput } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import type { PricedOffer } from "../src/prices/types";
import { migrate } from "./helpers";

const t0 = Date.parse("2026-12-29T12:00:00Z");

beforeAll(migrate);

function price(productId: string): PricedOffer {
  return {
    productId,
    status: "priced",
    currency: "USD",
    initialMinor: 2000,
    finalMinor: 1000,
    discountPercent: 50,
  };
}

function apply(
  input: Pick<ApplyInput, "checkKey" | "offers" | "fetchedAt" | "readAt" | "crossCheckKeys">,
) {
  return applyOffers(env, steamAdapter, {
    region: "us",
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: String(input.fetchedAt),
    ...input,
  });
}

it.each([
  { caseName: "older", offset: 2000, crossCheckKeys: undefined },
  { caseName: "same-time", offset: 3000, crossCheckKeys: (id: string) => [`other:${id}`] },
])(
  "protects the confirmed product from $caseName observations in an overlapping read",
  async ({ caseName, offset, crossCheckKeys }) => {
    const checkKey = `bucket:confirmation-${caseName}`;
    const first = price(String(7_590_000 + offset));
    const second = price(String(7_590_001 + offset));
    const offers = [first, second];
    await apply({ checkKey, offers, fetchedAt: t0 });

    const firstConfirmedAt = t0 + 3000;
    expect(
      await apply({
        checkKey,
        offers,
        fetchedAt: t0 + 1000,
        readAt: { [first.productId]: firstConfirmedAt, [second.productId]: t0 + 1000 },
      }),
    ).toMatchObject({ changes: 0, priceRowsWritten: 0 });

    const observedAt = t0 + offset;
    const result = await apply({
      checkKey,
      offers: offers.map((offer) => ({ ...offer, finalMinor: 500, discountPercent: 75 })),
      fetchedAt: t0 + 2000,
      readAt: { [first.productId]: observedAt, [second.productId]: observedAt },
      crossCheckKeys,
    });
    const { results: current } = await env.DB.prepare(
      `SELECT product_id, final_minor, changed_at, low_minor FROM price_current
     WHERE store = 'steam' AND region = 'us' AND product_id IN (?1, ?2) ORDER BY product_id`,
    )
      .bind(first.productId, second.productId)
      .all();
    const { results: history } = await env.DB.prepare(
      `SELECT product_id, final_minor, observed_at FROM game_price_snapshot
     WHERE store = 'steam' AND region = 'us' AND product_id IN (?1, ?2) ORDER BY product_id, observed_at`,
    )
      .bind(first.productId, second.productId)
      .all();
    if (observedAt < firstConfirmedAt) {
      const points = await env.DB.prepare(
        "SELECT observed_at, final_minor, conflict FROM price_point WHERE store = 'steam' AND region = 'us' AND product_id = ?",
      )
        .bind(first.productId)
        .all();
      expect(points.results).toEqual([{ observed_at: observedAt, final_minor: 500, conflict: 0 }]);
    }
    const confirmed = await env.DB.prepare(
      "SELECT confirmed FROM price_check WHERE store = 'steam' AND region = 'us' AND check_key = ?",
    )
      .bind(checkKey)
      .first<string>("confirmed");

    expect({
      changes: result.changes,
      changedProductIds: result.changedProductIds,
      current,
      history,
      confirmed: JSON.parse(confirmed!),
    }).toEqual({
      changes: 1,
      changedProductIds: [second.productId],
      current: [
        { product_id: first.productId, final_minor: 1000, changed_at: t0, low_minor: 1000 },
        {
          product_id: second.productId,
          final_minor: 500,
          changed_at: observedAt,
          low_minor: 500,
        },
      ],
      history: [
        { product_id: first.productId, final_minor: 1000, observed_at: t0 },
        { product_id: second.productId, final_minor: 1000, observed_at: t0 },
        { product_id: second.productId, final_minor: 500, observed_at: observedAt },
      ],
      confirmed: { [first.productId]: firstConfirmedAt, [second.productId]: observedAt },
    });
  },
);
