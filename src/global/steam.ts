/**
 * Steam Web API reads for Global popularity. All are official, keyless-capable endpoints; when the
 * STEAM_WEB_API_KEY secret is set it is sent so Valve counts calls against our key's daily limit.
 */

export type Fetch = (url: string, headers?: Record<string, string>) => Promise<Response>;

const API = "https://api.steampowered.com";
const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 512 * 1024;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; global popularity)";

export const steamFetch: Fetch = (url, headers = {}) =>
  fetch(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...headers },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

/** players: a count; none: Steam keeps no player stats for the app; failed / blocked: no data. */
export type PlayerRead =
  | { kind: "players"; players: number }
  | { kind: "none" }
  | { kind: "failed" }
  | { kind: "blocked" };

/** The key goes in Steam's header, never the URL, so traces and logs of request URLs never hold it. */
function keyHeaders(key: string | undefined): Record<string, string> {
  return key ? { "x-webapi-key": key } : {};
}

async function readJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("Content-Length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isBlock(status: number): boolean {
  return status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400);
}

export async function readPlayers(fetcher: Fetch, appid: number, key?: string): Promise<PlayerRead> {
  const url = new URL(`${API}/ISteamUserStats/GetNumberOfCurrentPlayers/v1/`);
  url.searchParams.set("appid", String(appid));
  let response: Response;
  try {
    response = await fetcher(url.toString(), keyHeaders(key));
  } catch {
    return { kind: "blocked" };
  }
  if (isBlock(response.status)) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "blocked" };
  }
  const body = (await readJson(response)) as { response?: { player_count?: unknown; result?: unknown } } | undefined;
  const result = body?.response;
  // Steam answers 404 with result 42 for apps it keeps no player stats for.
  if (response.status === 404 && result?.result === 42) return { kind: "none" };
  if (!response.ok || result?.result !== 1) return { kind: "failed" };
  const players = result.player_count;
  if (typeof players !== "number" || !Number.isSafeInteger(players) || players < 0 || players > 100_000_000) {
    return { kind: "failed" };
  }
  return { kind: "players", players };
}

export const CHARTS = ["steam-most-played", "steam-top-sellers"] as const;
export type Chart = (typeof CHARTS)[number];

export function isChart(value: string): value is Chart {
  return (CHARTS as readonly string[]).includes(value);
}

export interface ChartEntry {
  rank: number;
  appid: number;
  last_week_rank: number | null;
}

export interface ChartPage {
  /** UTC day the chart covers, from Steam's own rollup or week start. */
  period: string;
  entries: ChartEntry[];
}

function chartUrl(chart: Chart): string {
  if (chart === "steam-most-played") return `${API}/ISteamChartsService/GetMostPlayedGames/v1/`;
  const url = new URL(`${API}/IStoreTopSellersService/GetWeeklyTopSellers/v1/`);
  url.searchParams.set("input_json", JSON.stringify({
    country_code: "US", context: { language: "english", country_code: "US" }, page_start: 0, page_count: 100,
  }));
  return url.toString();
}

const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Parses either chart. Only ranks and app IDs are kept: never counts, names or art. */
export function parseChart(chart: Chart, body: unknown): ChartPage | null {
  const response = (body as { response?: Record<string, unknown> } | null)?.response;
  const at = chart === "steam-most-played" ? response?.rollup_date : response?.start_date;
  if (!positive(at) || !Array.isArray(response?.ranks)) return null;
  const entries: ChartEntry[] = [];
  const seen = new Set<number>();
  for (const raw of response.ranks.slice(0, 200)) {
    const row = raw as Record<string, unknown> | null;
    if (!row || !positive(row.rank) || !positive(row.appid) || seen.has(row.rank)) continue;
    seen.add(row.rank);
    entries.push({ rank: row.rank, appid: row.appid, last_week_rank: positive(row.last_week_rank) ? row.last_week_rank : null });
  }
  if (entries.length === 0) return null;
  return { period: new Date(at * 1000).toISOString().slice(0, 10), entries };
}

export async function readChart(fetcher: Fetch, chart: Chart, key?: string): Promise<ChartPage> {
  let response: Response;
  try {
    response = await fetcher(chartUrl(chart), keyHeaders(key));
  } catch {
    throw new Error(`${chart}: unreachable`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${chart}: http_${response.status}`);
  }
  const page = parseChart(chart, await readJson(response));
  if (!page) throw new Error(`${chart}: invalid_chart`);
  return page;
}
