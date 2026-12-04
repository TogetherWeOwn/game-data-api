interface SaleWindow {
  startsAt: number;
  endsAt: number;
}

/**
 * Use official announcements and register the same UTC bounds in price_sale_event before each sale.
 * If an event has started, backfill its recorded lows as migration 0028 does.
 */
const saleWindows: Readonly<Record<string, readonly SaleWindow[] | undefined>> = {
  // https://partner.steamgames.com/doc/marketing/upcoming_events
  // Steam's 10 a.m. Pacific changeover is 18:00 UTC in winter and 17:00 UTC in daylight time.
  steam: [
    { startsAt: Date.parse("2026-12-17T18:00:00Z"), endsAt: Date.parse("2027-01-04T18:00:00Z") }, // Winter
    { startsAt: Date.parse("2027-03-18T17:00:00Z"), endsAt: Date.parse("2027-03-25T17:00:00Z") }, // Spring
    { startsAt: Date.parse("2027-06-24T17:00:00Z"), endsAt: Date.parse("2027-07-08T17:00:00Z") }, // Summer
  ],
};

/** The current or next announced sale. Windows are ordered by start time. */
export function nextStoreSale(store: string, now: number): SaleWindow | undefined {
  const windows = Object.hasOwn(saleWindows, store) ? saleWindows[store] : undefined;
  return windows?.find(({ endsAt }) => now < endsAt);
}

/** The opening instant is included and the closing instant returns to the regular cadence. */
export function isStoreSaleActive(store: string, now: number): boolean {
  const sale = nextStoreSale(store, now);
  return sale !== undefined && sale.startsAt <= now;
}
