import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../helpers";
import indexXml from "../fixtures/xbox/sitemap-index.xml?raw";
import pdpXml from "../fixtures/xbox/sitemap-pdp-en-US.xml?raw";
import { manifestKey, type ProductManifest } from "../../src/prices/engine";
import { getStoreHealth, isBackingOff } from "../../src/prices/health";
import {
  MIN_XBOX_PRODUCTS,
  parseSitemapIndex,
  scanSitemap,
  seedXboxFromSitemaps,
  SitemapIdScanner,
  XBOX_SITEMAP_INDEX,
} from "../../src/stores/xbox/seed";

beforeAll(async () => {
  await migrate();
});

function gzip(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new Response(bytes).body!.pipeThrough(new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
}

/** A sitemap with `count` synthetic product pages (ids 9N0000000000 upward). */
function bigSitemap(count: number): string {
  const urls = Array.from({ length: count }, (_, i) => {
    const id = `9n${i.toString(36).padStart(10, "0")}`;
    return `<url><loc>https://www.xbox.com/en-US/games/store/game-${i}/${id}</loc><xhtml:link rel="alternate" hreflang="de-DE" href="https://www.xbox.com/de-DE/games/store/game-${i}/${id}" /></url>`;
  });
  return `<urlset>${urls.join("\n")}</urlset>`;
}

describe("Xbox sitemap index", () => {
  it("keeps only the en-US product sitemaps", () => {
    expect(parseSitemapIndex(indexXml)).toEqual([
      "https://www.xbox.com/sitemap/pdp-en-US-sitemap-0.xml.gz",
      "https://www.xbox.com/sitemap/pdp-en-US-sitemap-1.xml.gz",
    ]);
  });
});

describe("Xbox sitemap scanner", () => {
  it("reads upper-cased ids from the primary <loc> only", () => {
    const scanner = new SitemapIdScanner();
    scanner.push(pdpXml);
    expect([...scanner.ids]).toEqual(["9MV3MNP9K5VD", "9MV8W2GCSD4F", "9MVB21BWBT5F"]);
  });

  it("finds ids split across any chunk boundary", () => {
    for (const size of [1, 7, 64, 333]) {
      const scanner = new SitemapIdScanner();
      for (let i = 0; i < pdpXml.length; i += size) {
        scanner.push(pdpXml.slice(i, i + size));
      }
      expect(scanner.ids.size, `chunk ${size}`).toBe(3);
    }
  });

  it("streams a gzipped sitemap", async () => {
    const scanner = new SitemapIdScanner();
    await scanSitemap(gzip(pdpXml), scanner);
    expect(scanner.ids.size).toBe(3);
  });
});

describe("Xbox seed", () => {
  function fetcherFor(files: Record<string, string>) {
    return async (url: string) => {
      if (url === XBOX_SITEMAP_INDEX) {
        return new Response(indexXml);
      }
      return Object.hasOwn(files, url) ? new Response(gzip(files[url])) : new Response("missing", { status: 404 });
    };
  }

  it("publishes every product as the store's manifest", async () => {
    const half = Math.ceil(MIN_XBOX_PRODUCTS / 2) + 10;
    const result = await seedXboxFromSitemaps(
      env,
      fetcherFor({
        "https://www.xbox.com/sitemap/pdp-en-US-sitemap-0.xml.gz": bigSitemap(half) + pdpXml,
        "https://www.xbox.com/sitemap/pdp-en-US-sitemap-1.xml.gz": bigSitemap(half * 2),
      }),
      () => Date.UTC(2026, 11, 3),
    );
    expect(result).toEqual({ result: "done", products: half * 2 + 3, files: 2 });
    const manifest = await (await env.DATA.get(manifestKey("xbox")))!.json<ProductManifest>();
    expect(manifest.store).toBe("xbox");
    expect(manifest.productIds).toHaveLength(half * 2 + 3);
    expect(manifest.productIds).toContain("9MV3MNP9K5VD");
    expect(manifest.sources).toEqual([
      { listing: "https://www.xbox.com/sitemap/pdp-en-US-sitemap-0.xml.gz", pages: 1, added: half + 3 },
      // Shard 1 repeats shard 0's synthetic ids, so it adds only the ones after them.
      { listing: "https://www.xbox.com/sitemap/pdp-en-US-sitemap-1.xml.gz", pages: 1, added: half },
    ]);
    expect(await env.DATA.head("manifests/xbox/2026-12-03.json")).not.toBeNull();
  });

  it("keeps the previous list when the sitemaps come back short", async () => {
    const result = await seedXboxFromSitemaps(
      env,
      fetcherFor({
        "https://www.xbox.com/sitemap/pdp-en-US-sitemap-0.xml.gz": pdpXml,
        "https://www.xbox.com/sitemap/pdp-en-US-sitemap-1.xml.gz": pdpXml,
      }),
      () => Date.UTC(2026, 11, 4),
    );
    expect(result).toEqual({ result: "failed", signal: "too_small", products: 3 });
    expect(await env.DATA.head("manifests/xbox/2026-12-04.json")).toBeNull();
  });

  it("holds back a list with an empty shard", async () => {
    const result = await seedXboxFromSitemaps(
      env,
      fetcherFor({
        "https://www.xbox.com/sitemap/pdp-en-US-sitemap-0.xml.gz": bigSitemap(MIN_XBOX_PRODUCTS + 10),
        "https://www.xbox.com/sitemap/pdp-en-US-sitemap-1.xml.gz": "<html>Service unavailable</html>",
      }),
      () => Date.UTC(2026, 11, 5),
    );
    expect(result).toMatchObject({ result: "failed", signal: "empty_shard" });
    expect(await env.DATA.head("manifests/xbox/2026-12-05.json")).toBeNull();
  });

  it("holds back a list much smaller than the previous one", async () => {
    const seed = (count: number, day: number) =>
      seedXboxFromSitemaps(
        env,
        fetcherFor({
          "https://www.xbox.com/sitemap/pdp-en-US-sitemap-0.xml.gz": bigSitemap(count),
          "https://www.xbox.com/sitemap/pdp-en-US-sitemap-1.xml.gz": pdpXml,
        }),
        () => Date.UTC(2026, 11, day),
      );
    expect(await seed(13_000, 6)).toMatchObject({ result: "done", products: 13_003 });
    // 10,503 is above the floor but under 90% of 13,003.
    expect(await seed(10_500, 7)).toMatchObject({ result: "failed", signal: "shrunk" });
    expect(await env.DATA.head("manifests/xbox/2026-12-07.json")).toBeNull();
  });

  it("refuses an oversized index without buffering it", async () => {
    const huge = `<sitemapindex>${"x".repeat(3 * 1024 * 1024)}</sitemapindex>`;
    expect(await seedXboxFromSitemaps(env, async () => new Response(huge), () => 0)).toMatchObject({
      result: "failed",
      signal: "body_too_large",
    });
  });

  it("fails the run on a missing sitemap file instead of publishing a partial list", async () => {
    expect(await seedXboxFromSitemaps(env, fetcherFor({}), () => 0)).toMatchObject({ result: "failed", signal: "http_404" });
  });

  it("holds back a list when the index stops naming a shard the previous list came from", async () => {
    // The published list names shards 0 and 1; an index naming only shard 0 is unexplained.
    const onlyFirst = indexXml.replace(/<sitemap>\s*<loc>https:\/\/www\.xbox\.com\/sitemap\/pdp-en-US-sitemap-1[\s\S]*?<\/sitemap>/, "");
    const result = await seedXboxFromSitemaps(
      env,
      async (url) =>
        url === XBOX_SITEMAP_INDEX ? new Response(onlyFirst) : new Response(gzip(bigSitemap(MIN_XBOX_PRODUCTS * 2))),
      () => Date.UTC(2026, 11, 8),
    );
    expect(result).toMatchObject({ result: "failed", signal: "shard_missing" });
  });

  it("records a connection dropped mid-body as a block, and a bad gzip as a plain failure", async () => {
    const drops = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x1f, 0x8b]));
          controller.error(new Error("connection reset"));
        },
      });
    const scanner = new SitemapIdScanner();
    await expect(scanSitemap(drops(), scanner)).rejects.toMatchObject({ signal: "body_read_error", blocked: true });
    await expect(scanSitemap(new Response("not gzip at all").body!, scanner)).rejects.toMatchObject({
      signal: "sitemap_unreadable",
      blocked: false,
    });
  });

  it("records a blocked read as a store block, then waits out the back-off", async () => {
    const blocked = await seedXboxFromSitemaps(env, async () => new Response("slow down", { status: 429 }), () => Date.UTC(2026, 11, 9));
    expect(blocked).toMatchObject({ result: "failed", signal: "http_429" });
    const health = await getStoreHealth(env.DB, "xbox");
    expect(isBackingOff(health, Date.UTC(2026, 11, 9) + 60_000)).toBe(true);
    let calls = 0;
    const skipped = await seedXboxFromSitemaps(
      env,
      async () => {
        calls += 1;
        return new Response(indexXml);
      },
      () => Date.UTC(2026, 11, 9) + 60_000,
    );
    expect(skipped).toEqual({ result: "skipped", reason: "store_backing_off" });
    expect(calls).toBe(0);
  });

  it("records a redirect (a challenge page) as a store block", async () => {
    const now = Date.UTC(2026, 11, 20);
    const result = await seedXboxFromSitemaps(env, async () => new Response(null, { status: 302, headers: { location: "/challenge" } }), () => now);
    expect(result).toMatchObject({ result: "failed", signal: "http_302" });
    expect(isBackingOff(await getStoreHealth(env.DB, "xbox"), now + 1)).toBe(true);
  });
});
