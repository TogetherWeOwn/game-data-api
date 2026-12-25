import type { WorkerEnv } from "../../env";
import { manifestKey, utcDay, type ProductManifest } from "../../prices/engine";
import { getStoreHealth, isBackingOff, recordBlock } from "../../prices/health";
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
const SITEMAP_SHARD_PREFIX = "https://www.xbox.com/sitemap/pdp-en-US-sitemap-";
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_SITEMAP_GZ_BYTES = 16 * 1024 * 1024;
const MAX_SITEMAP_XML_BYTES = 256 * 1024 * 1024;
export const MIN_XBOX_PRODUCTS = 10_000;
export const MIN_SHARE_OF_PREVIOUS = 0.9;

const SITEMAP_FILE =
  /<loc>(https:\/\/www\.xbox\.com\/sitemap\/pdp-en-US-sitemap-\d{1,3}\.xml\.gz)<\/loc>/g;
const PRODUCT_LOC =
  /<loc>https:\/\/www\.xbox\.com\/en-US\/games\/store\/[^<\/]{0,300}\/([0-9a-zA-Z]{12})<\/loc>/g;
const CARRY = 512;

export function parseSitemapIndex(xml: string): string[] {
  return [...new Set([...xml.matchAll(SITEMAP_FILE)].map((match) => match[1]))];
}

/**
 * Only the primary <loc> of each entry counts; the hreflang alternates repeat the same id for other
 * locales.
 */
export class SitemapIdScanner {
  private tail = "";
  readonly ids = new Set<string>();
  matches = 0;

  push(text: string): void {
    const buffer = this.tail + text;
    let consumed = 0;
    for (const match of buffer.matchAll(PRODUCT_LOC)) {
      this.matches += 1;
      this.ids.add(match[1].toUpperCase());
      consumed = (match.index ?? 0) + match[0].length;
    }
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
    const blocked =
      response.status === 403 ||
      response.status === 429 ||
      response.status >= 500 ||
      (response.status >= 300 && response.status < 400);
    throw new FetchFailure(`http_${response.status}`, blocked);
  }
  return response;
}

function byteCap(limit: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > limit) {
        throw new FetchFailure("body_too_large", false);
      }
      controller.enqueue(chunk);
    },
  });
}

// workers-types declares these streams' writable sides as BufferSource; bytes are fine.
function gunzip(): TransformStream<Uint8Array, Uint8Array> {
  return new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
}
function decodeText(): TransformStream<Uint8Array, string> {
  return new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>;
}

async function readIndex(fetcher: Fetcher): Promise<string[]> {
  const response = await fetchOk(fetcher, XBOX_SITEMAP_INDEX);
  if (response.body === null) {
    throw new FetchFailure("empty_body", false);
  }
  const reader = response.body
    .pipeThrough(byteCap(MAX_INDEX_BYTES))
    .pipeThrough(decodeText())
    .getReader();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return parseSitemapIndex(text);
    }
    text += value;
  }
}

export async function scanSitemap(
  body: ReadableStream<Uint8Array>,
  scanner: SitemapIdScanner,
): Promise<void> {
  let transportFailed = false;
  let cancelled = false;
  const source = body.getReader();
  const watched = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await source.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        transportFailed = !cancelled;
        controller.error(error);
      }
    },
    cancel: (reason) => {
      cancelled = true;
      return source.cancel(reason);
    },
  });
  try {
    await scanStream(watched, scanner);
  } catch (error) {
    if (error instanceof FetchFailure) throw error;
    throw transportFailed
      ? new FetchFailure("body_read_error", true)
      : new FetchFailure("sitemap_unreadable", false);
  }
}

async function scanStream(
  body: ReadableStream<Uint8Array>,
  scanner: SitemapIdScanner,
): Promise<void> {
  const reader = body
    .pipeThrough(byteCap(MAX_SITEMAP_GZ_BYTES))
    .pipeThrough(gunzip())
    .pipeThrough(byteCap(MAX_SITEMAP_XML_BYTES))
    .pipeThrough(decodeText())
    .getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return;
    }
    scanner.push(value);
  }
}

export type XboxSeedOutcome =
  | { result: "done"; products: number; files: number }
  | { result: "skipped"; reason: string }
  | { result: "failed"; signal: string; products: number };

export async function seedXboxFromSitemaps(
  env: WorkerEnv,
  fetcher: Fetcher,
  now: () => number,
): Promise<XboxSeedOutcome> {
  const health = await getStoreHealth(env.DB, "xbox");
  if (isBackingOff(health, now())) {
    return { result: "skipped", reason: "store_backing_off" };
  }
  const scanner = new SitemapIdScanner();
  let files: string[] = [];
  const fail = (signal: string): XboxSeedOutcome => {
    console.warn({
      event: "price_seed_failed",
      store: "xbox",
      signal,
      found: scanner.ids.size,
      files: files.length,
    });
    return { result: "failed", signal, products: scanner.ids.size };
  };
  const shards: ProductManifest["sources"] = [];
  try {
    files = await readIndex(fetcher);
    for (const url of files) {
      const response = await fetchOk(fetcher, url);
      if (response.body === null) {
        throw new FetchFailure("empty_body", false);
      }
      const matchesBefore = scanner.matches;
      const idsBefore = scanner.ids.size;
      await scanSitemap(response.body, scanner);
      if (scanner.matches === matchesBefore) {
        return fail("empty_shard");
      }
      shards.push({ listing: url, pages: 1, added: scanner.ids.size - idsBefore });
    }
  } catch (error) {
    if (!(error instanceof FetchFailure)) {
      throw error;
    }
    if (error.blocked) {
      await recordBlock(env.DB, "xbox", `seed_${error.signal}`, now(), "direct", health);
    }
    return fail(error.signal);
  }
  if (scanner.ids.size < MIN_XBOX_PRODUCTS) {
    return fail("too_small");
  }

  const previous = await env.DATA.get(manifestKey("xbox"));
  const previousManifest =
    previous === null ? null : await previous.json<Partial<ProductManifest>>();
  const previousCount = Array.isArray(previousManifest?.productIds)
    ? previousManifest.productIds.length
    : 0;
  const previousShards = Array.isArray(previousManifest?.sources)
    ? previousManifest.sources
        .map((source) => source.listing)
        .filter((listing) => listing.startsWith(SITEMAP_SHARD_PREFIX))
    : [];
  if (previousShards.some((shard) => !files.includes(shard))) {
    return fail("shard_missing");
  }
  if (scanner.ids.size < previousCount * MIN_SHARE_OF_PREVIOUS) {
    return fail("shrunk");
  }
  const generatedAt = now();
  const manifest: ProductManifest = {
    store: "xbox",
    generatedAt,
    firstGeneratedAt:
      typeof previousManifest?.firstGeneratedAt === "number"
        ? previousManifest.firstGeneratedAt
        : generatedAt,
    productIds: [...scanner.ids].sort(),
    sources: shards,
  };
  const body = JSON.stringify(manifest);
  await env.DATA.put(`manifests/xbox/${utcDay(generatedAt)}.json`, body, {
    httpMetadata: { contentType: "application/json" },
  });
  await env.DATA.put(manifestKey("xbox"), body, {
    httpMetadata: { contentType: "application/json" },
  });
  console.log({
    event: "price_seed_done",
    store: "xbox",
    products: manifest.productIds.length,
    files: files.length,
  });
  return { result: "done", products: manifest.productIds.length, files: files.length };
}
