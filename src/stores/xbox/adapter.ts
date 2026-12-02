import type { PlanEntry, PricedOffer, Region } from "../../prices/types";
import { HOUR_MS, MIN_PARSE_RATE, type CanaryResult, type ListingStoreAdapter } from "../contract";
import { parseDisplayCatalog, parseEmeraldBrowse } from "./parse";
import {
  displayCatalogUrl,
  emeraldBrowseEntry,
  emeraldEntryPage,
  entrySkip,
  nextContinuation,
  PRODUCT_ID,
  XBOX_MARKETS,
  xboxMarket,
} from "./plan";

const US = XBOX_MARKETS[0];

/** Microsoft Store / Xbox: emerald listings, cross-checked against displaycatalog by the canary. */
export const xboxAdapter: ListingStoreAdapter = {
  store: "xbox",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: XBOX_MARKETS.map(({ code, currency }) => ({ code, currency })),
  productIdPattern: PRODUCT_ID,
  productUrl: (productId, region) =>
    `https://www.xbox.com/${xboxMarket({ code: region }).siteLocale}/games/store/_/${productId}`,

  // Pipeline §2: listing sweep daily, HOT (sales, Game Pass) every 3 h.
  sweepEveryMs: 24 * HOUR_MS,
  hotSweepEveryMs: 3 * HOUR_MS,

  listingPlan(region: Region): PlanEntry[] {
    return [emeraldBrowseEntry("all", xboxMarket(region))];
  },

  hotListingPlan(region: Region): PlanEntry[] {
    const market = xboxMarket(region);
    const plan = [emeraldBrowseEntry("gamepass", market)];
    if (market.saleFilter) {
      plan.unshift(emeraldBrowseEntry("sale", market));
    }
    return plan;
  },

  parseListing(body: string, region: Region, entry: PlanEntry) {
    const market = xboxMarket(region);
    const page = parseEmeraldBrowse(body, market);
    const position = emeraldEntryPage(entry);
    // Each page queues the next from the continuation it returned (see plan.ts).
    const sentSkip = entrySkip(entry);
    const continuation =
      position === null || sentSkip === null ? null : nextContinuation(page.continuation, position.page, sentSkip);
    const next =
      position !== null && continuation !== null ? [emeraldBrowseEntry(position.listing, market, continuation)] : undefined;
    return { offers: page.offers, rejected: page.rejected, total: page.total, next };
  },

  async canary(read: (entry: PlanEntry) => Promise<string>): Promise<CanaryResult> {
    const failures: string[] = [];
    const listing = parseEmeraldBrowse(await read(emeraldBrowseEntry("sale", US)), US);
    const parsed = listing.offers.length + listing.rejected.length;
    if (!listing.total || listing.offers.length === 0) {
      failures.push("sale listing returned no products");
    } else if (listing.offers.length / parsed < MIN_PARSE_RATE) {
      failures.push(`sale listing parse rate ${listing.offers.length}/${parsed}`);
    }

    // The HOT product: the first discounted game, priced again through displaycatalog.
    const hot = listing.offers.find(
      (offer): offer is PricedOffer => offer.status === "priced" && offer.finalMinor < offer.initialMinor,
    );
    let storeCalls = 1;
    if (hot === undefined) {
      failures.push("sale listing has no discounted product");
    } else {
      storeCalls += 1;
      const body = await read({ key: `xbox:canary:dc:${hot.productId}`, url: displayCatalogUrl([hot.productId], US) });
      const check = parseDisplayCatalog(body, [hot.productId], US).offers[0];
      if (check?.status !== "priced" || check.initialMinor !== hot.initialMinor || check.finalMinor !== hot.finalMinor) {
        failures.push(`${hot.productId}: listing ${hot.initialMinor}/${hot.finalMinor}, displaycatalog ${JSON.stringify(check)}`);
      }
    }
    return { failures, storeCalls, productsChecked: listing.offers.length + (hot ? 1 : 0) };
  },
};
