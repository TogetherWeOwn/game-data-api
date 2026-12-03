import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { importIgdbGames } from "../src/catalog/repository";
import { router } from "../src/index";
import { IMAGE_CACHE_CONTROL, imageObjectKey } from "../src/images/mirror";
import { BASE, call, migrate } from "./helpers";

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
const jpegHeaders = { "Content-Type": "image/jpeg" };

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
  const path = "/v1/img/t_cover_big/cotestfill";
  const responses = await Promise.all([call(path), call(path)]);
  expect(responses.map((response) => response.headers.get("X-Image-Cache"))).toContain("MISS");
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(IMAGE_CACHE_CONTROL);
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpeg);
  }
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "https://images.igdb.com/igdb/image/upload/t_cover_big/cotestfill.jpg",
    { redirect: "manual", signal: expect.any(AbortSignal) },
  );
  const object = await env.DATA.get(imageObjectKey("t_cover_big", "cotestfill"));
  expect(new Uint8Array(await object!.arrayBuffer())).toEqual(jpeg);

  const hit = await call(`${path.replace("/cotestfill", "/%63otestfill")}?unused=1`, { headers: { Range: "bytes=0-1" } });
  expect(hit.status).toBe(200);
  expect(hit.headers.get("X-Image-Cache")).toBe("HIT");
  expect(new Uint8Array(await hit.arrayBuffer())).toEqual(jpeg);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("admits warm edge requests and rate-limits misses before R2 using the connecting IP", async () => {
  const object = imageObjectKey("t_thumb", "coratelimit");
  await env.DATA.put(object, jpeg);
  const url = `${BASE}/v1/img/t_thumb/coratelimit`;
  const clientIp = "198.51.100.42";
  const limit = vi.fn(async () => ({ success: false }));
  const limitedEnv = { ...env, IMAGE_LIMITER: { limit } };
  const request = () => new Request(url, { headers: { "CF-Connecting-IP": clientIp } });
  const denied = await router.handle(request(), limitedEnv, createExecutionContext());
  expect(denied.status).toBe(429);
  expect(denied.headers.get("Retry-After")).toBe("10");
  expect(limit).toHaveBeenCalledExactlyOnceWith({ key: clientIp });

  const warm = await call(new URL(url).pathname);
  expect(warm.headers.get("X-Image-Cache")).toBe("R2");
  await warm.arrayBuffer();
  const hit = await router.handle(request(), limitedEnv, createExecutionContext());
  expect(hit.status).toBe(200);
  expect(hit.headers.get("X-Image-Cache")).toBe("HIT");
  expect(limit).toHaveBeenCalledTimes(1);
});

it("rejects malformed selectors and uncataloged images without contacting IGDB", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected upstream fetch"));
  for (const path of ["t_original/valid", "t_720p/abc%2Fdef", "t_thumb/cover.jpg", "t_1080p/Upper", `t_thumb/${"a".repeat(65)}`]) {
    expect((await call(`/v1/img/${path}`)).status).toBe(400);
  }
  const missing = await call("/v1/img/t_cover_big/notincatalog");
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
  const path = "/v1/img/t_cover_small/coretry";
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
