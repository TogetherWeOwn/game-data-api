import { version } from "../../packages/client/package.json";
import type { BaseContext } from "../routes";
import { HttpError } from "../http";

export const SDK_REVISION = /^[0-9a-f]{64}$/;
export const SDK_TARBALL = /^togetherweown-game-data-client-\d+\.\d+\.\d+\.tgz$/;
const SDK_CACHE = "sdk-downloads-v1";

export function sdkRelease(revision: string | undefined) {
  if (!revision || !SDK_REVISION.test(revision)) return;
  const filename = `togetherweown-game-data-client-${version}.tgz`;
  return { version, filename, path: `/sdk/${revision}` };
}

export async function sdkDownload({ ctx, env, params, request, url }: BaseContext): Promise<Response> {
  const { revision, file } = params;
  const tarball = SDK_TARBALL.test(file);
  const type = tarball ? "application/gzip"
    : file === "openapi.json" ? "application/json"
    : file === "SHA256SUMS" ? "text/plain; charset=utf-8"
    : undefined;
  if (!type || !SDK_REVISION.test(revision)) throw new HttpError(404, "not_found", "Route not found");

  const headers = {
    "Cache-Control": "public, max-age=31536000, immutable",
    "Content-Type": type,
    "X-Content-Type-Options": "nosniff",
    ...(tarball ? { "Content-Disposition": `attachment; filename="${file}"` } : {}),
  };
  function download(body: ReadableStream | null, r2Gets: 0 | 1): Response {
    // Workers Logs redact the full content hash from invocation paths.
    console.log({ code: "sdk_download", revision: revision.slice(0, 16), file, colo: request.cf?.colo, r2Gets });
    return new Response(body, { headers });
  }
  const objectKey = `sdk/${revision}/${file}`;
  // Only the validated artifact identity reaches the cache. Request headers and query strings
  // cannot turn a full download into a partial response or create another cache entry.
  const cacheKey = new Request(new URL(`/${objectKey}`, url.origin));
  let cache: Cache | undefined;
  try {
    const edge = await caches.open(SDK_CACHE);
    const hit = await edge.match(cacheKey);
    if (hit) return download(hit.body, 0);
    cache = edge;
  } catch {
    // Keep immutable downloads available when the Cache API is unavailable.
  }

  const object = await env.DATA.get(objectKey);
  if (!object) throw new HttpError(404, "not_found", "SDK release file not found");
  const response = download(object.body, 1);
  if (cache) ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => undefined));
  return response;
}
