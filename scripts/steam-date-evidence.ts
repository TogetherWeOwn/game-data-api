export type SteamDateMarket = "us" | "jp";

export interface SteamDateEvidence {
  store: "steam";
  namespace: "app";
  product_id: string;
  market: SteamDateMarket;
  platform: "windows";
  release_date: string;
  source_url: string;
  checked_at: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function steamAppDetailsUrl(app: string, market: SteamDateMarket): string {
  return `https://store.steampowered.com/api/appdetails?appids=${app}&cc=${market}&l=en`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function dateOnly(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  const dayFirst = /^([0-9]{1,2}) ([A-Z][a-z]{2}),? ([0-9]{4})$/.exec(text);
  const parts = dayFirst ? [dayFirst[2], dayFirst[1], dayFirst[3]]
    : /^([A-Z][a-z]{2}) ([0-9]{1,2}), ([0-9]{4})$/.exec(text)?.slice(1);
  if (!parts) return;
  const [monthName, day, year] = parts;
  const month = MONTHS.indexOf(monthName) + 1;
  if (!month || year === "0000") return;
  const iso = `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
  const time = Date.parse(iso);
  if (Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso) return iso;
}

/** Use the catalog's exact Steam app ID as the input coordinate. */
export function parseSteamDateEvidence(
  body: unknown, app: string, market: SteamDateMarket, checkedAt: Date,
): SteamDateEvidence | undefined {
  if (!/^[1-9][0-9]{0,9}$/.test(app) || (market !== "us" && market !== "jp") || !Number.isFinite(+checkedAt)) return;
  const entry = record(record(body)?.[app]);
  const data = record(entry?.data);
  if (entry?.success !== true || data?.steam_appid !== Number(app) || data.type !== "game") return;

  const platforms = record(data.platforms);
  if (platforms?.windows !== true || platforms.mac !== false || platforms.linux !== false) return;
  const release = record(data.release_date);
  if (release?.coming_soon !== false) return;
  const date = dateOnly(release.date);
  if (!date) return;

  return {
    store: "steam", namespace: "app", product_id: app, market, platform: "windows",
    release_date: date, source_url: steamAppDetailsUrl(app, market), checked_at: checkedAt.toISOString(),
  };
}

/** A reviewed run has one observation per product, market and platform. */
export function steamDateManifest(rows: readonly SteamDateEvidence[]): SteamDateEvidence[] {
  const byCoordinate = new Map<string, SteamDateEvidence>();
  for (const row of rows) {
    const key = `${row.store}:${row.namespace}:${row.product_id}:${row.market}:${row.platform}`;
    const previous = byCoordinate.get(key);
    if (previous && (previous.release_date !== row.release_date || previous.source_url !== row.source_url ||
        previous.checked_at !== row.checked_at)) {
      throw new Error(`Conflicting Steam date evidence for ${key}`);
    }
    byCoordinate.set(key, row);
  }
  return [...byCoordinate].sort(([left], [right]) => left.localeCompare(right, "en")).map(([, row]) => row);
}
