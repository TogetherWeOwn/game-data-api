import { STEAM_SALE_SOURCE, type OfficialSteamSale } from "./steam-sale-source";

type StoredSale = OfficialSteamSale & { store: string; region: string | null; cancelled_at: number | null; source_url: string | null };

export async function planSteamSaleRefresh(db: D1Database, events: OfficialSteamSale[], now: number) {
  const query = await db.prepare(`SELECT id, store, region, cancelled_at, name, starts_at, ends_at, source_url
    FROM price_sale_event WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(events.map(({ id }) => id))).all<StoredSale>();
  const current = new Map(query.results.map((row) => [row.id, row]));
  const changes = [];
  const review = [];
  for (const event of events) {
    const row = current.get(event.id);
    if (row && row.store === "steam" && row.region === null && row.cancelled_at === null && row.source_url !== null
      && row.name === event.name && row.starts_at === event.starts_at && row.ends_at === event.ends_at) continue;
    // A started event can trigger a history replay when changed. Keep those corrections in the
    // existing rehearsed workflow. Preserve explicit cancellations and manually scoped IDs.
    if (event.starts_at <= now || (row && (row.store !== "steam" || row.region !== null || row.cancelled_at !== null || row.starts_at <= now))) {
      review.push(event.id);
      continue;
    }
    changes.push(db.prepare(`INSERT INTO price_sale_event (id, store, starts_at, ends_at, name, source_url)
      VALUES (?1, 'steam', ?2, ?3, ?4, ?5)
      ON CONFLICT(id) DO UPDATE SET starts_at = excluded.starts_at, ends_at = excluded.ends_at,
        name = excluded.name, source_url = excluded.source_url
      WHERE price_sale_event.store = 'steam' AND price_sale_event.region IS NULL
        AND price_sale_event.cancelled_at IS NULL AND price_sale_event.starts_at > ?6
        AND (price_sale_event.starts_at != excluded.starts_at OR price_sale_event.ends_at != excluded.ends_at
          OR price_sale_event.name IS NOT excluded.name OR price_sale_event.source_url IS NULL)`)
      .bind(event.id, event.starts_at, event.ends_at, event.name, STEAM_SALE_SOURCE, now));
  }
  return { changes, review };
}
