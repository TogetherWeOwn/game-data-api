import type { PlanEntry, Region } from "../../prices/types";

/**
 * Nuuvem's catalog pages render 20 product cards each, with exact prices in minor units and the
 * sale end. Fastly blocks datacenter readers, so pages are read on the home line. The store's
 * robots.txt allows only pages 1–30 of any listing, so a full sweep partitions the catalog by
 * publisher (every product has one): the catalog's page 1 lists every publisher, each publisher's
 * page 1 reports its last page, and a publisher past 30 pages is split by platform.
 *
 * Publisher reads are chained, CHAINS at a time, so the ingest hands out tickets as the collector
 * gets to them instead of ~640 at once that would outlive their 30-minute life. A publisher's chain
 * is fixed by its slug (chainOf), and each publisher's page 1 asks for the next slug of its chain
 * in its own filter list (nextInChain): a publisher added or removed mid-sweep moves no other
 * publisher to another chain, so no chain skips or repeats one.
 */
export const NUUVEM_REGIONS: readonly Region[] = [
  { code: "br", currency: "BRL" },
  { code: "us", currency: "USD" },
];

const LOCALES: Readonly<Record<string, string>> = { br: "br-en", us: "us-en" };

/** robots.txt: `Allow` only for pages 1–30 of a listing. */
export const MAX_PAGES = 30;
export const CHAINS = 6;
/** The chain a publisher belongs to: a fixed hash of its slug. */
export function chainOf(slug: string): number {
  let hash = 0;
  for (let index = 0; index < slug.length; index += 1) hash = (hash * 31 + slug.charCodeAt(index)) >>> 0;
  return hash % CHAINS;
}

/** The first publisher of each chain, in slug order. */
export function chainStarts(all: readonly string[]): string[] {
  const starts = new Map<number, string>();
  for (const slug of [...all].sort()) if (!starts.has(chainOf(slug))) starts.set(chainOf(slug), slug);
  return [...starts.values()];
}

/** The publisher after `slug` in its chain, in slug order; null at the chain's end. */
export function nextInChain(all: readonly string[], slug: string): string | null {
  const chain = chainOf(slug);
  let next: string | null = null;
  for (const other of all) if (chainOf(other) === chain && other > slug && (next === null || other < next)) next = other;
  return next;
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
  | { kind: "index" }
  | { kind: "promo" }
  | { kind: "publisher"; publisher: string; platform?: Platform };

function listingPath(listing: Listing): string {
  if (listing.kind === "index") return "catalog";
  if (listing.kind === "promo") return "catalog/price/promo";
  // Filters appear in the store's own URLs in name order: platforms before publishers.
  return listing.platform ? `catalog/platforms/${listing.platform}/publishers/${listing.publisher}` : `catalog/publishers/${listing.publisher}`;
}

function listingKey(listing: Listing): string {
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
  const match = /^nuuvem:([a-z]{2}):(full|hot):(index|promo|pub:([a-z0-9-]{1,200})(?::([a-z]+))?):p([1-9][0-9]?)$/.exec(key);
  if (match === null) throw new Error(`not a nuuvem listing key: ${key}`);
  const [, region, sweep, kind, publisher, platform, page] = match;
  let listing: Listing;
  if (kind === "index" || kind === "promo") listing = { kind };
  else if (platform === undefined) listing = { kind: "publisher", publisher };
  else if (isPlatform(platform)) listing = { kind: "publisher", publisher, platform };
  else throw new Error(`not a nuuvem platform: ${platform}`);
  return { region, sweep: sweep as SweepKind, listing, page: Number(page) };
}
