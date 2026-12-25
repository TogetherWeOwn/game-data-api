import type { Offer } from "./types";

/**
 * Records the subscriptions these offers report. Run it in the batch that stores their prices.
 * An offer that reports none changes nothing: a missing report does not show that a product left.
 */
export function subscriptionObservations(
  db: D1Database,
  store: string,
  region: string,
  offers: readonly Offer[],
  observedAt: number,
): D1PreparedStatement | null {
  const observed = offers.flatMap(({ productId, meta }) =>
    (meta?.subscriptions ?? []).map((subscription) => [productId, subscription]),
  );
  if (observed.length === 0) return null;
  return db
    .prepare(
      `INSERT INTO product_subscription_observation
         (store, region, product_id, subscription, first_observed_at, last_observed_at)
       SELECT ?1, ?2, value->>0, value->>1, ?3, ?3 FROM json_each(?4) WHERE true
       ON CONFLICT (store, region, product_id, subscription) DO UPDATE SET
         first_observed_at = min(first_observed_at, excluded.first_observed_at),
         last_observed_at = max(last_observed_at, excluded.last_observed_at)
       WHERE excluded.first_observed_at < product_subscription_observation.first_observed_at
         OR excluded.last_observed_at > product_subscription_observation.last_observed_at`,
    )
    .bind(store, region, observedAt, JSON.stringify(observed));
}

export interface LastObservedSubscription {
  subscription: string;
  first_observed_at: number;
  last_observed_at: number;
}

/**
 * When each subscription was first and last observed. A row is not proof of current entitlement,
 * and the two times do not show that the product was included throughout.
 */
export async function readLastObservedSubscriptions(
  db: D1Database,
  store: string,
  region: string,
  productId: string,
): Promise<LastObservedSubscription[]> {
  const { results } = await db
    .prepare(
      `SELECT subscription, first_observed_at, last_observed_at FROM product_subscription_observation
       WHERE store = ?1 AND region = ?2 AND product_id = ?3 ORDER BY subscription`,
    )
    .bind(store, region, productId)
    .all<LastObservedSubscription>();
  return results;
}
