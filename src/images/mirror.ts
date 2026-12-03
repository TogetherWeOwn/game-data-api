import { DurableObject } from "cloudflare:workers";
import type { IgdbImageSize } from "./model";

export const IMAGE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export function imageObjectKey(size: IgdbImageSize, imageId: string): string {
  return `igdb-images/${size}/${imageId}.jpg`;
}

export function imageResponse(body: BodyInit, source: "R2" | "MISS"): Response {
  return new Response(body, {
    headers: {
      "Cache-Control": IMAGE_CACHE_CONTROL,
      "Content-Type": "image/jpeg",
      "X-Content-Type-Options": "nosniff",
      "X-Image-Cache": source,
    },
  });
}

async function readJpeg(response: Response): Promise<ArrayBuffer> {
  if (!response.body || response.headers.get("Content-Type") !== "image/jpeg" ||
      Number(response.headers.get("Content-Length")) > MAX_IMAGE_BYTES) {
    await response.body?.cancel();
    throw new Error("Invalid IGDB image response");
  }
  let length = 0;
  const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      length += chunk.byteLength;
      if (length > MAX_IMAGE_BYTES) throw new Error("IGDB image exceeds size limit");
      controller.enqueue(chunk);
    },
  }));
  const bytes = await new Response(bounded).arrayBuffer();
  const magic = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 3));
  if (magic[0] !== 0xff || magic[1] !== 0xd8 || magic[2] !== 0xff) throw new Error("Invalid JPEG signature");
  return bytes;
}

/** One object per rendition prevents simultaneous cold requests from fetching it twice. */
export class IgdbImageMirror extends DurableObject<{ DATA: R2Bucket }> {
  async fill(size: IgdbImageSize, imageId: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const key = imageObjectKey(size, imageId);
      try {
        // A request from this or another colo may have written the object while we waited.
        const existing = await this.env.DATA.get(key);
        if (existing) return imageResponse(existing.body, "R2");

        const upstream = await fetch(`https://images.igdb.com/igdb/image/upload/${size}/${imageId}.jpg`, {
          redirect: "manual",
          signal: AbortSignal.timeout(8_000),
        });
        if (upstream.status !== 200) {
          await upstream.body?.cancel();
          return new Response(null, { status: upstream.status === 404 ? 404 : 502 });
        }
        const bytes = await readJpeg(upstream);
        await this.env.DATA.put(key, bytes, { httpMetadata: { contentType: "image/jpeg" } });
        return imageResponse(bytes, "MISS");
      } catch {
        return new Response(null, { status: 502 });
      }
    });
  }
}
