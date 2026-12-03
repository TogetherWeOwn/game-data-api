import type { PlanEntry, Region } from "../../prices/types";

export const TWOGAME_ORIGIN = "https://www.2game.com";

export interface TwoGameRegion extends Region {
  /** The storefront locale whose price shards carry this country's prices. */
  locale: string;
}

/** Same six countries as the other stores; each locale's shard scope was checked live 2026-12-03. */
export const TWOGAME_REGIONS: readonly TwoGameRegion[] = [
  { code: "us", currency: "USD", locale: "en-us" },
  { code: "gb", currency: "GBP", locale: "en-gb" },
  { code: "de", currency: "EUR", locale: "de-de" },
  { code: "jp", currency: "JPY", locale: "ja-jp" },
  { code: "br", currency: "BRL", locale: "pt-br" },
  { code: "ca", currency: "CAD", locale: "en-ca" },
];

/** The storefront splits its price book into this many shards by a hash of the parent id. */
export const TWOGAME_SHARDS = 64;

/** Parent ids seen live: `ztorm-<n>`, `vaultn-<sha256>` and bare UUIDs. */
export const TWOGAME_PRODUCT_ID = /^(?:ztorm-[0-9]{1,12}|vaultn-[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function twoGameRegion(region: Region): TwoGameRegion {
  const found = TWOGAME_REGIONS.find((candidate) => candidate.code === region.code);
  if (found === undefined) {
    throw new Error(`2game has no region ${region.code}`);
  }
  return found;
}

/** The storefront's own shard function: FNV-1a 32-bit of the parent id, mod 64. */
export function twoGameShardOf(parentId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < parentId.length; index += 1) {
    hash ^= parentId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % TWOGAME_SHARDS;
}

/** The current price-book release (content hash). One small read starts each region's sweep. */
export function twoGameManifestEntry(region: Region): PlanEntry {
  return { key: `2game:${region.code}:manifest`, url: `${TWOGAME_ORIGIN}/api/prices/current` };
}

/** Shard keys leave out the release so each shard keeps one check row across releases. */
export function twoGameShardEntry(region: Region, release: string, shard: number): PlanEntry {
  const { locale } = twoGameRegion(region);
  return { key: `2game:${region.code}:shard:${shard}`, url: `${TWOGAME_ORIGIN}/api/prices/${locale}/${release}/${shard}` };
}

/** The store's running-sale list (ids, titles and product paths); used for catalog titles. */
export function twoGameSaleEntry(region: Region, release: string): PlanEntry {
  const { locale } = twoGameRegion(region);
  return { key: `2game:${region.code}:sale`, url: `${TWOGAME_ORIGIN}/api/prices/${locale}/${release}/sale` };
}

/** The store answers a parent id path with a 308 to the product's slug page. */
export function twoGameProductUrl(productId: string, regionCode: string): string {
  const locale = TWOGAME_REGIONS.find((candidate) => candidate.code === regionCode)?.locale ?? "en-us";
  return `${TWOGAME_ORIGIN}/${locale}/product/${productId}`;
}
