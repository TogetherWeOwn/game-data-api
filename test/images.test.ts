import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { importIgdbGames } from "../src/catalog/repository";
import { router } from "../src/index";
import { IMAGE_CACHE_CONTROL, imageObjectKey } from "../src/images/mirror";
import type { IgdbImageSize } from "../src/images/model";
import { IMAGE_CLIENT_CACHE_CONTROL } from "../src/images/route";
import { createImageUrlSigner } from "../src/images/signing";
import { BASE, call, migrate } from "./helpers";

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
const jpegHeaders = { "Content-Type": "image/jpeg" };

async function signedPath(size: IgdbImageSize, imageId: string, expires?: number): Promise<string> {
  const sign = await createImageUrlSigner(env.IGDB_IMAGE_SIGNING_KEY, BASE, expires);
  const url = new URL(await sign!(size, imageId));
  return url.pathname + url.search;
}

beforeAll(async () => {
  await migrate();
  await importIgdbGames(env.DB, [{
    external_id: "1942", name: "Fixture game", external_ids: [],
    metadata: {
      first_release_date: null, genres: [], platforms: [], cover_image_id: "cotestfill", screenshot_image_ids: ["coretry"],
    },
  }]);
});

afterEach(() => vi.restoreAllMocks());

it("mirrors a cold image once across simultaneous requests and serves the canonical edge cache key", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(jpeg, { headers: jpegHeaders }));
  const path = await signedPath("t_cover_big", "cotestfill");
  const responses = await Promise.all([call(path), call(path)]);
  expect(responses.map((response) => response.headers.get("X-Image-Cache"))).toContain("MISS");
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(IMAGE_CLIENT_CACHE_CONTROL);
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpeg);
  }
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "https://images.igdb.com/igdb/image/upload/t_cover_big/cotestfill.jpg",
    { redirect: "manual", signal: expect.any(AbortSignal) },
  );
  const object = await env.DATA.get(imageObjectKey("t_cover_big", "cotestfill"));
  expect(new Uint8Array(await object!.arrayBuffer())).toEqual(jpeg);

  const cache = await caches.open("igdb-images");
  const entry = await cache.match(`${BASE}/v1/img/t_cover_big/cotestfill`);
  expect(entry?.headers.get("Cache-Control")).toBe(IMAGE_CACHE_CONTROL);
  await entry?.arrayBuffer();
  const another = await signedPath("t_cover_big", "cotestfill", Math.floor(Date.now() / 1000) + 60);
  expect(another).not.toBe(path);
  const hit = await call(`${another.replace("/cotestfill", "/%63otestfill")}&unused=1`, { headers: { Range: "bytes=0-1" } });
  expect(hit.status).toBe(200);
  expect(hit.headers.get("X-Image-Cache")).toBe("HIT");
  expect(hit.headers.get("Cache-Control")).toBe(IMAGE_CLIENT_CACHE_CONTROL);
  expect(new Uint8Array(await hit.arrayBuffer())).toEqual(jpeg);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("admits warm edge requests and rate-limits misses before R2 using the connecting IP", async () => {
  const object = imageObjectKey("t_thumb", "coratelimit");
  await env.DATA.put(object, jpeg);
  const path = await signedPath("t_thumb", "coratelimit");
  const url = BASE + path;
  const clientIp = "198.51.100.42";
  const limit = vi.fn(async () => ({ success: false }));
  const limitedEnv = { ...env, IMAGE_LIMITER: { limit } };
  const request = () => new Request(url, { headers: { "CF-Connecting-IP": clientIp } });
  const denied = await router.handle(request(), limitedEnv, createExecutionContext());
  expect(denied.status).toBe(429);
  expect(denied.headers.get("Retry-After")).toBe("10");
  expect(limit).toHaveBeenCalledExactlyOnceWith({ key: clientIp });

  const warm = await call(path);
  expect(warm.headers.get("X-Image-Cache")).toBe("R2");
  await warm.arrayBuffer();
  const hit = await router.handle(request(), limitedEnv, createExecutionContext());
  expect(hit.status).toBe(200);
  expect(hit.headers.get("X-Image-Cache")).toBe("HIT");
  expect(limit).toHaveBeenCalledTimes(1);
});

it("rejects unsigned, expired and modified URLs before serving even a cached image", async () => {
  await env.DATA.put(imageObjectKey("t_720p", "coauthorization"), jpeg);
  const signed = await signedPath("t_720p", "coauthorization");
  const expires = Math.floor(Date.now() / 1000);
  const expired = await signedPath("t_720p", "coauthorization", expires);
  const warm = await call(signed);
  expect(warm.status).toBe(200);
  await warm.arrayBuffer();

  for (const path of [
    "/v1/img/t_720p/coauthorization",
    expired,
    signed.replace("/t_720p/", "/t_1080p/"),
    signed.replace("coauthorization", "coother"),
    signed.replace(/expires=\d+/, `expires=${expires + 60}`),
    signed.replace(/sig=[0-9a-f]+/, `sig=${"0".repeat(64)}`),
    `${signed}&expires=${expires + 60}`,
    `${signed}&sig=${"0".repeat(64)}`,
  ]) {
    const response = await call(path);
    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ error: { code: "invalid_image_signature" } });
  }
  const noKey = await router.handle(new Request(BASE + signed), { ...env, IGDB_IMAGE_SIGNING_KEY: undefined }, createExecutionContext());
  expect(noKey.status).toBe(403);
});

it("rejects malformed selectors and uncataloged images without contacting IGDB", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected upstream fetch"));
  for (const path of ["t_original/valid", "t_720p/abc%2Fdef", "t_thumb/cover.jpg", "t_1080p/Upper", `t_thumb/${"a".repeat(65)}`]) {
    expect((await call(`/v1/img/${path}`)).status).toBe(400);
  }
  const missing = await call(await signedPath("t_cover_big", "notincatalog"));
  expect(missing.status).toBe(404);
  expect(missing.headers.get("Cache-Control")).toBe("no-store");
  expect(await env.DATA.head(imageObjectKey("t_cover_big", "notincatalog"))).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps missing, redirected and invalid upstream responses out of R2 and permits a later retry", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(async () => new Response(null, { status: 404 }))
    .mockImplementationOnce(async (input, init) => {
      expect(new Request(input, init).redirect).toBe("manual");
      return Response.redirect("https://example.com/image.jpg", 302);
    })
    .mockImplementationOnce(async () => new Response("html", { headers: jpegHeaders }))
    .mockImplementationOnce(async () => new Response(jpeg, { headers: jpegHeaders }));
  const path = await signedPath("t_cover_small", "coretry");
  const key = imageObjectKey("t_cover_small", "coretry");
  for (const status of [404, 502, 502]) {
    const response = await call(path);
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await env.DATA.head(key)).toBeNull();
  }
  const response = await call(path);
  expect(response.headers.get("X-Image-Cache")).toBe("MISS");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpeg);
  expect(fetcher).toHaveBeenCalledTimes(4);
});
