import { FetchFailure, type BatchAdapter, type CanaryResult, type PlanEntry, type PricedOffer, type Region } from "../../prices/types";
import { HOUR_MS, MIN_PARSE_RATE } from "../shared";
import { parseDisplayCatalog, parseEmeraldBrowse } from "./parse";
import {
  DISPLAYCATALOG_MAX_BATCH,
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

/**
 * Microsoft Store / Xbox. Prices: displaycatalog, 100 products per request, for every product in
 * xbox.com's sitemaps (seed.ts), refreshed in the engine's 6-hour buckets in every market. HOT:
 * the emerald sale and Game Pass listings add sale end dates and Game Pass tiers. The canary
 * cross-checks a discounted game between the two sources.
 */
export const xboxAdapter = {
  store: "xbox",
  mode: "batch" as const,
  route: "store_api" as const,
  fetchStep: "direct" as const,
  apiSellable: true,
  saleEndsAreFirm: true,
  regions: XBOX_MARKETS.map(({ code, currency }) => ({ code, currency })),
  productIdPattern: PRODUCT_ID,
  productUrl: (productId, region) =>
    `https://www.xbox.com/${xboxMarket({ code: region }).siteLocale}/games/store/_/${productId}`,

  maxBatch: DISPLAYCATALOG_MAX_BATCH,
  batchUrl: (productIds, region) => displayCatalogUrl(productIds, xboxMarket(region)),
  parseBatch: (body, productIds, region) => parseDisplayCatalog(body, productIds, xboxMarket(region)),

  // Pipeline §2: HOT (running sales, Game Pass) every 3 h.
  hotSweepEveryMs: 3 * HOUR_MS,

  hotListingPlan(region: Region): PlanEntry[] {
    const market = xboxMarket(region);
    const plan = [emeraldBrowseEntry("gamepass", market)];
    if (market.saleFilter) {
      plan.unshift(emeraldBrowseEntry("sale", market));
    }
    return plan;
  },

  parseHotListing(body: string, region: Region, entry: PlanEntry) {
    const market = xboxMarket(region);
    const page = parseEmeraldBrowse(body, market);
    const position = emeraldEntryPage(entry);
    // Each page queues the next from the continuation it returned (see plan.ts).
    const sentSkip = entrySkip(entry);
    const continuation =
      position === null || sentSkip === null
        ? null
        : nextContinuation(page.continuation, position.page, sentSkip, { returned: page.productIds.length, total: page.total });
    if (continuation === "page_cap" || continuation === "invalid") {
      // The sweep cannot finish: fail this page so the runner records it and alerts (a `broken_`
      // signal is not retried), instead of reporting a truncated sweep as a good one.
      throw new FetchFailure(`broken_continuation_${continuation}`, false);
    }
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
      const check = parseDisplayCatalog(body, [hot.productId], US).offers.find((offer) => offer.productId === hot.productId);
      if (check?.status !== "priced" || check.initialMinor !== hot.initialMinor || check.finalMinor !== hot.finalMinor) {
        failures.push(`${hot.productId}: listing ${hot.initialMinor}/${hot.finalMinor}, displaycatalog ${JSON.stringify(check)}`);
      }
    }
    return { failures, storeCalls, productsChecked: listing.offers.length + (hot ? 1 : 0) };
  },
} satisfies BatchAdapter;
