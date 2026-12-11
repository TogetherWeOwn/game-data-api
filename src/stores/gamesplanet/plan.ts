import type { PlanEntry, Region } from "../../prices/types";

export interface GamesplanetRegion extends Region {
  host: string;
  country: string;
}

export const GAMESPLANET_REGIONS: readonly GamesplanetRegion[] = [
  { code: "us", currency: "USD", host: "us", country: "US" },
  { code: "gb", currency: "GBP", host: "uk", country: "GB" },
  { code: "de", currency: "EUR", host: "de", country: "DE" },
  { code: "fr", currency: "EUR", host: "fr", country: "FR" },
];

export const GAMESPLANET_PRODUCT_ID = /^[0-9]{1,8}-[0-9]{1,4}$/;

export function gamesplanetRegion(region: Region): GamesplanetRegion {
  const found = GAMESPLANET_REGIONS.find((candidate) => candidate.code === region.code);
  if (found === undefined) throw new Error(`gamesplanet has no region ${region.code}`);
  return found;
}

/**
 * The feed lists the whole storefront (~8,700 products) and takes no paging parameters. Each sweep
 * reads it once per shard and writes only that shard's products, so one page's write stays a
 * single D1 batch of ~1,100 products under its own check row.
 */
export const GAMESPLANET_SHARDS = 8;

export function gamesplanetShardOf(productId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < productId.length; index += 1) {
    hash ^= productId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % GAMESPLANET_SHARDS;
}

export function gamesplanetFeedUrl(region: Region): string {
  return `https://${gamesplanetRegion(region).host}.gamesplanet.com/api/v1/products/feed.xml`;
}

export function gamesplanetShardEntry(region: Region, shard: number): PlanEntry {
  return { key: `gamesplanet:${region.code}:shard:${shard}`, url: gamesplanetFeedUrl(region) };
}

export function gamesplanetShardOfEntry(entry: PlanEntry): number | null {
  const shard = Number(/:shard:([0-9]+)$/.exec(entry.key)?.[1]);
  return Number.isInteger(shard) && shard >= 0 && shard < GAMESPLANET_SHARDS ? shard : null;
}

export function gamesplanetFeedEntry(region: Region): PlanEntry {
  return { key: `gamesplanet:${region.code}:feed`, url: gamesplanetFeedUrl(region) };
}

/** Any slug before `--<uid>` redirects to the product's own page, so a missing slug still links. */
export function gamesplanetProductUrl(
  productId: string,
  regionCode: string,
  slug?: string | null,
): string {
  const host = GAMESPLANET_REGIONS.find((candidate) => candidate.code === regionCode)?.host ?? "us";
  return `https://${host}.gamesplanet.com/game/${slug ?? "game"}--${productId}`;
}
