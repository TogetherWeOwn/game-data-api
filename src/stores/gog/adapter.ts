import { FetchFailure, type CanaryResult, type ListingAdapter, type PlanEntry, type Region } from "../../prices/types";
import { GOG_SLUG, parseGogCatalogPage, parseGogPrices } from "./parse";
import { GOG_PAGE_SIZE, GOG_PARTITIONS, GOG_REGIONS, gogFollowUpPages, gogListingPlan, gogPricesUrl, type GogPartition } from "./plan";
import { GOG_HOT_CHECK_PREFIX } from "./pilot-window";

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };

/** The store's own trending page 1: the HOT games, and the canary's listing page. */
export const GOG_CANARY_ENTRY: PlanEntry = {
  key: "gog:canary:trending",
  url: "https://catalog.gog.com/v1/catalog?limit=100&order=desc%3Atrending&productType=in%3Agame&page=1&countryCode=US&currencyCode=USD&locale=en-US",
};

/** `gog:<region>:<partition>:<page>` → partition and page. */
function parseKey(key: string): { partition: GogPartition; page: number } {
  const [store, , partition, page] = key.split(":");
  if (store !== "gog" || !(GOG_PARTITIONS as readonly string[]).includes(partition) || !/^\d+$/.test(page)) {
    throw new Error(`not a gog listing key: ${key}`);
  }
  return { partition: partition as GogPartition, page: Number(page) };
}

/**
 * Every page but the last of a partition must be full, so a truncated answer fails instead of
 * silently ending the sweep. A page past the end (the catalog shrank mid-sweep) fails too and is
 * retried, then caught by the next sweep. (GOG's own `pages` field is not used: it counts the
 * at-most-10,000 visible results at the request's limit.)
 */
function checkCardinality(parsed: { total: number; offers: unknown[]; rejected: unknown[] }, page: number): void {
  // Distinct products (the parser drops repeats), so a page padded with duplicates is short.
  const products = parsed.offers.length + parsed.rejected.length;
  const pages = Math.ceil(parsed.total / GOG_PAGE_SIZE);
  const expected = page < pages ? GOG_PAGE_SIZE : page === pages ? parsed.total - GOG_PAGE_SIZE * (pages - 1) : 0;
  if (products !== expected) throw new FetchFailure("gog catalog: short_page", false);
}

/**
 * Cross-checks every priced game on the trending page against api.gog.com's batch price endpoint,
 * a second official GOG source. Two store calls.
 */
export async function gogCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const listing = parseGogCatalogPage(await read(GOG_CANARY_ENTRY), US);
  const failures: string[] = [];
  const priced = listing.offers.filter((offer) => offer.status === "priced");
  if (priced.length < 50) failures.push(`only ${priced.length} priced games on the trending page`);
  if (listing.rejected.length > 0) failures.push(`${listing.rejected.length} rejected (${listing.rejected[0].reason})`);
  if (priced.length === 0) return { failures, storeCalls: 1, productsChecked: 0 };

  const pricesEntry = { key: "gog:canary:prices", url: gogPricesUrl(US, priced.map((offer) => offer.productId)) };
  const api = parseGogPrices(await read(pricesEntry), US);
  for (const offer of priced) {
    const other = api.get(offer.productId);
    if (other === undefined) {
      failures.push(`${offer.productId}: missing from the price API`);
    } else if (other.initialMinor !== offer.initialMinor || other.finalMinor !== offer.finalMinor) {
      failures.push(
        `${offer.productId}: listing ${offer.initialMinor}/${offer.finalMinor}, price API ${other.initialMinor}/${other.finalMinor}`,
      );
    }
  }
  return { failures, storeCalls: 2, productsChecked: priced.length };
}

/**
 * GOG: catalog.gog.com JSON read by the Worker itself (no block seen from our server). A sweep is
 * 6 regions × ~133 pages (796 measured 2026-12-02) every 6 h, about 3.2k requests a day. Page 1 of
 * each partition reports the partition size and returns the rest of the partition as `next`.
 */
export const gogAdapter: ListingAdapter = {
  store: "gog",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: GOG_REGIONS,
  productIdPattern: /^\d{1,15}$/,
  // GOG product pages are addressed by slug only; before a slug is known, the store's catalog.
  productUrl: (_productId, _region, slug) =>
    slug && GOG_SLUG.test(slug) ? `https://www.gog.com/en/game/${slug}` : "https://www.gog.com/en/games",
  sweepEveryMs: 6 * HOUR_MS,
  detailKeyPrefix: GOG_HOT_CHECK_PREFIX,
  listingPlan: gogListingPlan,
  parseListing: (body, region, entry) => {
    const parsed = parseGogCatalogPage(body, region);
    const { partition, page } = parseKey(entry.key);
    checkCardinality(parsed, page);
    return page === 1 ? { ...parsed, next: gogFollowUpPages(region, partition, parsed.total) } : parsed;
  },
  canary: gogCanary,
};
