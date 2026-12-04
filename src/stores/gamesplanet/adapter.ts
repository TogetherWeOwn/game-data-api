import type { CanaryResult, ListingAdapter, PlanEntry } from "../../prices/types";
import { HOUR_MS, MIN_PARSE_RATE } from "../shared";
import { classifyGamesplanet, parseGamesplanetFeed } from "./parse";
import {
  GAMESPLANET_PRODUCT_ID, GAMESPLANET_REGIONS, GAMESPLANET_SHARDS, gamesplanetFeedEntry, gamesplanetProductUrl, gamesplanetRegion,
  gamesplanetShardEntry, gamesplanetShardOfEntry,
} from "./plan";

/** Each storefront priced ~8,000 of ~8,750 products on 2026-12-03; far fewer means a cut feed. */
const MIN_PRICED = 5_000;
/** The storefronts sell nearly the same catalog (99.5 % of US uids were in the DE feed). */
const MIN_SHARED = 0.9;
/** The feeds run 11–12 MB; leave room to grow without reading anything unbounded. */
const MAX_FEED_BYTES = 32 * 1024 * 1024;

/**
 * The four storefronts share one gate. Each feed must parse at the canary rate, price enough
 * products, and list at least 90% of the US feed's catalog.
 */
export async function gamesplanetCanary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
  const failures: string[] = [];
  let usIds: string[] = [];
  let productsChecked = 0;
  for (const region of GAMESPLANET_REGIONS) {
    const parsed = parseGamesplanetFeed(await read(gamesplanetFeedEntry(region)), region);
    const entries = parsed.offers.length + parsed.rejected.length;
    const priced = parsed.offers.filter((offer) => offer.status === "priced").length;
    productsChecked += entries;
    if (parsed.offers.length < MIN_PARSE_RATE * entries) failures.push(`${region.code}: ${parsed.rejected.length} of ${entries} rejected`);
    if (priced < MIN_PRICED) failures.push(`${region.code}: only ${priced} priced products`);
    const ids = new Set(parsed.offers.map((offer) => offer.productId));
    if (region.code === "us") {
      usIds = [...ids];
    } else {
      const shared = usIds.filter((id) => ids.has(id)).length;
      if (shared < MIN_SHARED * Math.max(usIds.length, 1)) {
        failures.push(`${region.host}: only ${shared} of ${usIds.length} US products shared`);
      }
    }
  }
  return { failures, storeCalls: GAMESPLANET_REGIONS.length, productsChecked };
}

/**
 * Gamesplanet (US, UK, DE, FR): each storefront's public product feed, read by the Worker itself
 * (plain reads from our server worked 2026-12-03, while product pages answer a Cloudflare
 * challenge). The feed has every product with its price, struck-through price, Steam id and
 * country limits, so no product page is needed. It takes no paging parameters, so a sweep reads it
 * once per shard (8 × ~12 MB per storefront) and each read writes one shard as one atomic page.
 * Sweeps every 12 h: 64 reads and ~770 MB a day, D1 rows only where a price changed.
 */
export const gamesplanetAdapter: ListingAdapter = {
  store: "gamesplanet",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: GAMESPLANET_REGIONS,
  sweepEveryMs: 12 * HOUR_MS,
  maxBodyBytes: MAX_FEED_BYTES,
  canary: gamesplanetCanary,
  classify: classifyGamesplanet,
  productIdPattern: GAMESPLANET_PRODUCT_ID,
  productUrl: gamesplanetProductUrl,
  listingPlan: (region) => Array.from({ length: GAMESPLANET_SHARDS }, (_, shard) => gamesplanetShardEntry(region, shard)),
  parseListing(body, region, entry) {
    const shard = gamesplanetShardOfEntry(entry);
    if (shard === null) throw new Error(`gamesplanet entry ${entry.key} names no shard`);
    return parseGamesplanetFeed(body, gamesplanetRegion(region), shard);
  },
  // The Steam app id bridges to the catalog; a sub or bundle is several games, so it is judged unmatched.
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition") return { productId };
    if (meta.steamAppId === undefined && meta.title === undefined) return null;
    return { productId, steamAppId: meta.steamAppId, title: meta.title, edition: meta.edition };
  },
};
