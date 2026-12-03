/**
 * Account-independent read responses (per-game offers, deals) reused by every request of this
 * isolate for OFFER_CACHE_TTL_MS. Prices refresh hourly at most, so a minute of reuse loses
 * nothing and stops polling clients from multiplying D1 reads. The edge Cache API is a no-op on
 * workers.dev, where staging and production run, so the cache lives in isolate memory. Requests
 * are still authenticated, rate limited and metered by the router before the handler runs.
 */
export const OFFER_CACHE_TTL_MS = 60_000;
const MAX_ENTRIES = 256;
const entries = new Map<string, { at: number; body: unknown }>();

/** A canonical key: path plus query parameters sorted, so parameter order cannot split entries. */
export function cacheKey(url: URL): string {
  const params = [...url.searchParams].sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1));
  return `${url.pathname}?${new URLSearchParams(params)}`;
}

/** Only a resolved body is kept: a Worker must not await another request's I/O. */
export async function cached<T>(key: string, now: number, produce: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit !== undefined && now >= hit.at && now - hit.at < OFFER_CACHE_TTL_MS) {
    return hit.body as T;
  }
  const body = await produce();
  entries.delete(key);
  entries.set(key, { at: now, body });
  if (entries.size > MAX_ENTRIES) {
    entries.delete(entries.keys().next().value as string);
  }
  return body;
}

export function clearOfferCache(): void {
  entries.clear();
}
