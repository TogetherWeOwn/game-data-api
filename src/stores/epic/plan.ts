import type { PlanEntry, Region } from "../../prices/types";

/**
 * Epic Games Store's public catalog search (the GraphQL `searchStore` query the store site uses),
 * sent as an Apollo GET so `page-read` can fetch it.
 *
 * Measured live 2026-12-02:
 * - From this server's address, store.epicgames.com/graphql and /sitemap.xml return a Cloudflare
 *   managed challenge (HTTP 403). graphql.epicgames.com returns 404 "Gone". Through the owner home
 *   line (`page-read --tier home`) the same GET returns JSON in ~4–9 s. Epic is therefore a
 *   collector job (home line → signed ingest), never a Worker fetch.
 * - `count` is capped at 40 whatever is asked.
 * - Combining all categories in one query times out server-side ("timeout of 2000ms exceeded") at
 *   deep offsets, so a sweep pages one category partition at a time. Each stays under 10k:
 *   games/edition 8,558 (base games + editions), addons 6,542, bundles/editors/software 167.
 * - `onSale: true` narrows the sweep to running discounts (211 offers US), for HOT refreshes.
 * - Prices are integer minor units with `currencyInfo.decimals` (JPY 0), and each discount carries
 *   its own `appliedRules[].endDate`.
 */
export const EPIC_GRAPHQL_URL = "https://store.epicgames.com/graphql";
export const EPIC_PAGE_SIZE = 40;
export const EPIC_PARTITIONS = {
  editions: "games/edition",
  addons: "addons",
  other: "bundles/games|editors|software/edition/base",
} as const;
export type EpicPartition = keyof typeof EPIC_PARTITIONS;

export const EPIC_REGIONS: readonly Region[] = [
  { code: "us", currency: "USD" },
  { code: "gb", currency: "GBP" },
  { code: "de", currency: "EUR" },
  { code: "jp", currency: "JPY" },
  { code: "br", currency: "BRL" },
  { code: "ca", currency: "CAD" },
];

/** The listing query. `offerMappings` is left out: it 404s for some offers and poisons the response. */
export const EPIC_SEARCH_QUERY =
  "query searchStoreQuery($country:String!,$locale:String,$count:Int,$start:Int,$category:String,$sortBy:String,$sortDir:String,$onSale:Boolean)" +
  "{Catalog{searchStore(country:$country,locale:$locale,count:$count,start:$start,category:$category,sortBy:$sortBy,sortDir:$sortDir,onSale:$onSale)" +
  "{paging{count total} elements{id namespace title offerType effectiveDate expiryDate productSlug urlSlug" +
  ' catalogNs{mappings(pageType:"productHome"){pageSlug pageType}} items{id namespace}' +
  " price(country:$country){totalPrice{discountPrice originalPrice voucherDiscount discount currencyCode currencyInfo{decimals}" +
  " fmtPrice(locale:$locale){originalPrice discountPrice intermediatePrice}} lineOffers{appliedRules{id endDate discountSetting{discountType}}}}}}}}";

export type EpicSweep = "full" | "on_sale";

export function epicSearchUrl(region: Region, partition: EpicPartition, start: number, sweep: EpicSweep): string {
  const variables: Record<string, unknown> = {
    country: region.code.toUpperCase(),
    locale: "en-US",
    count: EPIC_PAGE_SIZE,
    start,
    category: EPIC_PARTITIONS[partition],
    sortBy: "releaseDate",
    sortDir: "DESC",
  };
  if (sweep === "on_sale") variables.onSale = true;
  const params = new URLSearchParams({ query: EPIC_SEARCH_QUERY, variables: JSON.stringify(variables) });
  return `${EPIC_GRAPHQL_URL}?${params}`;
}

export function epicListingKey(region: Region, partition: EpicPartition, start: number, sweep: EpicSweep): string {
  return `epic:${region.code}:${sweep}:${partition}:${start}`;
}

const PARTITION_NAMES = Object.keys(EPIC_PARTITIONS) as EpicPartition[];

/** The first page of every partition. The rest come from `epicFollowUpPages` once a total is known. */
export function epicListingPlan(region: Region, sweep: EpicSweep = "full"): PlanEntry[] {
  return PARTITION_NAMES.map((partition) => ({
    key: epicListingKey(region, partition, 0, sweep),
    url: epicSearchUrl(region, partition, 0, sweep),
  }));
}

export function epicFollowUpPages(region: Region, partition: EpicPartition, total: number, sweep: EpicSweep): PlanEntry[] {
  if (total > 10_000) {
    // Epic's search index pages to 10k; split the partition rather than lose its tail.
    throw new Error(`epic ${partition} has ${total} offers; split the partition`);
  }
  const entries: PlanEntry[] = [];
  for (let start = EPIC_PAGE_SIZE; start < total; start += EPIC_PAGE_SIZE) {
    entries.push({ key: epicListingKey(region, partition, start, sweep), url: epicSearchUrl(region, partition, start, sweep) });
  }
  return entries;
}

/** The single page at `start` of a partition (chained paging), refusing to page past the index's 10k. */
export function epicPageAt(region: Region, partition: EpicPartition, start: number, sweep: EpicSweep, total: number): PlanEntry[] {
  if (total > 10_000) {
    throw new Error(`epic ${partition} has ${total} offers; split the partition`);
  }
  return [{ key: epicListingKey(region, partition, start, sweep), url: epicSearchUrl(region, partition, start, sweep) }];
}

export function epicRequestsPerSweep(totals: Readonly<Record<EpicPartition, number>>): number {
  return PARTITION_NAMES.reduce((sum, p) => sum + Math.max(1, Math.ceil(totals[p] / EPIC_PAGE_SIZE)), 0);
}

/**
 * The free-games promotions feed the store's front page uses. Unlike the GraphQL route it answers
 * this server's address (Akamai, HTTP 200, ~50 KB), so it can be a direct Worker fetch.
 */
export function epicFreeGamesUrl(region: Region): string {
  const country = region.code.toUpperCase();
  return `https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=${country}&allowCountries=${country}`;
}

/** One offer by id: the canary's second read of a price the listing reported. */
export const EPIC_OFFER_QUERY =
  "query catalogQuery($offerId:String!,$sandboxId:String!,$country:String!,$locale:String)" +
  "{Catalog{catalogOffer(namespace:$sandboxId,id:$offerId,locale:$locale){id namespace title offerType" +
  " price(country:$country){totalPrice{discountPrice originalPrice voucherDiscount discount currencyCode currencyInfo{decimals}" +
  " fmtPrice(locale:$locale){originalPrice discountPrice intermediatePrice}} lineOffers{appliedRules{id endDate}}}}}}";

export function epicOfferUrl(region: Region, namespace: string, offerId: string): string {
  const variables = { offerId, sandboxId: namespace, country: region.code.toUpperCase(), locale: "en-US" };
  return `${EPIC_GRAPHQL_URL}?${new URLSearchParams({ query: EPIC_OFFER_QUERY, variables: JSON.stringify(variables) })}`;
}

/** Is this URL one the home line must read (the store GraphQL), or one any address can read? */
export function epicNeedsHomeLine(url: string): boolean {
  return url.startsWith(EPIC_GRAPHQL_URL);
}
