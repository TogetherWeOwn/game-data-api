import {
  FetchFailure,
  type BatchAdapter,
  type CanaryResult,
  type PlanEntry,
  type PricedOffer,
  type Region,
} from "../../prices/types";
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
  parseBatch: (body, productIds, region) =>
    parseDisplayCatalog(body, productIds, xboxMarket(region)),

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
    const sentSkip = entrySkip(entry);
    const continuation =
      position === null || sentSkip === null
        ? null
        : nextContinuation(page.continuation, position.page, sentSkip, {
            returned: page.productIds.length,
            total: page.total,
          });
    if (continuation === "page_cap" || continuation === "invalid") {
      throw new FetchFailure(`broken_continuation_${continuation}`, false);
    }
    const next =
      position !== null && continuation !== null
        ? [emeraldBrowseEntry(position.listing, market, continuation)]
        : undefined;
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

    // Every giveaway is compared, because the listing alone decides that it is free.
    const compared = listing.offers
      .filter(
        (offer): offer is PricedOffer =>
          offer.status === "priced" && offer.finalMinor < offer.initialMinor,
      )
      .filter((offer, index) => index === 0 || offer.finalMinor === 0)
      .slice(0, DISPLAYCATALOG_MAX_BATCH);
    let storeCalls = 1;
    if (compared.length === 0) {
      failures.push("sale listing has no discounted product");
    } else {
      storeCalls += 1;
      const productIds = compared.map((offer) => offer.productId);
      const body = await read({
        key: `xbox:canary:dc:${productIds[0]}`,
        url: displayCatalogUrl(productIds, US),
      });
      const { offers } = parseDisplayCatalog(body, productIds, US, { allowFree: true });
      for (const hot of compared) {
        const check = offers.find((offer) => offer.productId === hot.productId);
        if (
          check?.status !== "priced" ||
          check.initialMinor !== hot.initialMinor ||
          check.finalMinor !== hot.finalMinor
        ) {
          failures.push(
            `${hot.productId}: listing ${hot.initialMinor}/${hot.finalMinor}, displaycatalog ${JSON.stringify(check)}`,
          );
        }
      }
    }
    return { failures, storeCalls, productsChecked: listing.offers.length + compared.length };
  },
} satisfies BatchAdapter;
