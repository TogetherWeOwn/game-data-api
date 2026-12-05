export const GOG_PILOT_HOUR_MS = 3_600_000;
export const GOG_PILOT_DAY_MS = 24 * GOG_PILOT_HOUR_MS;
export const GOG_PILOT_CANARY_HOURS = 6;
export const GOG_HOT_SLOT_HOURS = 4;
export const GOG_MORNING_FULL_HOUR = 6;
export const GOG_PILOT_MORNING_FULL_HOUR = 7;
export const GOG_PILOT_COVERAGE_HOUR = 8;
export const GOG_REPLACEMENT_HOUR = 12;
export const GOG_NEXT_FULL_HOUR = 18;
export const GOG_HOT_CHECK_PREFIX = "gog:us:pilot:";

export function gogPilotDay(value: string | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const day = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().startsWith(`${value}T`) ? day : null;
}

export function gogPilotWarmupDay(value: string | undefined, at: number): number | null {
  const day = gogPilotDay(value);
  return day !== null && at >= day - GOG_PILOT_CANARY_HOURS * GOG_PILOT_HOUR_MS && at < day ? day : null;
}

/** A receipt attests to one completed canary slot on the same Worker build as the pilot. */
export function gogPilotCanaryReceipt(build: string, slot: number): string {
  return `gog:pilot:canary:${build}:${slot}`;
}
