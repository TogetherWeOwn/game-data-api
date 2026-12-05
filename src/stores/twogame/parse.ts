import { decimalTextToMinor } from "../../prices/money";
import type { Offer, ParseResult, PlanEntry, Region } from "../../prices/types";
import { TWOGAME_PRODUCT_ID, TWOGAME_SHARDS, twoGameShardEntry, twoGameShardOf } from "./plan";

/*
 * 2Game's storefront reads prices from its own content-addressed price book:
 *   GET /api/prices/current                      → { status, release, revision, horizonUntil, ... }
 *   GET /api/prices/<locale>/<release>/<0..63>   → one shard of every product's price timeline
 *   GET /api/prices/<locale>/<release>/sale      → the running-sale list with titles and paths
 * A shard lists each parent product with one or more purchasable choices; each choice carries
 * time segments ({ from, until } in epoch seconds) with the price for that window, so a sale's
 * end and the price after it are both in the data.
 */

const RELEASE = /^[a-f0-9]{64}$/;

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export interface TwoGameManifest {
  release: string;
  revision: number;
}

export function parseTwoGameManifest(body: string): TwoGameManifest | null {
  const manifest = object(parseJson(body));
  if (manifest?.status !== "ok" || typeof manifest.release !== "string" || !RELEASE.test(manifest.release)) {
    return null;
  }
  return { release: manifest.release, revision: typeof manifest.revision === "number" ? manifest.revision : 0 };
}

/** The shard plan for one region of the release the manifest names. */
export function twoGameShardPlan(region: Region, release: string): PlanEntry[] {
  return Array.from({ length: TWOGAME_SHARDS }, (_, shard) => twoGameShardEntry(region, release, shard));
}

/** `/api/prices/<locale>/<release>/<shard>` → release and shard number. */
export function shardOfUrl(url: string): { release: string; shard: number } | null {
  const match = /\/api\/prices\/[a-z]{2}-[a-z]{2}\/([a-f0-9]{64})\/(\d{1,2})$/.exec(new URL(url).pathname);
  if (match === null || Number(match[2]) >= TWOGAME_SHARDS) {
    return null;
  }
  return { release: match[1], shard: Number(match[2]) };
}

export function replaceTwoGameShard(entry: PlanEntry, region: Region, body: string): PlanEntry | null {
  const previous = shardOfUrl(entry.url);
  const conflict = object(parseJson(body));
  if (previous === null || conflict?.status !== "stale" || typeof conflict.current !== "string"
    || !RELEASE.test(conflict.current) || conflict.current === previous.release) return null;
  return twoGameShardEntry(region, conflict.current, previous.shard);
}

interface Segment {
  from: number;
  until: number;
  priceMinor: number;
  compareAtMinor: number | null;
}

function readSegment(value: unknown, currency: string): Segment | string {
  const segment = object(value);
  if (segment === null || !Number.isSafeInteger(segment.from) || !Number.isSafeInteger(segment.until)) {
    return "segment without a time window";
  }
  if ((segment.from as number) >= (segment.until as number)) {
    return "segment with an empty time window";
  }
  const priceMinor = typeof segment.price === "string" ? decimalTextToMinor(segment.price, currency) : null;
  if (priceMinor === null) {
    return `unreadable price ${JSON.stringify(segment.price)}`;
  }
  let compareAtMinor: number | null = null;
  if (segment.compareAt !== null && segment.compareAt !== undefined) {
    compareAtMinor = typeof segment.compareAt === "string" ? decimalTextToMinor(segment.compareAt, currency) : null;
    if (compareAtMinor === null) {
      return `unreadable compare-at price ${JSON.stringify(segment.compareAt)}`;
    }
  }
  return { from: segment.from as number, until: segment.until as number, priceMinor, compareAtMinor };
}

interface Current {
  /** The store's id for the purchasable choice; breaks ties between equally cheap choices. */
  childId: string;
  finalMinor: number;
  initialMinor: number;
  /** epoch ms; null = no discount; undefined = discounted past the book's horizon (end not known). */
  saleEndsAt: number | null | undefined;
}

