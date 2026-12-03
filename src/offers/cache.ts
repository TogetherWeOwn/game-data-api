/**
 * Account-independent read responses (per-game offers, deals) reused by every request of this
 * isolate for OFFER_CACHE_TTL_MS. Prices refresh hourly at most, so a minute of reuse loses
 * nothing and stops polling clients from multiplying D1 reads. The edge Cache API is a no-op on
 * workers.dev, where staging and production run, so the cache lives in isolate memory. Requests
 * are still authenticated, rate limited and metered by the router before the handler runs.
 */
export const OFFER_CACHE_TTL_MS = 60_000;
const MAX_ENTRIES = 256;
const entries = new Map<string, { at: number; until: number; body: unknown }>();

/**
 * A canonical key: the path and, per parameter name in sorted order, its first value (what
 * `searchParams.get` reads), so neither parameter order nor repeats can split or mix entries.
 */
export function cacheKey(path: string, params: URLSearchParams): string {
  const names = [...new Set(params.keys())].sort();
  return `${path}?${new URLSearchParams(names.map((name) => [name, params.get(name) ?? ""]))}`;
}

/**
 * Only a resolved body is kept: a Worker must not await another request's I/O. `expiresAt` ends
 * reuse earlier than the TTL (deals: the first recorded sale end on the page).
 */
export async function cached<T>(
  key: string,
  now: number,
  produce: () => Promise<T>,
  expiresAt: (body: T) => number | null = () => null,
): Promise<T> {
  const hit = entries.get(key);
  if (hit !== undefined && now >= hit.at && now < hit.until) {
    return hit.body as T;
  }
  const body = await produce();
  entries.delete(key);
  entries.set(key, { at: now, until: Math.min(now + OFFER_CACHE_TTL_MS, expiresAt(body) ?? Number.POSITIVE_INFINITY), body });
  if (entries.size > MAX_ENTRIES) {
    entries.delete(entries.keys().next().value as string);
  }
  return body;
}

export function clearOfferCache(): void {
  entries.clear();
}
