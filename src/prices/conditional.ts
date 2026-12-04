import { DAY_MS, sha256Hex } from "./engine";
import { FetchFailure } from "./types";

export type Validators = { "If-None-Match"?: string; "If-Modified-Since"?: string };

function validators(etag?: string | null, modified?: string | null): Validators {
  return {
    // Only send a single entity tag. A wildcard or a list would not validate this body.
    ...(etag && /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag) && { "If-None-Match": etag }),
    ...(modified && Number.isFinite(Date.parse(modified)) && { "If-Modified-Since": modified }),
  };
}

/**
 * Keep the validator and its body together in R2. Only a live 304 can authorize replaying
 * the body, which goes through the same classification and parser as a live 200.
 */
export async function readConditionalGet<T extends string | null>(
  bucket: R2Bucket,
  store: string,
  region: string,
  url: string,
  headers: Headers,
  get: (conditional?: Validators) => Promise<Response>,
  read: (response: Response) => Promise<T>,
  now: () => number,
): Promise<{ body: T; fetchedAt: number; revalidated: boolean }> {
  if (["authorization", "cookie", "range", "if-none-match", "if-modified-since"].some((name) => headers.has(name))) {
    const body = await read(await get());
    return { body, fetchedAt: now(), revalidated: false };
  }
  const key = `raw/validators/v1/${store}/${await sha256Hex(JSON.stringify([region, url, [...headers]]))}`;
  const cached = await bucket.get(key).catch(() => null);
  const current = cached && Date.now() - cached.uploaded.getTime() < 7 * DAY_MS
    ? validators(cached.customMetadata?.etag, cached.customMetadata?.modified)
    : {};
  const sent = Object.keys(current).length > 0;
  let response: Response;
  try {
    response = await get(sent ? current : undefined);
  } catch (error) {
    await cached?.body.cancel().catch(() => undefined);
    throw error;
  }
  // Neither reading a cached body nor persisting a new validator changes when the store answered.
  const fetchedAt = now();
  if (response.status === 304 && cached && sent) {
    const body = await read(new Response(cached.body));
    console.log({ event: "price_get_not_modified", store, region, bodyBytes: cached.size });
    return { body, fetchedAt, revalidated: true };
  }
  await cached?.body.cancel().catch(() => undefined);
  if (response.status === 304) throw new FetchFailure("unexpected_not_modified", false);
  const body = await read(response);
  if (body === null || response.status !== 200 || response.headers.has("Location") || response.headers.has("Set-Cookie")
    || /(?:^|,)\s*(?:private|no-store)\b/i.test(response.headers.get("Cache-Control") ?? "")
    || /(?:^|,)\s*(?:\*|cookie)\s*(?:,|$)/i.test(response.headers.get("Vary") ?? "")) return { body, fetchedAt, revalidated: false };

  const next = validators(response.headers.get("ETag"), response.headers.get("Last-Modified"));
  if (Object.keys(next).length > 0) {
    // A racing refresh can revalidate the cached version it saw, but cannot overwrite a
    // replacement from another refresh. Cache failures leave the live response usable.
    await bucket.put(key, body, {
      onlyIf: cached ? { etagMatches: cached.etag } : { etagDoesNotMatch: "*" },
      customMetadata: {
        ...(next["If-None-Match"] && { etag: next["If-None-Match"] }),
        ...(next["If-Modified-Since"] && { modified: next["If-Modified-Since"] }),
      },
    }).catch(() => null);
  }
  return { body, fetchedAt, revalidated: false };
}
