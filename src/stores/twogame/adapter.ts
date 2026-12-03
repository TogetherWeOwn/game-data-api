import type { ListingAdapter, ParseResult } from "../../prices/types";
import { parseTwoGameManifest, parseTwoGameShard, shardOfUrl, twoGameShardPlan } from "./parse";
import { TWOGAME_PRODUCT_ID, TWOGAME_REGIONS, twoGameManifestEntry, twoGameProductUrl } from "./plan";

/**
 * 2Game: the storefront's own price-book JSON, read by the Worker itself (plain reads from our
 * server worked 2026-12-03; robots.txt lists /api/ as disallowed, which the owner rule of
 * 2026-12-02 treats as information). A sweep per region is 1 manifest read + 64 shard reads
 * (~30 KB each, ~1.9 MB for en-us's 7,147 products). The book carries every price window up to
 * its horizon, so no product page is needed for prices; product pages are read only to learn a
 * new product's slug for catalog matching (../catalog-map.ts).
 *
 * Not registered in ADAPTERS until the shared listing runner and its 24 h canary gate land (#9).
 */
export const twoGameAdapter: ListingAdapter = {
  store: "2game",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: TWOGAME_REGIONS,
  productIdPattern: TWOGAME_PRODUCT_ID,
  productUrl: twoGameProductUrl,
  listingPlan: (region) => [twoGameManifestEntry(region)],
  parseListing(body, region, entry, fetchedAt): ParseResult & { next?: ReturnType<typeof twoGameShardPlan> } {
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
