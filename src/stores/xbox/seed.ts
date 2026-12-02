import type { WorkerEnv } from "../../env";
import { manifestKey, utcDay, type ProductManifest } from "../../prices/engine";
import type { Fetcher } from "../../prices/refresh";
import { FetchFailure } from "../../prices/types";

/**
 * The Xbox product list comes from xbox.com's own product-page sitemaps (robots.txt points at
 * sitemap.xml): 13 gzipped files for en-US holding every product page, games and add-ons, 44,277
 * products on 2026-12-02. Emerald's browse listing cannot stand in for it: paged by its own
 * continuation it skipped 54 of the first ~3,000 products (ARC Raiders, Assassin's Creed
 * Valhalla), and paged by a built skip it repeats and drops products. Product ids are global, so
 * one locale's list serves every market; displaycatalog reports the ones a market does not sell.
 */
export const XBOX_SITEMAP_INDEX = "https://www.xbox.com/sitemap.xml";
const SITEMAP_LOCALE = "en-US";
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
/** Each en-US file is ~1.5 MB gzipped and ~34 MB of XML (hreflang alternates for every locale). */
const MAX_SITEMAP_GZ_BYTES = 16 * 1024 * 1024;
const MAX_SITEMAP_XML_BYTES = 256 * 1024 * 1024;
/** Below this the sitemaps are treated as broken and the previous list is kept. */
export const MIN_XBOX_PRODUCTS = 10_000;

const SITEMAP_FILE = /<loc>(https:\/\/www\.xbox\.com\/sitemap\/pdp-en-US-sitemap-\d{1,3}\.xml\.gz)<\/loc>/g;
const PRODUCT_LOC = /<loc>https:\/\/www\.xbox\.com\/en-US\/games\/store\/[^<\/]{0,300}\/([0-9a-zA-Z]{12})<\/loc>/g;
/** Longest tail a <loc> can leave across a chunk boundary. */
const CARRY = 512;

/** The en-US product sitemaps the index lists. */
export function parseSitemapIndex(xml: string): string[] {
  return [...new Set([...xml.matchAll(SITEMAP_FILE)].map((match) => match[1]))];
}

/**
 * Collects product ids from a sitemap read in chunks. Only the primary <loc> of each entry counts;
 * the hreflang alternates repeat the same id for other locales.
 */
export class SitemapIdScanner {
  private tail = "";
  readonly ids = new Set<string>();

  push(text: string): void {
    const buffer = this.tail + text;
    let consumed = 0;
    for (const match of buffer.matchAll(PRODUCT_LOC)) {
      this.ids.add(match[1].toUpperCase());
      consumed = (match.index ?? 0) + match[0].length;
    }
    // Keep only what could still be the start of a <loc> split across chunks.
    this.tail = buffer.slice(Math.max(consumed, buffer.length - CARRY));
  }
}

async function fetchOk(fetcher: Fetcher, url: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(url);
  } catch {
    throw new FetchFailure("network", true);
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    const blocked = response.status === 403 || response.status === 429 || response.status >= 500;
    throw new FetchFailure(`http_${response.status}`, blocked);
  }
  return response;
}

async function readIndex(fetcher: Fetcher): Promise<string[]> {
  const response = await fetchOk(fetcher, XBOX_SITEMAP_INDEX);
  const text = await response.text();
  if (text.length > MAX_INDEX_BYTES) {
    throw new FetchFailure("body_too_large", false);
  }
  return parseSitemapIndex(text);
}

/** Streams one gzipped sitemap into the scanner without holding the XML in memory. */
export async function scanSitemap(body: ReadableStream<Uint8Array>, scanner: SitemapIdScanner): Promise<void> {
  let gzBytes = 0;
  let xmlBytes = 0;
  const counted = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        gzBytes += chunk.byteLength;
        if (gzBytes > MAX_SITEMAP_GZ_BYTES) {
          throw new FetchFailure("body_too_large", false);
        }
        controller.enqueue(chunk);
      },
    }),
  );
  // workers-types declares these streams' writable sides as BufferSource; bytes are fine.
  const gunzip = new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
  const decode = new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>;
  const reader = counted.pipeThrough(gunzip).pipeThrough(decode).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return;
    }
    xmlBytes += value.length;
    if (xmlBytes > MAX_SITEMAP_XML_BYTES) {
      await reader.cancel();
      throw new FetchFailure("body_too_large", false);
    }
    scanner.push(value);
  }
}

export type XboxSeedOutcome =
  | { result: "done"; products: number; files: number }
  | { result: "failed"; signal: string; products: number };

/**
 * Builds the Xbox product list from the sitemaps and publishes it as the store's manifest, in
 * the same shape and places as the Steam seed. A failed or short read keeps the previous list.
 */
export async function seedXboxFromSitemaps(env: WorkerEnv, fetcher: Fetcher, now: () => number): Promise<XboxSeedOutcome> {
  const scanner = new SitemapIdScanner();
  const files = await readIndex(fetcher);
  for (const url of files) {
    const response = await fetchOk(fetcher, url);
    if (response.body === null) {
      throw new FetchFailure("empty_body", false);
    }
    try {
      await scanSitemap(response.body, scanner);
    } catch (error) {
      throw error instanceof FetchFailure ? error : new FetchFailure("sitemap_unreadable", false);
    }
  }
  if (scanner.ids.size < MIN_XBOX_PRODUCTS) {
    console.warn({ event: "price_seed_too_small", store: "xbox", found: scanner.ids.size, files: files.length });
    return { result: "failed", signal: "too_small", products: scanner.ids.size };
  }

  const generatedAt = now();
  const previous = await env.DATA.get(manifestKey("xbox"));
  const previousManifest = previous === null ? null : await previous.json<Partial<ProductManifest>>();
  const manifest: ProductManifest = {
    store: "xbox",
    generatedAt,
    firstGeneratedAt:
      typeof previousManifest?.firstGeneratedAt === "number" ? previousManifest.firstGeneratedAt : generatedAt,
    productIds: [...scanner.ids].sort(),
    sources: [{ listing: `sitemap:${SITEMAP_LOCALE}`, pages: files.length, added: scanner.ids.size }],
  };
  const body = JSON.stringify(manifest);
  await env.DATA.put(`manifests/xbox/${utcDay(generatedAt)}.json`, body, {
    httpMetadata: { contentType: "application/json" },
  });
  await env.DATA.put(manifestKey("xbox"), body, { httpMetadata: { contentType: "application/json" } });
  console.log({ event: "price_seed_done", store: "xbox", products: manifest.productIds.length, files: files.length });
  return { result: "done", products: manifest.productIds.length, files: files.length };
}
