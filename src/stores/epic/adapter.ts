import { FetchFailure, type CanaryResult, type ListingAdapter, type PlanEntry, type PricedOffer, type Region } from "../../prices/types";
import { EPIC_ID, EPIC_SLUG, epicNamespaces, parseEpicFreeGames, parseEpicOffer, parseEpicSearchPage } from "./parse";
import {
  EPIC_PAGE_SIZE,
  EPIC_PARTITIONS,
  EPIC_REGIONS,
  epicPageAt,
  epicFreeGamesUrl,
  epicListingPlan,
  epicNeedsHomeLine,
  epicOfferUrl,
  epicSearchUrl,
  type EpicPartition,
  type EpicSweep,
} from "./plan";

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };
/** Listing offers the canary reads a second time, one by one. */
const CANARY_CROSS_CHECKS = 5;
const CANARY_MIN_PRICED = 20;
/** The feed normally holds about ten paid offers; fewer than three is not a usable cross-check. */
const CANARY_MIN_FEED_CHECKS = 3;

/** The US on-sale base games and editions: the HOT listing page the canary reads. */
/** The free-games feed entry: read by the Worker itself, never relayed. */
export const EPIC_FREE_GAMES: PlanEntry = { key: "epic:canary:free_games", url: epicFreeGamesUrl(US) };

export const EPIC_CANARY_LISTING: PlanEntry = { key: "epic:canary:on_sale", url: epicSearchUrl(US, "editions", 0, "on_sale") };

function parseKey(key: string): { partition: EpicPartition; sweep: EpicSweep; start: number } {
  const [store, , sweep, partition, start] = key.split(":");
  if (
    store !== "epic" ||
    (sweep !== "full" && sweep !== "on_sale") ||
    !Object.hasOwn(EPIC_PARTITIONS, partition) ||
    !/^\d+$/.test(start)
  ) {
    throw new Error(`not an epic listing key: ${key}`);
  }
  return { partition: partition as EpicPartition, sweep, start: Number(start) };
}

/**
 * The canary's independent cross-check: the free-games feed answers Cloudflare, so the Worker reads
 * it itself (`readsDirectly`), picks up to five priced offers from it, and asks the home line for
 * each one through `catalogOffer`. The collector cannot choose those offers or their expected
 * prices, so a passing canary means the home-line route returns Epic's real prices. It also reads
 * the HOT on-sale listing page, which must parse cleanly with at least 20 priced offers.
 */
export async function epicCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const failures: string[] = [];
  const feedBody = await read(EPIC_FREE_GAMES);
  const feed = parseEpicFreeGames(feedBody, US, now);
  if (feed.rejected.length > 0) failures.push(`free-games feed rejected ${feed.rejected.length} (${feed.rejected[0].reason})`);
  const feedPriced = feed.offers.filter((offer): offer is PricedOffer => offer.status === "priced" && offer.initialMinor > 0);
  if (feedPriced.length < CANARY_MIN_FEED_CHECKS) failures.push(`only ${feedPriced.length} priced offers in the free-games feed`);
  let storeCalls = 1;

  const namespaces = epicNamespaces(feedBody, 200);
  for (const offer of feedPriced.slice(0, CANARY_CROSS_CHECKS)) {
    const namespace = namespaces.get(offer.productId);
    if (namespace === undefined) {
      failures.push(`${offer.productId}: no namespace`);
      continue;
    }
    storeCalls += 1;
    const entry = { key: `epic:canary:offer:${offer.productId}`, url: epicOfferUrl(US, namespace, offer.productId) };
    const [again] = parseEpicOffer(await read(entry), US, now).offers;
    if (
      again?.productId !== offer.productId ||
      again.status !== "priced" ||
      again.initialMinor !== offer.initialMinor ||
      again.finalMinor !== offer.finalMinor
    ) {
      const seen =
        again?.productId !== offer.productId ? "another offer" : again.status === "priced" ? `${again.initialMinor}/${again.finalMinor}` : again.status;
      failures.push(`${offer.productId}: feed ${offer.initialMinor}/${offer.finalMinor}, home line ${seen}`);
    }
  }

  storeCalls += 1;
  const listing = parseEpicSearchPage(await read(EPIC_CANARY_LISTING), US, now);
  const priced = listing.offers.filter((offer) => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced offers on the on-sale page`);
  if (listing.rejected.length > 0) failures.push(`${listing.rejected.length} rejected (${listing.rejected[0].reason})`);
  return { failures, storeCalls, productsChecked: Math.min(feedPriced.length, CANARY_CROSS_CHECKS) + priced.length };
}

/**
 * Epic Games Store: the store GraphQL answers only the owner home line, so the ops-server
 * collector reads every page through `page-read --tier home` and posts it to /v1/ingest/epic.
 * A full sweep (6 regions × ~383 pages ≈ 2.3k reads) runs daily; the on-sale sweep (~7 pages a
 * region) every 3 h keeps HOT prices fresh.
 */
export const epicAdapter: ListingAdapter = {
  store: "epic",
  mode: "listing",
  route: "store_api",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: EPIC_REGIONS,
  productIdPattern: EPIC_ID,
  // Epic product pages are addressed by slug; before a slug is known, the store's browse page.
  productUrl: (_productId, _region, slug) =>
    slug && EPIC_SLUG.test(slug) ? `https://store.epicgames.com/en-US/p/${slug}` : "https://store.epicgames.com/en-US/browse",
  readsDirectly: (entry) => !epicNeedsHomeLine(entry.url),
  sweepEveryMs: 24 * HOUR_MS,
  hotSweepEveryMs: 3 * HOUR_MS,
  listingPlan: (region) => epicListingPlan(region, "full"),
  hotListingPlan: (region) => epicListingPlan(region, "on_sale"),
  parseListing: (body, region, entry) => {
    const parsed = parseEpicSearchPage(body, region, Date.now());
    const { partition, sweep, start } = parseKey(entry.key);
    // Every page but the last holds 40 offers: a truncated answer fails instead of ending the sweep.
    const expected = Math.max(0, Math.min(EPIC_PAGE_SIZE, parsed.total - start));
    if (parsed.elements !== expected) throw new FetchFailure("epic search: short_page", false);
    // The partition shrank below this page while the sweep ran: the end of the partition, not a
    // store that answers with nothing.
    if (start > 0 && start >= parsed.total) return { ...parsed, total: 0, next: [] };
    // Chained: each page plans only the next one, from its own total, so a total that grows
    // mid-sweep extends the sweep instead of silently truncating it.
    const next = start + EPIC_PAGE_SIZE < parsed.total ? epicPageAt(region, partition, start + EPIC_PAGE_SIZE, sweep, parsed.total) : [];
    return { ...parsed, next };
  },
  canary: epicCanary,
};
