import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import indexXml from "../fixtures/xbox/sitemap-index.xml?raw";
import pdpXml from "../fixtures/xbox/sitemap-pdp-en-US.xml?raw";
import { manifestKey, type ProductManifest } from "../../src/prices/engine";
import { FetchFailure } from "../../src/prices/types";
import {
  MIN_XBOX_PRODUCTS,
  parseSitemapIndex,
  scanSitemap,
  seedXboxFromSitemaps,
  SitemapIdScanner,
  XBOX_SITEMAP_INDEX,
} from "../../src/stores/xbox/seed";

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
    expect(manifest.sources).toEqual([{ listing: "sitemap:en-US", pages: 2, added: half * 2 + 3 }]);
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
    await expect(seedXboxFromSitemaps(env, async () => new Response(huge), () => 0)).rejects.toMatchObject({
      signal: "body_too_large",
    });
  });

  it("fails the run on a missing sitemap file instead of publishing a partial list", async () => {
    await expect(seedXboxFromSitemaps(env, fetcherFor({}), () => 0)).rejects.toBeInstanceOf(FetchFailure);
  });
});
