import type { Offer } from "./types";

/**
 * Only a newer observation may change a slug, so a delayed older read cannot undo a rename; nor
 * can it bring back a slug a newer read found gone (store_product_slug_gone).
 */
export function slugUpsert(db: D1Database, store: string, productId: string, slug: string, observedAt: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO store_product_slug (store, product_id, slug, observed_at)
       SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM store_product_slug_gone AS gone
         WHERE gone.store = ?1 AND gone.product_id = ?2 AND gone.gone_at >= ?4)
       ON CONFLICT (store, product_id) DO UPDATE SET slug = excluded.slug, observed_at = excluded.observed_at
       WHERE store_product_slug.observed_at < excluded.observed_at AND store_product_slug.slug <> excluded.slug`,
    )
    .bind(store, productId, slug, observedAt);
}

/** A read at `goneAt` found the product's page gone: drops an older slug and keeps the tombstone. */
export function forgetSlug(db: D1Database, store: string, productId: string, goneAt: number): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM store_product_slug WHERE store = ?1 AND product_id = ?2 AND observed_at <= ?3").bind(store, productId, goneAt),
    db
      .prepare(
        `INSERT INTO store_product_slug_gone (store, product_id, gone_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (store, product_id) DO UPDATE SET gone_at = MAX(gone_at, excluded.gone_at)`,
      )
      .bind(store, productId, goneAt),
  ];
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
