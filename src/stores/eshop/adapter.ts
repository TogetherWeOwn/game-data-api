import {
  FetchFailure,
  type CanaryResult,
  type ListingAdapter,
  type ListingParse,
  type ParseResult,
  type PlanEntry,
  type PricedOffer,
  type Region,
} from "../../prices/types";
import { HOUR_MS, MIN_PARSE_RATE } from "../shared";
import { parseAlgoliaResults, parsePriceApi, parseSolrPage } from "./parse";
import {
  algoliaRequests,
  ESHOP_REGIONS,
  PRICE_API_MAX_BATCH,
  priceApiPlan,
  seedSlices,
  solrFollowPages,
  SOLR_PAGE_SIZE,
  SOLR_MAX_PAGES,
  solrRequest,
  type EshopRegion,
  type SliceScope,
} from "./plan";

const NSUID = /^7\d{13}$/;
export const ESHOP_PRICE_HEALTH = "eshop:home_proxy";
export const ESHOP_EXACT_CHECK_PREFIX = "eshop:exact:";
const exactPriceKey = (region: string) => ESHOP_EXACT_CHECK_PREFIX + region;

function eshopRegion(region: Pick<Region, "code">): EshopRegion {
  const found = ESHOP_REGIONS.find((candidate) => candidate.code === region.code);
  if (found === undefined) {
    throw new RangeError(`no eShop region ${region.code}`);
  }
  return found;
}

function sweepPlan(region: Region, scope: SliceScope): PlanEntry[] {
  const eshop = eshopRegion(region);
  return eshop.source === "algolia"
    ? algoliaRequests(eshop, seedSlices(eshop, scope))
    : [solrRequest(eshop, scope, 0)];
}

function solrEntryPage(entry: PlanEntry): { scope: SliceScope; page: number } | null {
  const match = /^eshop:(all|deals):[a-z]{2}:p(\d+)$/.exec(entry.key);
  return match === null ? null : { scope: match[1] as SliceScope, page: Number(match[2]) };
}

function requestedFilters(entry: PlanEntry): string[] | undefined {
  try {
    const body = JSON.parse(entry.init?.body ?? "") as { requests?: { params?: string }[] };
    return body.requests?.map(
      (request) => new URLSearchParams(request.params ?? "").get("filters") ?? "",
    );
  } catch {
    return undefined;
  }
}

function priced(offers: readonly { status: string }[]): number {
  return offers.filter((offer) => offer.status === "priced").length;
}

