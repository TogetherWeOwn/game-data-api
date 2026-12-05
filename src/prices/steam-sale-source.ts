export const STEAM_SALE_SOURCE = "https://partner.steamgames.com/doc/marketing/upcoming_events";
export const STEAM_SALE_COLLECTOR = "steam-sale-calendar";
const MAX_SALES = 16;
const HOUR_MS = 3_600_000;
const seasons = ["Spring", "Summer", "Autumn", "Winter"] as const;
const pacificHour = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23",
});

export interface OfficialSteamSale {
  id: string;
  name: string;
  starts_at: number;
  ends_at: number;
}

function steamChangeover(date: unknown): number {
  if (typeof date !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(date)) return NaN;
  const midnight = Date.parse(date);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return NaN;
  // 18:00 UTC falls on the same local date and after any early-morning DST change.
  const probe = midnight + 18 * HOUR_MS;
  return probe + (10 - Number(pacificHour.format(probe))) * HOUR_MS;
}

export function steamSaleFacts(input: unknown): OfficialSteamSale[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_SALES) return null;
  const facts = new Map<string, OfficialSteamSale>();
  for (const row of input) {
    if (typeof row !== "object" || row === null) return null;
    const { season, year, startsOn, endsOn } = row as Record<string, unknown>;
    const label = seasons.find((s) => s === season);
    if (!label || typeof year !== "number" || !Number.isInteger(year) || year < 2020 || year > 2099) return null;
    const starts_at = steamChangeover(startsOn);
    const ends_at = steamChangeover(endsOn);
    if (!Number.isFinite(starts_at) || !Number.isFinite(ends_at) || ends_at <= starts_at || ends_at - starts_at > 45 * 24 * HOUR_MS) return null;
    const openingYear = new Date(starts_at).getUTCFullYear();
    if (openingYear !== year && openingYear !== year + 1) return null;
    const id = `steam-${label.toLowerCase()}-${year}`;
    if (facts.has(id)) return null;
    facts.set(id, { id, name: `Steam ${label} Sale ${year}`, starts_at, ends_at });
  }
  return [...facts.values()];
}
