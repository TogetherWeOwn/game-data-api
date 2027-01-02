import { isValidMinorAmount, readDecimalPrice } from "../../prices/money";
import type { ListingParse, PricedOffer, PlanEntry, Region } from "../../prices/types";
import { parseJson } from "../shared";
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
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

export interface TwoGameManifest {
  release: string;
  revision: number;
}

export function parseTwoGameManifest(body: string): TwoGameManifest | null {
  const manifest = object(parseJson(body));
  if (
    manifest?.status !== "ok" ||
    typeof manifest.release !== "string" ||
    !RELEASE.test(manifest.release)
  ) {
    return null;
  }
  return {
    release: manifest.release,
    revision: typeof manifest.revision === "number" ? manifest.revision : 0,
  };
}

export function twoGameShardPlan(region: Region, release: string): PlanEntry[] {
  return Array.from({ length: TWOGAME_SHARDS }, (_, shard) =>
    twoGameShardEntry(region, release, shard),
  );
}

export function shardOfUrl(url: string): { release: string; shard: number } | null {
  const match = /\/api\/prices\/[a-z]{2}-[a-z]{2}\/([a-f0-9]{64})\/(\d{1,2})$/.exec(
    new URL(url).pathname,
  );
  if (match === null || Number(match[2]) >= TWOGAME_SHARDS) {
    return null;
  }
  return { release: match[1], shard: Number(match[2]) };
}

export function replaceTwoGameShard(
  entry: PlanEntry,
  region: Region,
  body: string,
): PlanEntry | null {
  const previous = shardOfUrl(entry.url);
  const conflict = object(parseJson(body));
  if (
    previous === null ||
    conflict?.status !== "stale" ||
    typeof conflict.current !== "string" ||
    !RELEASE.test(conflict.current) ||
    conflict.current === previous.release
  )
    return null;
  return twoGameShardEntry(region, conflict.current, previous.shard);
}

interface Segment {
  from: number;
  until: number;
  priceMinor: number;
  initialMinor: number;
  unconfirmedZero: boolean;
}

function readSegment(value: unknown, currency: string): Segment | string {
  const segment = object(value);
  if (
    segment === null ||
    !Number.isSafeInteger(segment.from) ||
    !Number.isSafeInteger(segment.until)
  ) {
    return "segment without a time window";
  }
  if ((segment.from as number) >= (segment.until as number)) {
    return "segment with an empty time window";
  }
  const price = readDecimalPrice(segment.price, currency);
  if (price.kind === "missing" || price.kind === "unreadable") {
    return `unreadable price ${JSON.stringify(segment.price)}`;
  }
  const compareAt = readDecimalPrice(segment.compareAt, currency);
  if (
    compareAt.kind === "unreadable" ||
    (compareAt.kind === "reported" && !isValidMinorAmount(compareAt.value))
  ) {
    return `unreadable compare-at price ${JSON.stringify(segment.compareAt)}`;
  }
  const initialMinor = compareAt.kind === "missing" ? price.value : compareAt.value;
  // The price book states its discount as decimal text in `off`.
  const fullDiscount = typeof segment.off === "string" && /^100(?:\.0+)?$/.test(segment.off);
  return {
    from: segment.from as number,
    until: segment.until as number,
    priceMinor: price.value,
    initialMinor,
    unconfirmedZero: price.value === 0 && (initialMinor === 0 || !fullDiscount),
  };
}

interface Current {
  childId: string;
  finalMinor: number;
  initialMinor: number;
  saleEndsAt: number | null | undefined;
}

function currentOfChoice(
  value: unknown,
  currency: string,
  nowSec: number,
  horizonSec: number,
): Current | string | null {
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
  const { initialMinor } = current;
  if (initialMinor < current.priceMinor) {
    return `compare-at ${initialMinor} below price ${current.priceMinor}`;
  }
  if (current.unconfirmedZero) {
    return "unconfirmed_free_price";
  }
  let saleEndsAt: number | null | undefined = null;
  if (initialMinor > current.priceMinor) {
    let last = at;
    while (
      last + 1 < segments.length &&
      segments[last + 1].from === segments[last].until &&
      segments[last + 1].priceMinor === current.priceMinor &&
      segments[last + 1].initialMinor === initialMinor &&
      !segments[last + 1].unconfirmedZero
    ) {
      last += 1;
    }
    const until = segments[last].until;
    // A giveaway needs fresh confirmation when the book expires.
    if (current.priceMinor === 0) saleEndsAt = Math.min(until, horizonSec) * 1000;
    else saleEndsAt = until >= horizonSec ? undefined : until * 1000;
  }
  return { childId: choice.childId, finalMinor: current.priceMinor, initialMinor, saleEndsAt };
}

