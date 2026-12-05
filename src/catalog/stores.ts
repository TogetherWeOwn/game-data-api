import { normalizeExternalId, type StoreGame, type StoreSource } from "./model";

const PAGE_SIZE = 100;
const STEAM_SEARCH = "https://store.steampowered.com/search/results/";
const GOG_CATALOG = "https://catalog.gog.com/v1/catalog";

export class CatalogSourceError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** `maxBytes` caps the body read before parsing; a larger body is cancelled and rejected. */
export async function sourceJson(fetcher: typeof fetch, url: string | URL, init?: RequestInit, maxBytes?: number): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: "manual" });
  } catch {
    throw new CatalogSourceError("upstream_unreachable");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new CatalogSourceError(`upstream_http_${response.status}`);
  }
  if (response.status === 204) return null;
  const text = maxBytes === undefined ? undefined : await cappedText(response, maxBytes);
  try {
    return text === undefined ? await response.json() : JSON.parse(text);
  } catch {
    throw new CatalogSourceError("invalid_upstream_json");
  }
}

export async function cappedText(response: Response, maxBytes: number): Promise<string> {
  if (Number(response.headers.get("Content-Length") ?? "0") > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new CatalogSourceError("upstream_too_large");
  }
  const reader = response.body?.getReader();
  if (!reader) return "null";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        // A body that fails mid-read (a timeout after the headers) never leaks the runtime's error.
        throw new CatalogSourceError("upstream_unreachable");
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new CatalogSourceError("upstream_too_large");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function displayName(value: unknown): string | null {
  return typeof value === "string" ? value.trim().slice(0, 512) || null : null;
}

function readGames(rows: unknown[], source: StoreSource, fields: (row: Record<string, unknown>) => [unknown, unknown]) {
  const games = new Map<string, StoreGame>();
  for (const raw of rows) {
    const [external, title] = fields(object(raw));
    const external_id = normalizeExternalId(source, external);
    const name = displayName(title);
    if (external_id && (name || source === "steam")) {
      games.set(external_id, { external_id, name: name ?? `Steam App ${external_id}` });
    }
  }
  if (rows.length > 0 && games.size === 0) throw new CatalogSourceError("invalid_store_page");
  return [...games.values()];
}

export interface StorePage {
  games: StoreGame[];
  nextCursor: number | null;
}

// Valve retired the legacy no-key GetAppList endpoint. Its storefront search
// exposes a paginated, game-only JSON index without an API key.
async function steamPage(fetcher: typeof fetch, cursor: number): Promise<StorePage> {
  const start = cursor;
  const url = new URL(STEAM_SEARCH);
  url.search = new URLSearchParams({
    start: String(start), count: String(PAGE_SIZE), json: "1", category1: "998",
    sort_by: "Name_ASC", cc: "us", l: "english",
  }).toString();
  const { items } = object(await sourceJson(fetcher, url));
  if (!Array.isArray(items) || items.length > PAGE_SIZE || (start === 0 && items.length === 0)) {
    throw new CatalogSourceError("invalid_steam_index");
  }
  const games = readGames(items, "steam", (item) => {
    const logo = typeof item.logo === "string" ? item.logo : "";
    return [/^https:\/\/[^/]+\/(?:[^/?]+\/)*apps\/(\d+)\//.exec(logo)?.[1], decodeSteamTitle(item.name)];
  });
  return { games, nextCursor: items.length > 0 ? start + PAGE_SIZE : null };
}

const steamEntities = new Map([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "],
]);

function decodeSteamTitle(name: unknown): unknown {
  if (typeof name !== "string") return name;
  return name.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, entity: string) => {
    if (!entity.startsWith("#")) return steamEntities.get(entity) ?? whole;
    const hex = entity[1]?.toLowerCase() === "x";
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

async function gogPage(fetcher: typeof fetch, cursor: number): Promise<StorePage> {
  const page = Math.max(1, cursor);
  const url = new URL(GOG_CATALOG);
  url.search = new URLSearchParams({
    page: String(page), limit: String(PAGE_SIZE), productType: "in:game", order: "asc:title",
  }).toString();
  const { products, pages } = object(await sourceJson(fetcher, url));
  if (!Array.isArray(products) || typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 1) {
    throw new CatalogSourceError("invalid_gog_catalog");
  }
  if (products.length === 0 && page <= pages) throw new CatalogSourceError("invalid_gog_catalog");
  const games = readGames(products, "gog", (row) => [row.id, row.title]);
  return { games, nextCursor: page < pages ? page + 1 : null };
}

export function fetchStorePage(source: StoreSource, cursor: number, fetcher: typeof fetch = fetch): Promise<StorePage> {
  return source === "steam" ? steamPage(fetcher, cursor) : gogPage(fetcher, cursor);
}
