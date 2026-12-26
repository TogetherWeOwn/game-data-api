import type { D1Reader } from "../env";
import { HttpError, json } from "../http";
import { ALL_REGIONS, storeName } from "../offers/stores";
import type { RouteContext } from "../routes";
import { ADAPTERS, DAY_MS } from "./engine";

export const SALE_CALENDAR_PATH = "/v1/prices/sale-calendar";
export const SALE_STATES = ["upcoming", "active", "historical", "cancelled"] as const;
export const MAX_SALE_CALENDAR_DAYS = 366;
export const MAX_SALE_CALENDAR_EVENTS = 100;

export interface SaleWindow {
  store: string;
  starts_at: number;
  ends_at: number;
}

interface SaleRow extends SaleWindow {
  id: string;
  region: string | null;
  name: string;
  source_url: string;
  state: (typeof SALE_STATES)[number];
}

export function storeSaleWindows(db: D1Reader, now: number): D1PreparedStatement {
  return db
    .prepare(`SELECT store, starts_at, ends_at FROM price_sale_event
    WHERE source_url IS NOT NULL AND region IS NULL AND cancelled_at IS NULL AND ends_at > ?1
    ORDER BY starts_at, id`)
    .bind(now);
}

/** Sales entered by hand in store_sale_window. They set only the canary's cadence. */
export function operatorSaleWindows(db: D1Reader, now: number): D1PreparedStatement {
  return db
    .prepare(`SELECT store, starts_at, ends_at FROM store_sale_window WHERE ends_at > ?1
    ORDER BY starts_at, store`)
    .bind(now);
}

export async function isStoreSaleActive(
  db: D1Reader,
  store: string,
  now: number,
): Promise<boolean> {
  return (
    (await db
      .prepare(`SELECT 1 FROM store_sale_window WHERE store = ?1 AND starts_at <= ?2 AND ?2 < ends_at
    UNION ALL
    SELECT 1 FROM price_sale_event
    WHERE store = ?1 AND source_url IS NOT NULL AND region IS NULL AND cancelled_at IS NULL
      AND starts_at <= ?2 AND ?2 < ends_at LIMIT 1`)
      .bind(store, now)
      .first()) !== null
  );
}

function utcDate(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  const at = Date.parse(value);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(at) ||
    new Date(at).toISOString().slice(0, 10) !== value
  ) {
    throw new HttpError(
      400,
      "invalid_request",
      "from and to must be UTC dates in YYYY-MM-DD format",
    );
  }
  return at;
}

export async function saleCalendar(c: RouteContext): Promise<Response> {
  if (c.env.SALE_CALENDAR !== "on")
    throw new HttpError(
      503,
      "sale_calendar_unavailable",
      "The sale calendar is temporarily unavailable",
    );
  const { searchParams } = c.url;
  const region = searchParams.get("region");
  const store = searchParams.get("store");
  const state = searchParams.get("state");
  if (region === null)
    throw new HttpError(400, "region_required", "The sale calendar needs a region");
  if (!ALL_REGIONS.has(region))
    throw new HttpError(400, "invalid_region", "region is not priced by any store");
  if (store !== null && !Object.hasOwn(ADAPTERS, store))
    throw new HttpError(400, "invalid_request", "store must be a supported store");
  if (state !== null && !SALE_STATES.some((value) => value === state))
    throw new HttpError(
      400,
      "invalid_request",
      "state must be upcoming, active, historical or cancelled",
    );
  const stores = Object.values(ADAPTERS)
    .filter(
      (adapter) =>
        (store === null || adapter.store === store) &&
        adapter.regions.some(({ code }) => code === region),
    )
    .map((adapter) => adapter.store);

  const now = Date.now();
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const from = utcDate(searchParams.get("from"), day - 90 * DAY_MS);
  const to = utcDate(searchParams.get("to"), from + MAX_SALE_CALENDAR_DAYS * DAY_MS);
  if (to <= from || to - from > MAX_SALE_CALENDAR_DAYS * DAY_MS) {
    throw new HttpError(
      400,
      "invalid_request",
      `to must be after from and within ${MAX_SALE_CALENDAR_DAYS} days`,
    );
  }

  const { results } = await c.db
    .prepare(`WITH events AS (
    SELECT id, store, region, name, source_url, starts_at, ends_at, CASE
      WHEN cancelled_at IS NOT NULL THEN 'cancelled'
      WHEN starts_at > ?1 THEN 'upcoming'
      WHEN ends_at > ?1 THEN 'active'
      ELSE 'historical' END AS state
    FROM price_sale_event
    WHERE source_url IS NOT NULL AND store IN (SELECT value FROM json_each(?2))
      AND (region IS NULL OR region = ?3) AND starts_at < ?4 AND ends_at > ?5
  )
  SELECT * FROM events WHERE (?6 IS NULL OR state = ?6) ORDER BY starts_at, id LIMIT ?7`)
    .bind(now, JSON.stringify(stores), region, to, from, state, MAX_SALE_CALENDAR_EVENTS + 1)
    .all<SaleRow>();
  const data = results.slice(0, MAX_SALE_CALENDAR_EVENTS).map((row) => ({
    id: row.id,
    name: row.name,
    store: row.store,
    storeName: storeName(row.store),
    region: row.region,
    startsAt: new Date(row.starts_at).toISOString(),
    endsAt: new Date(row.ends_at).toISOString(),
    state: row.state,
    source: { name: "Steamworks", url: row.source_url },
  }));
  return json({ data, truncated: results.length > MAX_SALE_CALENDAR_EVENTS }, 200, {
    "Cache-Control": "private, no-store",
  });
}