export const eshopAdapter = {
  store: "eshop",
  mode: "listing" as const,
  route: "store_api" as const,
  fetchStep: "direct" as const,
  apiSellable: true,
  regions: ESHOP_REGIONS.map(({ code, currency }) => ({ code, currency })),
  productIdPattern: NSUID,
  // nintendo.com serves Americas product pages by nsuid; in Europe the eShop's own title link
  // (ec.nintendo.com) redirects a browser to the product page (checked 2026-12-02).
  productUrl(productId: string, region: string) {
    const eshop = eshopRegion({ code: region });
    if (eshop.source === "algolia") {
      return `https://www.nintendo.com/${region === "us" ? "us" : `en-${region}`}/store/products/${productId}/`;
    }
    return `https://ec.nintendo.com/${eshop.country}/${eshop.lang}/titles/${productId}`;
  },

  sweepEveryMs: 6 * HOUR_MS,
  detailKeyPrefix: ESHOP_EXACT_CHECK_PREFIX,
  hotSweepEveryMs: 3 * HOUR_MS,

  listingPlan: (region: Region) => sweepPlan(region, "all"),
  hotListingPlan: (region: Region) => sweepPlan(region, "deals"),

  parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
    const eshop = eshopRegion(region);
    if (eshop.source === "algolia") {
      const page = parseAlgoliaResults(body, eshop, Date.now(), requestedFilters(entry));
      const next =
        page.next.length > 0
          ? page.next.flatMap((children) => algoliaRequests(eshop, children))
          : undefined;
      return {
        offers: page.offers,
        rejected: page.rejected,
        next,
        ...(page.offers.length === 0 && page.rejected.length === 0 && { confirmedEmpty: true }),
      };
    }
    const position = solrEntryPage(entry);
    const start = Number(new URL(entry.url).searchParams.get("start") ?? "0");
    const page = parseSolrPage(
      body,
      eshop,
      position === null ? undefined : { start, rows: SOLR_PAGE_SIZE },
    );
    const next =
      position !== null && position.page === 0 && page.total !== undefined
        ? solrFollowPages(eshop, position.scope, page.total)
        : undefined;
    const deferred = position?.scope === "all" ? [...new Set(page.deferred)] : [];
    const [exact] = priceApiPlan(eshop, deferred.sort().slice(0, PRICE_API_MAX_BATCH));
    const homeFollowup =
      exact === undefined
        ? undefined
        : {
            entry: { ...exact, key: exactPriceKey(region.code) },
            candidates: deferred.length,
          };
    if (page.disputed.length > 0) {
      console.warn({
        event: "eshop_disputed_prices",
        region: region.code,
        checkKey: entry.key,
        disputed: page.disputed.slice(0, 20),
        count: page.disputed.length,
      });
    }
    const entries = page.offers.length + page.rejected.length;
    const total =
      position?.page === 0 && (entries > 0 || page.rawDocs === 0) ? page.total : undefined;
    const confirmedEmpty =
      entries === 0 && page.total !== undefined && (page.rawDocs > 0 || start >= page.total);
    return {
      offers: page.offers,
      rejected: page.rejected,
      total,
      next,
      homeFollowup,
      omittedIds: page.disputed,
      ...(confirmedEmpty && { confirmedEmpty: true }),
    };
  },

  async canary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult> {
    const failures: string[] = [];
    let productsChecked = 0;
    let storeCalls = 0;
    const probes: [string, Region][] = [
      ["us", { code: "us", currency: "USD" }],
      ["gb", { code: "gb", currency: "GBP" }],
    ];
    for (const [code, probe] of probes) {
      const region = eshopRegion(probe);
      let found = false;
      let failed = false;
      for (const entry of sweepPlan(probe, "deals")) {
        storeCalls += 1;
        const body = await read(entry);
        let page: ParseResult;
        try {
          page =
            region.source === "algolia"
              ? parseAlgoliaResults(body, region, now, requestedFilters(entry))
              : parseSolrPage(body, region, { start: 0, rows: SOLR_PAGE_SIZE });
        } catch (error) {
          if (!(error instanceof FetchFailure)) throw error;
          failures.push(`${code} deals ${error.signal}`);
          failed = true;
          break;
        }
        const parsed = page.offers.length + page.rejected.length;
        productsChecked += priced(page.offers);
        if (parsed === 0 || page.offers.length / parsed < MIN_PARSE_RATE) {
          failures.push(`${code} deals parse rate ${page.offers.length}/${parsed}`);
          failed = true;
          break;
        }
        found = page.offers.some(
          (offer): offer is PricedOffer =>
            offer.status === "priced" &&
            offer.finalMinor < offer.initialMinor &&
            offer.meta?.kind === "game",
        );
        if (found) {
          break;
        }
      }
      if (!failed && !found) {
        failures.push(`${code} deals listing has no discounted game`);
      }
    }
    return { failures, storeCalls, productsChecked };
  },
} satisfies ListingAdapter;

/** Every check that can confirm a GB or DE price. US and CA checks are Algolia slices, which have no fixed keys. */
export function eshopCheckKeys(region: string): string[] | undefined {
  if (eshopRegion({ code: region }).source !== "solr") return undefined;
  return [
    exactPriceKey(region),
    ...(["all", "deals"] as const).flatMap((scope) =>
      Array.from({ length: SOLR_MAX_PAGES }, (_, page) => `eshop:${scope}:${region}:p${page}`),
    ),
  ];
}

export function isEshopPriceRelay(entry: PlanEntry, region: string): boolean {
  return (region === "gb" || region === "de") && entry.key === exactPriceKey(region);
}

export const eshopPriceRelayAdapter = {
  ...eshopAdapter,
  fetchStep: "home_proxy",
  followupReissueMs: eshopAdapter.sweepEveryMs,
  maxBodyBytes: 128 * 1024,
  classify({ status }) {
    if (status === 200) return "ok";
    return status >= 500 || (status >= 300 && status < 400) ? "blocked" : "broken";
  },
  parseListing(body, region, entry, fetchedAt = Date.now()) {
    const requested = new URL(entry.url).searchParams.get("ids")?.split(",") ?? [];
    const result = parsePriceApi(body, eshopRegion(region), fetchedAt, requested);
    const invalid = result.rejected.find(({ productId }) => productId === "*");
    if (invalid !== undefined) throw new FetchFailure(`broken_eshop_${invalid.reason}`, false);
    const returned = new Set(
      [...result.offers, ...result.rejected].map(({ productId }) => productId),
    );
    const omittedIds = requested.filter((id) => !returned.has(id));
    if (returned.size === 0) throw new FetchFailure("broken_eshop_no_requested_prices", false);
    console.log({
      event: "eshop_exact_prices_received",
      region: region.code,
      requested: requested.length,
      recovered: priced(result.offers),
      unavailable: result.offers.filter(({ status }) => status === "unavailable").length,
      missing: omittedIds.length,
      rejected: result.rejected.length,
      storeCalls: 1,
    });
    return { ...result, omittedIds };
  },
} satisfies ListingAdapter;
