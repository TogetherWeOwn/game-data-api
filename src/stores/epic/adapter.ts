import { FetchFailure, type CanaryResult, type ListingAdapter, type PlanEntry, type PricedOffer, type Region } from "../../prices/types";
import { EPIC_ID, EPIC_SLUG, epicNamespaces, parseEpicFreeGames, parseEpicOffer, parseEpicSearchPage } from "./parse";
import {
  EPIC_PAGE_SIZE,
  EPIC_PARTITIONS,
  EPIC_REGIONS,
  epicFollowUpPages,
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

/** The US on-sale base games and editions: the HOT listing page the canary reads. */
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

const samePrice = (a: PricedOffer, b: PricedOffer) =>
  a.currency === b.currency &&
  a.initialMinor === b.initialMinor &&
  a.finalMinor === b.finalMinor &&
  (a.saleEndsAt ?? null) === (b.saleEndsAt ?? null);

/**
 * Reads the HOT listing page, then reads its first five priced offers again one by one through
 * `catalogOffer`, and checks the free-games feed (Epic's second public backend) still parses.
 * Seven store calls; all but the feed go over the home line.
 */
export async function epicCanary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
  const failures: string[] = [];
  const listingBody = await read(EPIC_CANARY_LISTING);
  const listing = parseEpicSearchPage(listingBody, US, now);
  const priced = listing.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED) failures.push(`only ${priced.length} priced offers on the on-sale page`);
  if (listing.rejected.length > 0) failures.push(`${listing.rejected.length} rejected (${listing.rejected[0].reason})`);
  let storeCalls = 1;

  const namespaces = epicNamespaces(listingBody);
  for (const offer of priced.slice(0, CANARY_CROSS_CHECKS)) {
    const namespace = namespaces.get(offer.productId);
    if (namespace === undefined) {
      failures.push(`${offer.productId}: no namespace`);
      continue;
    }
    storeCalls += 1;
    const [again] = parseEpicOffer(await read({ key: `epic:canary:offer:${offer.productId}`, url: epicOfferUrl(US, namespace, offer.productId) }), US, now).offers;
    if (again?.status !== "priced" || !samePrice(offer, again)) {
      const seen = again?.status === "priced" ? `${again.initialMinor}/${again.finalMinor}/${again.saleEndsAt ?? "-"}` : again?.status;
      failures.push(`${offer.productId}: listing ${offer.initialMinor}/${offer.finalMinor}/${offer.saleEndsAt ?? "-"}, offer ${seen}`);
    }
  }

  storeCalls += 1;
  const feed = parseEpicFreeGames(await read({ key: "epic:canary:free_games", url: epicFreeGamesUrl(US) }), US, now);
  if (feed.offers.length === 0) failures.push("free-games feed has no offers");
  if (feed.rejected.length > 0) failures.push(`free-games feed rejected ${feed.rejected.length} (${feed.rejected[0].reason})`);
  return { failures, storeCalls, productsChecked: priced.length };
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
    return start === 0 ? { ...parsed, next: epicFollowUpPages(region, partition, parsed.total, sweep) } : parsed;
  },
  canary: epicCanary,
};
