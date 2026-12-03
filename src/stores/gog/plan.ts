import type { PlanEntry, Region } from "../../prices/types";

/**
 * GOG's public catalog JSON (the listing the gog.com store page itself calls).
 *
 * Measured live 2026-12-02 from this server:
 * - `limit` up to ~140 is accepted (145 gets HTTP 400); we use 100.
 * - One query shows at most 10,000 results (`currentlyShownProductCount`), and the whole
 *   catalog is ~13.3k, so a full sweep is split by productType: game ~6.7k, dlc ~4.8k, pack ~1.9k.
 *   `extras` is always empty.
 * - `countryCode` filters availability and `currencyCode` picks the price currency; JPY is not
 *   supported (JP lists in USD) and an unsupported currency returns `price: null` everywhere.
 * - No rate limiting seen: a 67-page sweep at concurrency 8 returned 67×200 in 6 s.
 * - No ETag (`cache-control: no-cache, private`); change detection is by offer hash.
 */
export const GOG_CATALOG_URL = "https://catalog.gog.com/v1/catalog";
export const GOG_PAGE_SIZE = 100;
/** The most results one query can show; a partition must stay under this. */
export const GOG_QUERY_RESULT_CAP = 10_000;
export const GOG_PARTITIONS = ["game", "dlc", "pack"] as const;
export type GogPartition = (typeof GOG_PARTITIONS)[number];

/** The same set of regions as the Steam adapter. GOG has no JPY, so Japan is priced in USD. */
export const GOG_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "jp", currency: "USD" },
  { code: "br", currency: "BRL" },
  { code: "ca", currency: "CAD" },
];

export function gogListingUrl(region: Region, partition: GogPartition, page: number): string {
  const params = new URLSearchParams({
    limit: String(GOG_PAGE_SIZE),
    // A stable order so pages do not reshuffle mid-sweep the way `trending` can.
    order: "asc:title",
    productType: `in:${partition}`,
    page: String(page),
    countryCode: region.code.toUpperCase(),
    currencyCode: region.currency,
    locale: "en-US",
  });
  return `${GOG_CATALOG_URL}?${params}`;
}

export function gogListingKey(region: Region, partition: GogPartition, page: number): string {
  return `gog:${region.code}:${partition}:${page}`;
}

/** Page 1 of every partition. The remaining pages come from `gogFollowUpPages` once page 1 reports its total. */
export function gogListingPlan(region: Region): PlanEntry[] {
  return GOG_PARTITIONS.map((partition) => ({
    key: gogListingKey(region, partition, 1),
    url: gogListingUrl(region, partition, 1),
  }));
}

/** Pages 2..N of a partition, given the `productCount` page 1 reported. */
export function gogFollowUpPages(region: Region, partition: GogPartition, total: number): PlanEntry[] {
  if (total > GOG_QUERY_RESULT_CAP) {
    // The tail would be silently invisible; fail loudly so the partition gets split.
    throw new Error(`gog ${partition} has ${total} products, over the ${GOG_QUERY_RESULT_CAP} query cap`);
  }
  const pages = Math.ceil(total / GOG_PAGE_SIZE);
  const entries: PlanEntry[] = [];
  for (let page = 2; page <= pages; page++) {
    entries.push({ key: gogListingKey(region, partition, page), url: gogListingUrl(region, partition, page) });
  }
  return entries;
}

/** Listing requests for one full sweep of one region, given per-partition totals. */
export function gogRequestsPerSweep(totals: Readonly<Record<GogPartition, number>>): number {
  return GOG_PARTITIONS.reduce((sum, p) => sum + Math.max(1, Math.ceil(totals[p] / GOG_PAGE_SIZE)), 0);
}

/**
 * GOG's own batch price endpoint, used by the canary to cross-check listing prices against a second
 * official source. 100 ids per request were accepted live. Prices come back as integer minor
 * units ("249 USD"), and a country may return several currencies.
 */
export function gogPricesUrl(region: Region, productIds: readonly string[]): string {
  return `https://api.gog.com/products/prices?countryCode=${region.code.toUpperCase()}&ids=${productIds.join(",")}`;
}
