import { env } from "cloudflare:workers";

/** The text of a gzipped price archive object. A Worker gets the stored bytes from R2, not the decoded text. */
export async function archivedText(key: string): Promise<string> {
  const object = (await env.DATA.get(key))!;
  return new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text();
}