/** Storage reserves 100% off for giveaways. */
function discountPercent(initialMinor: number, finalMinor: number): number {
  return finalMinor === 0
    ? 100
    : Math.min(99, Math.round(((initialMinor - finalMinor) * 100) / initialMinor));
}

function cheaper(a: Current, b: Current): boolean {
  return a.finalMinor !== b.finalMinor ? a.finalMinor < b.finalMinor : a.childId < b.childId;
}

function parseParent(
  productId: string,
  value: unknown,
  region: Region,
  nowSec: number,
  horizonSec: number,
): PricedOffer | { productId: string; status: "unavailable" } | string {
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

export function parseTwoGameShard(
  body: string,
  region: Region,
  entry: PlanEntry,
  fetchedAtMs: number,
): ListingParse {
  const where = shardOfUrl(entry.url);
  const page = object(parseJson(body));
  const prices = object(page?.prices);
  const scope = object(prices?.scope);
  const release = object(prices?.release);
  const failure = (reason: string): ListingParse => ({
    offers: [],
    rejected: [{ productId: entry.key, reason }],
  });
  if (where === null) {
    return failure("not a shard url");
  }
  if (
    page === null ||
    prices === null ||
    prices.status !== "ok" ||
    page.release !== where.release ||
    release?.manifestSha256 !== where.release
  ) {
    return failure("shard is not the requested release");
  }
  const nowSec = Math.floor(fetchedAtMs / 1000);
  const { generatedAt, horizonUntil } = release;
  if (!Number.isSafeInteger(generatedAt) || !Number.isSafeInteger(horizonUntil)) {
    return failure("shard without a validity window");
  }
  if (nowSec < (generatedAt as number) || nowSec >= (horizonUntil as number)) {
    return failure("shard read outside its validity window");
  }
  if (scope?.currency !== region.currency || scope?.store !== region.code.toUpperCase()) {
    return failure(
      `shard scope ${JSON.stringify(scope?.store)}/${JSON.stringify(scope?.currency)}`,
    );
  }
  const parents = object(prices.parents);
  if (parents === null) {
    return failure("shard without parents");
  }
  const result: ListingParse = {
    offers: [],
    rejected: [],
    twoGameRelease: {
      shard: where.shard,
      manifest: where.release,
      generatedAt: generatedAt as number,
      revision: Number.isSafeInteger(release.revision) ? (release.revision as number) : 0,
    },
  };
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
  path: string;
}

export function parseTwoGameSaleList(body: string): TwoGameListedProduct[] {
  const page = object(parseJson(body));
  if (page?.status !== "ok" || !Array.isArray(page.items)) {
    return [];
  }
  const products: TwoGameListedProduct[] = [];
  for (const raw of page.items) {
    const item = object(raw);
    if (
      typeof item?.id === "string" &&
      TWOGAME_PRODUCT_ID.test(item.id) &&
      typeof item.title === "string" &&
      item.title.trim() !== "" &&
      typeof item.href === "string" &&
      /^\/[a-z]{2}-[a-z]{2}\/product\/[a-z0-9-]+$/.test(item.href)
    ) {
      products.push({ productId: item.id, title: item.title.trim(), path: item.href });
    }
  }
  return products;
}

export function twoGameSlugFromLocation(location: string | null): string | null {
  if (location === null) {
    return null;
  }
  const match =
    /^(?:https:\/\/www\.2game\.com)?\/[a-z]{2}-[a-z]{2}\/product\/([a-z0-9-]{1,200})$/.exec(
      location,
    );
  return match?.[1] ?? null;
}

/**
 * Other endings (`-key`, `-key-<n>`) can be part of the title or a de-duplicator, so they give no
 * hint.
 */
export function twoGameTitleSlug(slug: string): string | null {
  const match = /^([a-z0-9][a-z0-9-]*)-steam-key$/.exec(slug);
  return match?.[1] ?? null;
}
