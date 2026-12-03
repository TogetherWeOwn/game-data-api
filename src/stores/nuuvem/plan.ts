import type { PlanEntry, Region } from "../../prices/types";

/**
 * Nuuvem's catalog pages render 20 product cards each, with exact prices in minor units and the
 * sale end. Fastly blocks datacenter readers, so pages are read on the home line. The store's
 * robots.txt allows only pages 1–30 of any listing, so a full sweep partitions the catalog by
 * publisher (every product has one): the catalog's page 1 lists every publisher, each publisher's
 * page 1 reports its last page, and a publisher past 30 pages is split by platform.
 *
 * Publisher reads are batched so the ingest hands out tickets as the collector gets to them,
 * instead of ~640 at once that would outlive their 30-minute life. The catalog's page 1 is read
 * once per batch (`index:b<k>`): each read lists the publishers of batch k from the catalog's own
 * filter and asks for the next batch of its chain (ROOTS chains, each started by the sweep). A publisher's batch is a fixed hash of its slug, so a publisher
 * added or removed mid-sweep moves no other, and a lost publisher read loses only that publisher.
 */
export const NUUVEM_REGIONS: readonly Region[] = [
  { code: "br", currency: "BRL" },
  { code: "us", currency: "USD" },
];

const LOCALES: Readonly<Record<string, string>> = { br: "br-en", us: "us-en" };

/** robots.txt: `Allow` only for pages 1–30 of a listing. */
export const MAX_PAGES = 30;
/** ~20 publishers a batch: a batch's reads finish well inside a ticket's life. */
export const BATCHES = 32;
/**
 * Independent batch chains, each started by the sweep itself (a sweep start is handed out again
 * until it is used), so one lost catalog read loses at most the rest of its own chain.
 */
export const ROOTS = 4;
const CHAIN_LENGTH = BATCHES / ROOTS;

/** The full sweep's starts: the first catalog batch of each chain. */
export function rootBatches(): number[] {
  return Array.from({ length: ROOTS }, (_, index) => index * CHAIN_LENGTH);
}

/** The batch after `batch` in its chain, or null at the chain's end. */
export function nextBatch(batch: number): number | null {
  return (batch + 1) % CHAIN_LENGTH === 0 ? null : batch + 1;
}

/** The batch a publisher belongs to: a fixed hash of its slug. */
export function batchOf(slug: string): number {
  let hash = 0;
  for (let index = 0; index < slug.length; index += 1) hash = (hash * 31 + slug.charCodeAt(index)) >>> 0;
  return hash % BATCHES;
}

export const PLATFORMS = ["pc", "xbox", "playstation", "nintendo", "mobile"] as const;
export type Platform = (typeof PLATFORMS)[number];
const isPlatform = (value: string): value is Platform => (PLATFORMS as readonly string[]).includes(value);

export type SweepKind = "full" | "hot";

/** The store's 24-hex product id. */
export const NUUVEM_PRODUCT_ID = /^[0-9a-f]{24}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,198}[a-z0-9])?$/;
export const isSlug = (value: string) => SLUG.test(value);

export function locale(region: Region | string): string {
  const code = typeof region === "string" ? region : region.code;
  const value = LOCALES[code];
  if (value === undefined) throw new Error(`not a nuuvem region: ${code}`);
  return value;
}

/** A product page; bundles keep their own path (`bundle/<slug>` as the stored slug). */
export function nuuvemProductUrl(region: string, slug?: string | null): string {
  const base = `https://www.nuuvem.com/${locale(region)}`;
  if (!slug) return `${base}/catalog`;
  return slug.startsWith("bundle/") ? `${base}/${slug}` : `${base}/item/${slug}`;
}

/** One listing: the whole catalog, the on-sale listing, a publisher, or a publisher on one platform. */
export type Listing =
  | { kind: "index"; batch?: number }
  | { kind: "promo" }
  | { kind: "publisher"; publisher: string; platform?: Platform };

function listingPath(listing: Listing): string {
  if (listing.kind === "index") return "catalog";
  if (listing.kind === "promo") return "catalog/price/promo";
  // Filters appear in the store's own URLs in name order: platforms before publishers.
  return listing.platform ? `catalog/platforms/${listing.platform}/publishers/${listing.publisher}` : `catalog/publishers/${listing.publisher}`;
}

function listingKey(listing: Listing): string {
  if (listing.kind === "index") return listing.batch ? `index:b${listing.batch}` : "index";
  if (listing.kind !== "publisher") return listing.kind;
  return listing.platform ? `pub:${listing.publisher}:${listing.platform}` : `pub:${listing.publisher}`;
}

export function listingEntry(region: Region, sweep: SweepKind, listing: Listing, page: number): PlanEntry {
  const path = listingPath(listing);
  return {
    key: `nuuvem:${region.code}:${sweep}:${listingKey(listing)}:p${page}`,
    url: `https://www.nuuvem.com/${locale(region)}/${path}${page > 1 ? `/page/${page}` : ""}`,
  };
}

/** Parses `nuuvem:<region>:<sweep>:<listing>:p<page>`. */
export function entryKind(key: string): { region: string; sweep: SweepKind; listing: Listing; page: number } {
  const match = /^nuuvem:([a-z]{2}):(full|hot):(index(?::b([1-9][0-9]?))?|promo|pub:([a-z0-9-]{1,200})(?::([a-z]+))?):p([1-9][0-9]?)$/.exec(key);
  if (match === null) throw new Error(`not a nuuvem listing key: ${key}`);
  const [, region, sweep, kind, batch, publisher, platform, page] = match;
  let listing: Listing;
  if (kind === "promo") listing = { kind };
  else if (kind.startsWith("index")) {
    if (batch !== undefined && Number(batch) >= BATCHES) throw new Error(`not a nuuvem listing key: ${key}`);
    listing = batch === undefined ? { kind: "index" } : { kind: "index", batch: Number(batch) };
  }
  else if (platform === undefined) listing = { kind: "publisher", publisher };
  else if (isPlatform(platform)) listing = { kind: "publisher", publisher, platform };
  else throw new Error(`not a nuuvem platform: ${platform}`);
  return { region, sweep: sweep as SweepKind, listing, page: Number(page) };
}
