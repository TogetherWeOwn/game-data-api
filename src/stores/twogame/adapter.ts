import type { CanaryResult, ListingAdapter, ParseResult, PlanEntry, Region } from "../../prices/types";
import {
  parseTwoGameManifest,
  parseTwoGameSaleList,
  parseTwoGameShard,
  replaceTwoGameShard,
  shardOfUrl,
  twoGameShardPlan,
  twoGameSlugFromLocation,
  twoGameTitleSlug,
} from "./parse";
import {
  TWOGAME_PRODUCT_ID, TWOGAME_REGIONS, twoGameManifestEntry, twoGameProductUrl, twoGameSaleEntry, twoGameShardEntry, twoGameShardOf,
} from "./plan";

const HOUR_MS = 3_600_000;
const US: Region = TWOGAME_REGIONS[0];
/** Fewest priced products a live US shard held on 2026-12-03 was ~59 of ~110; below this is wrong. */
const MIN_PRICED_PER_SHARD = 20;

/**
 * Three store calls: the manifest, the US running-sale list, and the shard holding the first sale
 * product. Passes when the shard parses cleanly with enough priced products and the store's own
 * sale list agrees that product is discounted now: a second view of the same book.
 */
export async function twoGameCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const failures: string[] = [];
  const manifest = parseTwoGameManifest(await read(twoGameManifestEntry(US)));
  if (manifest === null) return { failures: ["unreadable price-book manifest"], storeCalls: 1, productsChecked: 0 };
  const sale = parseTwoGameSaleList(await read(twoGameSaleEntry(US, manifest.release)));
  if (sale.length === 0) return { failures: ["empty running-sale list"], storeCalls: 2, productsChecked: 0 };
  const probe = sale[0];
  const shard = parseTwoGameShard(await read(twoGameShardEntry(US, manifest.release, twoGameShardOf(probe.productId))), US,
    twoGameShardEntry(US, manifest.release, twoGameShardOf(probe.productId)), now);
  const priced = shard.offers.filter((offer) => offer.status === "priced");
  if (shard.rejected.length > 0) failures.push(`${shard.rejected.length} rejected: ${shard.rejected[0].reason}`);
  if (priced.length < MIN_PRICED_PER_SHARD) failures.push(`only ${priced.length} priced products in the shard`);
  const offer = shard.offers.find((candidate) => candidate.productId === probe.productId);
  if (offer?.status !== "priced" || offer.finalMinor >= offer.initialMinor) {
    failures.push(`${probe.productId}: on the sale list but ${offer === undefined ? "missing" : offer.status === "priced" ? "not discounted" : offer.status} in the book`);
  }
  return { failures, storeCalls: 3, productsChecked: shard.offers.length };
}


/**
 * 2Game: the storefront's own price-book JSON, read by the Worker itself (plain reads from our
 * server worked 2026-12-03; robots.txt lists /api/ as disallowed, which the owner rule of
 * 2026-12-02 treats as information). A sweep per region is 1 manifest read + 64 shard reads
 * (~30 KB each, ~1.9 MB for en-us's 7,147 products). The book carries every price window up to
 * its horizon, so no product page is needed for prices; product pages are read only to learn a
 * new product's slug for catalog matching (../catalog-map.ts).
 *
 * Sweeps every 3 h (the HOT tier's 2–4 h covers the whole store at ~390 requests a sweep);
 * gated by `twoGameCanary` (6 passing runs in a row) before its first sweep.
 */
export const twoGameAdapter: ListingAdapter = {
  store: "2game",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: TWOGAME_REGIONS,
  sweepEveryMs: 3 * HOUR_MS,
  canary: twoGameCanary,
  productIdPattern: TWOGAME_PRODUCT_ID,
  productUrl: twoGameProductUrl,
  listingPlan: (region) => [twoGameManifestEntry(region)],
  replaceConflictedListing: replaceTwoGameShard,
  // The price book has no titles: a product's slug (from its id URL's redirect) is the title hint.
  slugRedirect: { url: (productId) => twoGameProductUrl(productId, "us"), slugOf: twoGameSlugFromLocation },
  // A slug without the `-steam-key` title form (a gift card, a key) is judged with no evidence.
  catalogHint(productId, _meta, slug) {
    if (slug === null) return null;
    const title = twoGameTitleSlug(slug);
    return title === null ? { productId } : { productId, title };
  },
  parseListing(body, region, entry, fetchedAt): ParseResult & { next?: PlanEntry[] } {
    if (shardOfUrl(entry.url) !== null) {
      return parseTwoGameShard(body, region, entry, fetchedAt ?? Date.now());
    }
    const manifest = parseTwoGameManifest(body);
    if (manifest === null) {
      return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable price-book manifest" }] };
    }
    return { offers: [], rejected: [], next: twoGameShardPlan(region, manifest.release) };
  },
};
