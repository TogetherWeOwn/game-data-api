import { version } from "../../packages/client/package.json";
import type { BaseContext } from "../routes";
import { HttpError } from "../http";

const REVISION = /^[0-9a-f]{64}$/;
const TARBALL = /^togetherweown-game-data-client-\d+\.\d+\.\d+\.tgz$/;

export function sdkRelease(revision: string | undefined) {
  if (!revision || !REVISION.test(revision)) return;
  const filename = `togetherweown-game-data-client-${version}.tgz`;
  return { version, filename, path: `/sdk/${revision}` };
}

export async function sdkDownload({ env, params }: BaseContext): Promise<Response> {
  const { revision, file } = params;
  const tarball = TARBALL.test(file);
  const type = tarball ? "application/gzip"
    : file === "openapi.json" ? "application/json"
    : file === "SHA256SUMS" ? "text/plain; charset=utf-8"
    : undefined;
  if (!type || !REVISION.test(revision)) throw new HttpError(404, "not_found", "Route not found");
  const object = await env.DATA.get(`sdk/${revision}/${file}`);
  if (!object) throw new HttpError(404, "not_found", "SDK release file not found");
  return new Response(object.body, {
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Type": type,
      "X-Content-Type-Options": "nosniff",
      ...(tarball ? { "Content-Disposition": `attachment; filename="${file}"` } : {}),
    },
  });
}
