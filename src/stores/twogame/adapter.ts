import type {
  CanaryResult,
  ListingAdapter,
  ParseResult,
  PlanEntry,
  Region,
} from "../../prices/types";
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
  TWOGAME_PRODUCT_ID,
  TWOGAME_REGIONS,
  twoGameManifestEntry,
  twoGameProductUrl,
  twoGameSaleEntry,
  twoGameShardEntry,
  twoGameShardOf,
} from "./plan";

const HOUR_MS = 3_600_000;
const US: Region = TWOGAME_REGIONS[0];
const MIN_PRICED_PER_SHARD = 20;

export async function twoGameCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const failures: string[] = [];
  const manifest = parseTwoGameManifest(await read(twoGameManifestEntry(US)));
  if (manifest === null)
    return { failures: ["unreadable price-book manifest"], storeCalls: 1, productsChecked: 0 };
  const sale = parseTwoGameSaleList(await read(twoGameSaleEntry(US, manifest.release)));
  if (sale.length === 0)
    return { failures: ["empty running-sale list"], storeCalls: 2, productsChecked: 0 };
  const probe = sale[0];
  const shard = parseTwoGameShard(
    await read(twoGameShardEntry(US, manifest.release, twoGameShardOf(probe.productId))),
    US,
    twoGameShardEntry(US, manifest.release, twoGameShardOf(probe.productId)),
    now,
  );
  const priced = shard.offers.filter((offer) => offer.status === "priced");
  if (shard.rejected.length > 0)
    failures.push(`${shard.rejected.length} rejected: ${shard.rejected[0].reason}`);
  if (priced.length < MIN_PRICED_PER_SHARD)
    failures.push(`only ${priced.length} priced products in the shard`);
  const offer = shard.offers.find((candidate) => candidate.productId === probe.productId);
  if (offer?.status !== "priced" || offer.finalMinor >= offer.initialMinor) {
    failures.push(
      `${probe.productId}: on the sale list but ${offer === undefined ? "missing" : offer.status === "priced" ? "not discounted" : offer.status} in the book`,
    );
  }
  return { failures, storeCalls: 3, productsChecked: shard.offers.length };
}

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
  slugRedirect: {
    url: (productId) => twoGameProductUrl(productId, "us"),
    slugOf: twoGameSlugFromLocation,
  },
  catalogHint(productId, _meta, slug) {
    if (slug === null) return null;
    const title = twoGameTitleSlug(slug);
    return title === null ? { productId } : { productId, title, titleFromSlug: true };
  },
  parseListing(body, region, entry, fetchedAt): ParseResult & { next?: PlanEntry[] } {
    if (shardOfUrl(entry.url) !== null) {
      return parseTwoGameShard(body, region, entry, fetchedAt ?? Date.now());
    }
    const manifest = parseTwoGameManifest(body);
    if (manifest === null) {
      return {
        offers: [],
        rejected: [{ productId: entry.key, reason: "unreadable price-book manifest" }],
      };
    }
    return { offers: [], rejected: [], next: twoGameShardPlan(region, manifest.release) };
  },
};