/** The choice's price in force at `nowSec` (null when no window covers it), or why it is unreadable. */
function currentOfChoice(value: unknown, currency: string, nowSec: number, horizonSec: number): Current | string | null {
  const choice = object(value);
  if (choice === null || typeof choice.childId !== "string" || !Array.isArray(choice.segments)) {
    return "choice without an id or segments";
  }
  const segments: Segment[] = [];
  for (const raw of choice.segments) {
    const segment = readSegment(raw, currency);
    if (typeof segment === "string") {
      return segment;
    }
    segments.push(segment);
  }
  segments.sort((a, b) => a.from - b.from);
  for (let index = 1; index < segments.length; index += 1) {
    if (segments[index].from < segments[index - 1].until) {
      return "overlapping price windows";
    }
  }
  const at = segments.findIndex((segment) => segment.from <= nowSec && nowSec < segment.until);
  if (at === -1) {
    return null;
  }
  const current = segments[at];
  const initialMinor = current.compareAtMinor ?? current.priceMinor;
  if (initialMinor < current.priceMinor) {
    return `compare-at ${initialMinor} below price ${current.priceMinor}`;
  }
  let saleEndsAt: number | null | undefined = null;
  if (initialMinor > current.priceMinor) {
    // The sale runs through every following window that touches it with the same prices.
    let last = at;
    while (
      last + 1 < segments.length &&
      segments[last + 1].from === segments[last].until &&
      segments[last + 1].priceMinor === current.priceMinor &&
      (segments[last + 1].compareAtMinor ?? segments[last + 1].priceMinor) === initialMinor
    ) {
      last += 1;
    }
    // A run cut off by the book's horizon has not told us its end yet.
    saleEndsAt = segments[last].until >= horizonSec ? undefined : segments[last].until * 1000;
  }
  return { childId: choice.childId, finalMinor: current.priceMinor, initialMinor, saleEndsAt };
}

function discountPercent(initialMinor: number, finalMinor: number): number {
  return initialMinor === 0 ? 0 : Math.round(((initialMinor - finalMinor) * 100) / initialMinor);
}

function cheaper(a: Current, b: Current): boolean {
  return a.finalMinor !== b.finalMinor ? a.finalMinor < b.finalMinor : a.childId < b.childId;
}

function parseParent(productId: string, value: unknown, region: Region, nowSec: number, horizonSec: number): Offer | string {
  const parent = object(value);
  if (parent === null || parent.parentId !== productId) {
    return "entry does not name its own parent id";
  }
  if (parent.status === "none" || parent.status === "unavailable") {
    return { productId, status: "unavailable" };
  }
  if (parent.status !== "priced" || !Array.isArray(parent.choices) || parent.choices.length === 0) {
    return `unknown status ${JSON.stringify(parent.status)}`;
  }
  // Several choices are the same game for different platforms or regions; the store's cards show
  // the lowest ("From $x"), and so do we. Equal prices fall to the lowest choice id, so the
  // choice order in the response never changes what we write.
  let best: Current | null = null;
  for (const choice of parent.choices) {
    const current = currentOfChoice(choice, region.currency, nowSec, horizonSec);
    if (typeof current === "string") {
      return current;
    }
    if (current !== null && (best === null || cheaper(current, best))) {
      best = current;
    }
  }
  if (best === null) {
    return "no price segment covers now";
  }
  if (best.initialMinor === 0) {
    return { productId, status: "no_price" };
  }
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: best.initialMinor,
    finalMinor: best.finalMinor,
    discountPercent: discountPercent(best.initialMinor, best.finalMinor),
    saleEndsAt: best.saleEndsAt,
  };
}

