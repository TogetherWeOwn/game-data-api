import type { PlanEntry, Region } from "../../prices/types";

/**
 * Measured live 2026-12-02 from this server:
 *
 * - One query shows at most 10,000 results (`currentlyShownProductCount`), and the whole catalog is
 *   ~13.3k, so a full sweep is split by productType: game ~6.7k, dlc ~4.8k, pack ~1.9k.
 */
export const GOG_CATALOG_URL = "https://catalog.gog.com/v1/catalog";
export const GOG_PAGE_SIZE = 100;
export const GOG_QUERY_RESULT_CAP = 10_000;
export const GOG_PARTITIONS = ["game", "dlc", "pack"] as const;
export type GogPartition = (typeof GOG_PARTITIONS)[number];

/** GOG has no JPY, so Japan is priced in USD. */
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

export function gogListingPlan(region: Region): PlanEntry[] {
  return GOG_PARTITIONS.map((partition) => ({
    key: gogListingKey(region, partition, 1),
    url: gogListingUrl(region, partition, 1),
  }));
}

export function gogFollowUpPages(
  region: Region,
  partition: GogPartition,
  total: number,
): PlanEntry[] {
  if (total > GOG_QUERY_RESULT_CAP) {
    throw new Error(
      `gog ${partition} has ${total} products, over the ${GOG_QUERY_RESULT_CAP} query cap`,
    );
  }
  const pages = Math.ceil(total / GOG_PAGE_SIZE);
  const entries: PlanEntry[] = [];
  for (let page = 2; page <= pages; page++) {
    entries.push({
      key: gogListingKey(region, partition, page),
      url: gogListingUrl(region, partition, page),
    });
  }
  return entries;
}

export function gogRequestsPerSweep(totals: Readonly<Record<GogPartition, number>>): number {
  return GOG_PARTITIONS.reduce(
    (sum, p) => sum + Math.max(1, Math.ceil(totals[p] / GOG_PAGE_SIZE)),
    0,
  );
}

/**
 * Prices come back as integer minor units ("249 USD"), and a country may return several currencies.
 */
export function gogPricesUrl(region: Region, productIds: readonly string[]): string {
  return `https://api.gog.com/products/prices?countryCode=${region.code.toUpperCase()}&ids=${productIds.join(",")}`;
}
