import {
  FetchFailure,
  type CanaryResult,
  type ListingAdapter,
  type PlanEntry,
  type Region,
  type Offer,
  type PricedOffer,
} from "../../prices/types";
import { GOG_SLUG, parseGogCatalogPage, parseGogPrices, parseGogPromoEnd } from "./parse";
import {
  GOG_PAGE_SIZE,
  GOG_PARTITIONS,
  GOG_REGIONS,
  gogFollowUpPages,
  gogListingKey,
  gogListingPlan,
  gogPricesUrl,
  type GogPartition,
} from "./plan";
import { GOG_HOT_CHECK_PREFIX } from "./pilot-window";

const HOUR_MS = 3_600_000;
const US: Region = { code: "us", currency: "USD" };

export const GOG_CANARY_ENTRY: PlanEntry = {
  key: "gog:canary:trending",
  url: "https://catalog.gog.com/v1/catalog?limit=100&order=desc%3Atrending&productType=in%3Agame&page=1&countryCode=US&currencyCode=USD&locale=en-US",
};

function parseKey(key: string): { partition: GogPartition; page: number } {
  const [store, , partition, page] = key.split(":");
  if (
    store !== "gog" ||
    !(GOG_PARTITIONS as readonly string[]).includes(partition) ||
    !/^\d+$/.test(page)
  ) {
    throw new Error(`not a gog listing key: ${key}`);
  }
  return { partition: partition as GogPartition, page: Number(page) };
}

/**
 * (GOG's own `pages` field is not used: it counts the at-most-10,000 visible results at the
 * request's limit.)
 */
function checkCardinality(
  parsed: { total: number; offers: unknown[]; rejected: unknown[] },
  page: number,
): void {
  const products = parsed.offers.length + parsed.rejected.length;
  const pages = Math.ceil(parsed.total / GOG_PAGE_SIZE);
  const expected =
    page < pages ? GOG_PAGE_SIZE : page === pages ? parsed.total - GOG_PAGE_SIZE * (pages - 1) : 0;
  if (products !== expected) throw new FetchFailure("gog catalog: short_page", false);
}

export async function gogCanary(
  read: (entry: PlanEntry) => Promise<string>,
): Promise<CanaryResult> {
  const listing = parseGogCatalogPage(await read(GOG_CANARY_ENTRY), US);
  const failures: string[] = [];
  const priced = listing.offers.filter((offer) => offer.status === "priced");
  if (priced.length < 50) failures.push(`only ${priced.length} priced games on the trending page`);
  if (listing.rejected.length > 0)
    failures.push(`${listing.rejected.length} rejected (${listing.rejected[0].reason})`);
  if (priced.length === 0) return { failures, storeCalls: 1, productsChecked: 0 };

  const pricesEntry = {
    key: "gog:canary:prices",
    url: gogPricesUrl(
      US,
      priced.map((offer) => offer.productId),
    ),
  };
  const api = parseGogPrices(await read(pricesEntry), US);
  for (const offer of priced) {
    const other = api.get(offer.productId);
    if (other === undefined) {
      failures.push(`${offer.productId}: missing from the price API`);
    } else if (other.initialMinor !== offer.initialMinor || other.finalMinor !== offer.finalMinor) {
      failures.push(
        `${offer.productId}: listing ${offer.initialMinor}/${offer.finalMinor}, price API ${other.initialMinor}/${other.finalMinor}`,
      );
    }
  }
  return { failures, storeCalls: 2, productsChecked: priced.length };
}

