import { STEAM_SALE_SOURCE, type OfficialSteamSale } from "./steam-sale-source";

type StoredSale = OfficialSteamSale & {
  store: string;
  region: string | null;
  cancelled_at: number | null;
  source_url: string | null;
};

export async function planSteamSaleRefresh(
  db: D1Database,
  events: OfficialSteamSale[],
  now: number,
  observedAt = now,
) {
  const query = await db
    .prepare(`SELECT id, store, region, cancelled_at, name, starts_at, ends_at, source_url
    FROM price_sale_event WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(events.map(({ id }) => id)))
    .all<StoredSale>();
  const current = new Map(query.results.map((row) => [row.id, row]));
  const changes = [];
  const review = [];
  for (const event of events) {
    const row = current.get(event.id);
    if (
      row &&
      row.store === "steam" &&
      row.region === null &&
      row.cancelled_at === null &&
      row.source_url !== null &&
      row.name === event.name &&
      row.starts_at === event.starts_at &&
      row.ends_at === event.ends_at
    )
      continue;
    if (
      event.starts_at <= now ||
      (row &&
        (row.store !== "steam" ||
          row.region !== null ||
          row.cancelled_at !== null ||
          row.starts_at <= now))
    ) {
      review.push(event.id);
      continue;
    }
    const lastRead = `steam-sale-last-read:${event.id}`;
    const statement = db
      .prepare(`INSERT INTO price_sale_event (id, store, starts_at, ends_at, name, source_url)
      SELECT ?1, 'steam', ?2, ?3, ?4, ?5 WHERE ?2 > unixepoch('subsec') * 1000
        AND NOT EXISTS (SELECT 1 FROM job_lease WHERE name = ?10 AND leased_until > ?11)
      ON CONFLICT(id) DO UPDATE SET starts_at = excluded.starts_at, ends_at = excluded.ends_at,
        name = excluded.name, source_url = excluded.source_url
      WHERE price_sale_event.store = 'steam' AND price_sale_event.region IS NULL
        AND price_sale_event.cancelled_at IS NULL AND price_sale_event.starts_at > unixepoch('subsec') * 1000
        AND price_sale_event.starts_at IS ?6 AND price_sale_event.ends_at IS ?7
        AND price_sale_event.name IS ?8 AND price_sale_event.source_url IS ?9`)
      .bind(
        event.id,
        event.starts_at,
        event.ends_at,
        event.name,
        STEAM_SALE_SOURCE,
        row?.starts_at ?? null,
        row?.ends_at ?? null,
        row?.name ?? null,
        row?.source_url ?? null,
        lastRead,
        observedAt,
      );
    // changes() counts only the preceding sale write in this batch.
    const recordObservation = db
      .prepare(`INSERT INTO job_lease (name, leased_until) SELECT ?1, ?2 WHERE changes() = 1
      ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until
      WHERE leased_until < excluded.leased_until`)
      .bind(lastRead, observedAt);
    changes.push({ id: event.id, statement, recordObservation });
  }
  return { changes, review };
}
