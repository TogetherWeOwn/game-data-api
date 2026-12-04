import { sha256Hex } from "./keys";
import type { BaseContext, Principal } from "./routes";

const CACHE_NAME = "game-data-api-reads-v1";
const TTL_MS = 60_000;
const MAX_ENTRIES = 128;
const MAX_BODY_LENGTH = 64 * 1024;
const MAX_KEY_LENGTH = 1024;
const EXPIRY_HEADER = "X-GDA-Cache-Expires";

interface Entry {
  body: string;
  until: number;
}

const byDatabase = new WeakMap<D1Database, Map<string, Entry>>();

export interface CacheableRead {
  body: unknown;
  expiresAt?: number | null;
}

function clientResponse(body: BodyInit | null, source: "edge" | "isolate" | "miss"): Response {
  return new Response(body, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      "X-Read-Cache": source,
    },
  });
}

function remember(entries: Map<string, Entry>, key: string, entry: Entry): void {
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
}

/** First values only, matching searchParams.get. Pass a fixed order of names used by the route. */
export function readParams(url: URL, names: readonly string[]): (string | null)[] {
  return names.map((name) => url.searchParams.get(name));
}

/** Called after gateway admission and any handler-level entitlement checks. Entries contain only
 * route JSON. The router adds request IDs, timing and quota headers afresh on every response.
 */
export async function cachedRead(
  c: BaseContext & { principal?: Principal },
  parts: readonly unknown[],
  now: number,
  produce: () => Promise<CacheableRead | Response>,
): Promise<Response> {
  const key = c.principal && JSON.stringify([c.url.origin, c.env.BUILD_COMMIT, c.principal.plan, ...parts]);
  if (!key || key.length > MAX_KEY_LENGTH) {
    const result = await produce();
    return result instanceof Response ? result : clientResponse(JSON.stringify(result.body), "miss");
  }
  let entries = byDatabase.get(c.env.DB);
  if (!entries) {
    entries = new Map();
    byDatabase.set(c.env.DB, entries);
  }
  const local = entries.get(key);
  if (local && local.until > now) return clientResponse(local.body, "isolate");

  let edge: { cache: Cache; request: Request } | undefined;
  try {
    const url = new URL(c.url.origin);
    // Keep the whole variant in the path so cache rules that ignore query strings cannot mix entries.
    url.pathname = `/.gda-cache/${await sha256Hex(key)}`;
    const cache = await caches.open(CACHE_NAME);
    const request = new Request(url);
    const hit = await cache.match(request);
    if (hit && Number(hit.headers.get(EXPIRY_HEADER)) > Date.now()) {
      return clientResponse(hit.body, "edge");
    }
    if (hit?.body) await hit.body.cancel();
    edge = { cache, request };
  } catch {
    // Serve from D1 when the Cache API is unavailable.
  }

  const result = await produce();
  if (result instanceof Response) return result;
  const body = JSON.stringify(result.body);
  const until = Math.min(now + TTL_MS, result.expiresAt ?? Infinity);
  const seconds = Math.floor((until - Date.now()) / 1000);
  if (seconds > 0 && body.length <= MAX_BODY_LENGTH) {
    remember(entries, key, { body, until });
    if (edge) {
      c.ctx.waitUntil(edge.cache.put(edge.request, new Response(body, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${seconds}`,
          [EXPIRY_HEADER]: String(until),
        },
      })).catch(() => undefined));
    }
  }
  return clientResponse(body, "miss");
}