/** One shard of the price book, priced at `fetchedAtMs` (when the response was read). */
export function parseTwoGameShard(body: string, region: Region, entry: PlanEntry, fetchedAtMs: number): ParseResult {
  const where = shardOfUrl(entry.url);
  const page = object(parseJson(body));
  const prices = object(page?.prices);
  const scope = object(prices?.scope);
  const release = object(prices?.release);
  const failure = (reason: string): ParseResult => ({ offers: [], rejected: [{ productId: entry.key, reason }] });
  if (where === null) {
    return failure("not a shard url");
  }
  if (
    page === null || prices === null || prices.status !== "ok" ||
    page.release !== where.release || release?.manifestSha256 !== where.release
  ) {
    return failure("shard is not the requested release");
  }
  const nowSec = Math.floor(fetchedAtMs / 1000);
  const { generatedAt, horizonUntil } = release;
  if (!Number.isSafeInteger(generatedAt) || !Number.isSafeInteger(horizonUntil)) {
    return failure("shard without a validity window");
  }
  // Outside its window the book says nothing about now, not even which products are unsold.
  if (nowSec < (generatedAt as number) || nowSec >= (horizonUntil as number)) {
    return failure("shard read outside its validity window");
  }
  if (scope?.currency !== region.currency || scope?.store !== region.code.toUpperCase()) {
    return failure(`shard scope ${JSON.stringify(scope?.store)}/${JSON.stringify(scope?.currency)}`);
  }
  const parents = object(prices.parents);
  if (parents === null) {
    return failure("shard without parents");
  }
  const result: ParseResult = { offers: [], rejected: [] };
  for (const [productId, value] of Object.entries(parents)) {
    if (!TWOGAME_PRODUCT_ID.test(productId) || twoGameShardOf(productId) !== where.shard) {
      result.rejected.push({ productId, reason: "id does not belong in this shard" });
      continue;
    }
    const offer = parseParent(productId, value, region, nowSec, horizonUntil as number);
    if (typeof offer === "string") {
      result.rejected.push({ productId, reason: offer });
    } else {
      result.offers.push(offer);
    }
  }
  return result;
}

export interface TwoGameListedProduct {
  productId: string;
  title: string;
  /** The product's slug path on the store, e.g. `/en-us/product/absolum-steam-key`. */
  path: string;
}

/** The running-sale list: ids with their titles and paths, for catalog matching. */
export function parseTwoGameSaleList(body: string): TwoGameListedProduct[] {
  const page = object(parseJson(body));
  if (page?.status !== "ok" || !Array.isArray(page.items)) {
    return [];
  }
  const products: TwoGameListedProduct[] = [];
  for (const raw of page.items) {
    const item = object(raw);
    if (
      typeof item?.id === "string" && TWOGAME_PRODUCT_ID.test(item.id) &&
      typeof item.title === "string" && item.title.trim() !== "" &&
      typeof item.href === "string" && /^\/[a-z]{2}-[a-z]{2}\/product\/[a-z0-9-]+$/.test(item.href)
    ) {
      products.push({ productId: item.id, title: item.title.trim(), path: item.href });
    }
  }
  return products;
}

/** The slug a parent-id URL redirects to (`Location` of the store's 308), or null. */
export function twoGameSlugFromLocation(location: string | null): string | null {
  if (location === null) {
    return null;
  }
  const match = /^(?:https:\/\/www\.2game\.com)?\/[a-z]{2}-[a-z]{2}\/product\/([a-z0-9-]{1,200})$/.exec(location);
  return match?.[1] ?? null;
}

/**
 * A title hint from a redirect slug, used only when no real title is known: the slug minus the
 * storefront's `-steam-key` suffix (4,865 of 4,983 en-us sitemap products, 2026-12-03). Other
 * endings (`-key`, `-key-<n>`) can be part of the title or a de-duplicator, so they give no hint.
 */
export function twoGameTitleSlug(slug: string): string | null {
  const match = /^([a-z0-9][a-z0-9-]*)-steam-key$/.exec(slug);
  return match?.[1] ?? null;
}
