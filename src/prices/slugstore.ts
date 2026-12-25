import type { Offer } from "./types";

/** `confirm` also keeps the time of a read that found the same slug, so no older read replaces it. It costs a write each time, so listing pages leave it off. */
export function slugUpsert(
  db: D1Database,
  store: string,
  productId: string,
  slug: string,
  observedAt: number,
  confirm = false,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO store_product_slug (store, product_id, slug, observed_at)
       SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM store_product_slug_gone AS gone
         WHERE gone.store = ?1 AND gone.product_id = ?2 AND gone.gone_at >= ?4)
       ON CONFLICT (store, product_id) DO UPDATE SET slug = excluded.slug, observed_at = excluded.observed_at
       WHERE store_product_slug.observed_at < excluded.observed_at AND (?5 OR store_product_slug.slug <> excluded.slug)`,
    )
    .bind(store, productId, slug, observedAt, confirm ? 1 : 0);
}

export function forgetSlug(
  db: D1Database,
  store: string,
  productId: string,
  goneAt: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        "DELETE FROM store_product_slug WHERE store = ?1 AND product_id = ?2 AND observed_at <= ?3",
      )
      .bind(store, productId, goneAt),
    db
      .prepare(
        `INSERT INTO store_product_slug_gone (store, product_id, gone_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (store, product_id) DO UPDATE SET gone_at = MAX(gone_at, excluded.gone_at)`,
      )
      .bind(store, productId, goneAt),
  ];
}

export async function recordSlugs(
  db: D1Database,
  store: string,
  offers: readonly Offer[],
  observedAt: number,
): Promise<void> {
  const slugs = offers.filter((offer) => offer.meta?.slug);
  if (slugs.length === 0) return;
  await db.batch(
    slugs.map((offer) => slugUpsert(db, store, offer.productId, offer.meta!.slug!, observedAt)),
  );
}