export const gogAdapter: ListingAdapter = {
  store: "gog",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: GOG_REGIONS,
  productIdPattern: /^\d{1,15}$/,
  productUrl: (_productId, _region, slug) =>
    slug && GOG_SLUG.test(slug)
      ? `https://www.gog.com/en/game/${slug}`
      : "https://www.gog.com/en/games",
  sweepEveryMs: 6 * HOUR_MS,
  detailKeyPrefix: GOG_HOT_CHECK_PREFIX,
  listingPlan: gogListingPlan,
  listingPage(entry, region) {
    const parts = entry.key.split(":");
    if (parts.length !== 4 || parts[0] !== "gog" || parts[1] !== region.code) return;
    if (!(GOG_PARTITIONS as readonly string[]).includes(parts[2]) || !/^\d+$/.test(parts[3]))
      return;
    const partition = parts[2] as GogPartition;
    const page = Number(parts[3]);
    if (page < 1 || entry.key !== gogListingKey(region, partition, page)) return;
    return { prefix: `gog:${region.code}:${partition}:`, suffix: "", first: 1, position: page };
  },
  detailsPerPage: 2,
  detailRequest(productId, region, meta) {
    if (!meta?.slug || !GOG_SLUG.test(meta.slug)) throw new Error("Missing GOG product slug");
    return {
      key: `gog:${region.code}:promo:${productId}`,
      url: this.productUrl(productId, region.code, meta.slug),
      init: { headers: { Accept: "text/html" } },
    };
  },
  parseDetail(body, region, entry) {
    const offer = entry.gogPromo?.offer;
    if (
      !offer ||
      offer.currency !== region.currency ||
      entry.key !== `gog:${region.code}:promo:${offer.productId}`
    )
      throw new FetchFailure("gog promo: invalid offer", false);
    const saleEndsAt = parseGogPromoEnd(body);
    if (saleEndsAt === null && !/cardProductPromoEndDate\s*=\s*null\b/.test(body))
      throw new FetchFailure("gog promo: missing or malformed date", false);
    return { offers: [{ ...offer, saleEndsAt }], rejected: [] };
  },
  parseListing: (body, region, entry) => {
    const parsed = parseGogCatalogPage(body, region);
    const { partition, page } = parseKey(entry.key);
    checkCardinality(parsed, page);
    if (page !== 1) return parsed;
    const next = gogFollowUpPages(region, partition, parsed.total);
    return { ...parsed, next, listingLast: next.length + 1 };
  },
  canary: gogCanary,
};

export function gogPromoDetail(
  region: Region,
  { meta, ...offer }: PricedOffer,
  listedAt: number,
  slug: string,
): PlanEntry | undefined {
  if (!GOG_SLUG.test(slug) || (region.code === "us" && meta?.slug && meta.slug !== slug)) return;
  const entry = gogAdapter.detailRequest!(offer.productId, region, { slug });
  return { ...entry, gogPromo: { offer, listedAt, slug } };
}

// Only revisit existing offers whose discount changed. A regular price already clears
// the date in the catalog parser. Resolve all candidate slugs in one indexed read.
export async function gogPromoDetails(
  db: D1Database,
  region: Region,
  offers: Offer[],
  listedAt: number,
) {
  const sales = offers.filter(
    (o): o is PricedOffer => o.status === "priced" && o.discountPercent > 0,
  );
  type Prior = {
    product_id: string;
    discount_percent: number;
    state_key: string;
    changed_at: number;
    slug: string;
  };
  const details: PlanEntry[] = [];
  const prior = new Map<string, Prior>();
  if (!sales.length) return { details, prior };
  const { results } = await db
    .prepare(`SELECT p.product_id, p.discount_percent, p.state_key, p.changed_at, s.slug
    FROM json_each(?2) ids CROSS JOIN price_current p CROSS JOIN store_product_slug s USING (store, product_id)
    WHERE p.store = 'gog' AND p.region = ?1 AND p.status = 'priced'
      AND p.product_id = ids.value`)
    .bind(region.code, JSON.stringify(sales.map((o) => o.productId)))
    .all<Prior>();
  for (const row of results) prior.set(row.product_id, row);
  for (const offer of sales) {
    const row = prior.get(offer.productId);
    if (!row || row.discount_percent === offer.discountPercent) continue;
    const detail = gogPromoDetail(region, offer, listedAt, row.slug);
    if (detail) details.push(detail);
  }
  return { details, prior };
}
