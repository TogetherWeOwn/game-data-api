import { HttpError } from "../http";
import type { BaseContext, Route } from "../routes";
import { igdbImagePath, isIgdbImageId, isIgdbImageSize } from "./model";
import { imageObjectKey, imageResponse } from "./mirror";

const imageNotFound = () => new HttpError(404, "image_not_found", "IGDB image not found");

async function getImage(c: BaseContext): Promise<Response> {
  const { size, image_id: imageId } = c.params;
  if (!isIgdbImageSize(size) || !isIgdbImageId(imageId)) {
    throw new HttpError(400, "invalid_image", "Invalid IGDB image size or image ID");
  }

  // Construct a canonical key without caller headers or cache-busting query strings.
  const key = new Request(new URL(igdbImagePath(size, imageId), c.url));
  const cache = await caches.open("igdb-images");
  const hit = await cache.match(key);
  if (hit) {
    const response = new Response(hit.body, hit);
    response.headers.set("X-Image-Cache", "HIT");
    return response;
  }

  const ip = c.request.headers.get("CF-Connecting-IP") ?? "unknown";
  const { success } = await c.env.IMAGE_LIMITER.limit({ key: ip });
  if (!success) throw new HttpError(429, "image_rate_limited", "Too many uncached image requests", { "Retry-After": "10" });

  const objectKey = imageObjectKey(size, imageId);
  const object = await c.env.DATA.get(objectKey);
  let response: Response;
  if (object) {
    response = imageResponse(object.body, "R2");
  } else {
    const registered = await c.env.DB.prepare("SELECT image_id FROM catalog_image_ids WHERE image_id = ?")
      .bind(imageId).first<string>("image_id");
    if (!registered) throw imageNotFound();
    response = await c.env.IMAGE_MIRROR.getByName(objectKey).fill(size, imageId);
  }
  if (response.status === 404) throw imageNotFound();
  if (!response.ok) throw new HttpError(502, "image_unavailable", "IGDB image temporarily unavailable");

  // Finish the cache write so the next request in this colo can immediately hit.
  await cache.put(key, response.clone()).catch(() => console.warn({ code: "image_cache_put_failed" }));
  return response;
}

export const imageRoute: Route = { method: "GET", pattern: "/v1/img/:size/:image_id", auth: "public", handler: getImage };
