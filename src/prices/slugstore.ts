import type { Offer } from "./types";

/** Only a newer observation may change a slug, so a delayed older read cannot undo a rename. */
export function slugUpsert(db: D1Database, store: string, productId: string, slug: string, observedAt: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO store_product_slug (store, product_id, slug, observed_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (store, product_id) DO UPDATE SET slug = excluded.slug, observed_at = excluded.observed_at
       WHERE store_product_slug.observed_at < excluded.observed_at AND store_product_slug.slug <> excluded.slug`,
    )
    .bind(store, productId, slug, observedAt);
}

/**
 * Keeps the store's URL slug for every product on the page (adapters validate the format). The
 * upsert writes only when a slug is new or changed, so a re-read costs reads, not writes.
 */
export async function recordSlugs(db: D1Database, store: string, offers: readonly Offer[], observedAt: number): Promise<void> {
  const slugs = offers.filter((offer) => offer.meta?.slug);
  if (slugs.length === 0) return;
  await db.batch(slugs.map((offer) => slugUpsert(db, store, offer.productId, offer.meta!.slug!, observedAt)));
}
