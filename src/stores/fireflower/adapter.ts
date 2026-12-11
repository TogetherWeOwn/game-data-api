import { decimalTextToMinor } from "../../prices/money";
import type { ListingAdapter, ListingParse, Offer, PlanEntry, Region } from "../../prices/types";
import {
  classifyJson,
  editionFromTitle,
  HOUR_MS,
  isRecord,
  parseJson,
  pricedOffer,
} from "../shared";

const ORIGIN = "https://fireflowergames.com";
const API = `${ORIGIN}/api/v2/storefront/products`;
const EU = { code: "eu", currency: "EUR" };
const PRODUCT_ID = /^[a-z0-9][a-z0-9-]{0,199}$/;
const PAGE_SIZE = 24;
const MAX_PAGES = 30;

const pageEntry = (page = 1): PlanEntry => ({
  key: `fireflower:eu:page:${page}`,
  url: `${API}?page=${page}&per_page=${PAGE_SIZE}`,
});

function product(record: unknown, region: Region): Offer | { productId: string; reason: string } {
  const attrs = isRecord(record) && record.type === "product" ? record.attributes : undefined;
  const id = isRecord(attrs) ? attrs.slug : undefined;
  if (!isRecord(attrs) || typeof id !== "string" || !PRODUCT_ID.test(id)) {
    return { productId: "*", reason: "missing product slug" };
  }
  const fail = (reason: string) => ({ productId: id, reason });
  if (typeof attrs.name !== "string" || attrs.name.trim() === "") return fail("missing name");
  if (attrs.currency !== region.currency) return fail("unexpected currency");
  const title = attrs.name.trim();
  const edition = editionFromTitle(title);
  const meta = { title, ...(edition === undefined ? {} : { edition }) };
  if (
    [attrs.available, attrs.purchasable, attrs.in_stock].some((value) => typeof value !== "boolean")
  )
    return fail("invalid availability");
  if (!attrs.available || !attrs.purchasable || !attrs.in_stock)
    return { productId: id, status: "unavailable", meta };
  const final =
    typeof attrs.price === "string" ? decimalTextToMinor(attrs.price, region.currency) : null;
  const compare =
    attrs.compare_at_price === null
      ? 0
      : typeof attrs.compare_at_price === "string"
        ? decimalTextToMinor(attrs.compare_at_price, region.currency)
        : null;
  if (final === null || compare === null) return fail("invalid price or compare-at price");
  if (compare !== 0 && compare < final) return fail("compare-at price below the public price");
  const offer = pricedOffer(
    id,
    region.currency,
    (compare || final) / 100,
    compare > final ? { major: final / 100 } : null,
    meta,
  );
  return typeof offer === "string" ? fail(offer) : offer;
}

export function parseFireFlowerPage(body: string, region: Region, entry: PlanEntry): ListingParse {
  const page = Number(entry.key.split(":").at(-1));
  const result = parseJson(body);
  const fail = (reason: string): ListingParse => ({
    offers: [],
    rejected: [{ productId: "*", reason }],
  });
  if (
    !isRecord(result) ||
    !Array.isArray(result.data) ||
    !isRecord(result.meta) ||
    !isRecord(result.links)
  ) {
    return fail("missing Spree product listing");
  }
  const { count, total_count: total, total_pages: pages } = result.meta;
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    typeof pages !== "number" ||
    pages !== Math.ceil(total / PAGE_SIZE) ||
    pages > MAX_PAGES ||
    count !== result.data.length ||
    count !== Math.max(0, Math.min(PAGE_SIZE, total - (page - 1) * PAGE_SIZE)) ||
    result.links.self !== entry.url
  ) {
    return fail("inconsistent results or pagination");
  }
  const next = page < pages ? pageEntry(page + 1) : null;
  if (next !== null && result.links.next !== next.url) return fail("unexpected next page");
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const seen = new Set<string>();
  for (const row of result.data) {
    const offer = product(row, region);
    if ("reason" in offer) rejected.push(offer);
    else if (seen.has(offer.productId))
      rejected.push({ productId: offer.productId, reason: "duplicate product" });
    else {
      seen.add(offer.productId);
      offers.push(offer);
    }
  }
  return { offers, rejected, ...(page === 1 && { total }), next: next === null ? [] : [next] };
}

/** FireFlower's public Spree API responds to page-read's plain tier. */
export const fireFlowerAdapter: ListingAdapter = {
  store: "fireflower",
  mode: "listing",
  route: "store_api",
  fetchStep: "home_proxy",
  priceFetchStep: "direct",
  apiSellable: true,
  regions: [EU],
  productIdPattern: PRODUCT_ID,
  productUrl: (id) => `${ORIGIN}/products/${id}`,
  classify: classifyJson,
  listingPlan: () => [pageEntry()],
  parseListing: parseFireFlowerPage,
  sweepEveryMs: 12 * HOUR_MS,
  async canary(read) {
    const first = pageEntry();
    const listing = parseFireFlowerPage(await read(first), EU, first);
    const failures = listing.rejected.map(({ productId, reason }) => `${productId}: ${reason}`);
    const priced = listing.offers
      .filter((offer) => offer.status === "priced")
      .filter((offer) => offer.finalMinor > 0);
    if ((listing.total ?? 0) < 150 || priced.length < 10)
      failures.push("too few FireFlower products");
    const sample = priced.find((offer) => offer.initialMinor !== offer.finalMinor) ?? priced.at(0);
    if (sample === undefined)
      return { failures, storeCalls: 1, productsChecked: listing.offers.length };
    const detail = parseJson(
      await read({
        key: `fireflower:eu:product:${sample.productId}`,
        url: `${API}/${sample.productId}`,
      }),
    );
    const own = product(isRecord(detail) ? detail.data : undefined, EU);
    if (
      "reason" in own ||
      own.productId !== sample.productId ||
      own.status !== "priced" ||
      own.initialMinor !== sample.initialMinor ||
      own.finalMinor !== sample.finalMinor
    ) {
      failures.push(`${sample.productId}: Spree list and product prices disagree`);
    }
    return { failures, storeCalls: 2, productsChecked: listing.offers.length + 1 };
  },
  catalogHint(productId, meta) {
    if (
      meta?.title === undefined ||
      /\b(?:demo|prologue|soundtrack|bundle|DLC)\b/i.test(meta.title)
    )
      return null;
    return { productId, title: meta.title, edition: meta.edition, exactTitle: true };
  },
};
