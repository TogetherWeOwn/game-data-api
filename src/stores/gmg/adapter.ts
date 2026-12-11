import {
  FetchFailure,
  type CanaryResult,
  type ListingAdapter,
  type PlanEntry,
  type ResponseClass,
} from "../../prices/types";
import { gmgProductPageData, parseGmgProductPage, parseGmgSlice } from "./parse";
import {
  GMG_PRODUCT_ID,
  GMG_REGIONS,
  gmgDetailEntry,
  gmgListingPlan,
  gmgProductUrl,
  gmgSliceEntry,
} from "./plan";

const HOUR_MS = 3_600_000;
export const GMG_CANARY_ENTRY: PlanEntry = gmgSliceEntry(GMG_REGIONS[0], 58_000, 60_000);
const MIN_PRICED = 200;
const CANARY_PAGE_TRIES = 3;
const CANARY_SLOT_MS = 6 * 3_600_000;
export const GMG_DETAILS_PER_SLICE = 12;

/** The store's Algolia index answers the Worker; product pages only the home line. */
export function gmgReadsDirectly(entry: PlanEntry): boolean {
  try {
    return new URL(entry.url).hostname.endsWith(".algolia.net");
  } catch {
    return false;
  }
}

export function classifyGmg(response: { status: number; body: string }): ResponseClass {
  const { status, body } = response;
  const json = body.trimStart().startsWith("{");
  if (status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400))
    return "blocked";
  if (status === 200) return json || gmgProductPageData(body) !== null ? "ok" : "blocked";
  if ((status === 404 || status === 410) && !json) return "empty";
  return "broken";
}

export async function gmgCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const region = GMG_REGIONS[0];
  const slice = parseGmgSlice(await read(GMG_CANARY_ENTRY), region, GMG_CANARY_ENTRY);
  let storeCalls = 1;
  const failures: string[] = [];
  if (slice.next !== undefined)
    failures.push("canary slice is over the hit cap or its count is estimated");
  if (slice.rejected.length > 0)
    failures.push(`${slice.rejected.length} rejected: ${slice.rejected[0].reason}`);
  const priced = slice.offers
    .filter((offer) => offer.status === "priced")
    .map((offer) => offer.productId)
    .sort();
  if (slice.next === undefined && priced.length < MIN_PRICED)
    failures.push(`only ${priced.length} priced products in the canary slice`);
  let validated = false;
  const pageFailures: string[] = [];
  const start = priced.length === 0 ? 0 : Math.floor(now / CANARY_SLOT_MS) % priced.length;
  const sample = [...priced.slice(start), ...priced.slice(0, start)].slice(0, CANARY_PAGE_TRIES);
  for (const productId of sample) {
    const entry = gmgDetailEntry(productId, region);
    storeCalls += 1;
    let body: string;
    try {
      body = await read(entry);
    } catch (error) {
      if (error instanceof FetchFailure && error.signal.startsWith("canary_empty")) {
        pageFailures.push(`${productId}: page gone`);
        continue;
      }
      throw error;
    }
    const page = parseGmgProductPage(body, region, entry);
    const [offer] = page.offers;
    if (offer?.status === "priced" && offer.currency === region.currency) {
      validated = true;
      break;
    }
    pageFailures.push(
      `${productId}: ${page.rejected[0]?.reason ?? `page says ${offer?.status ?? "nothing"}`}`,
    );
  }
  if (!validated)
    failures.push(
      `no product page validated (${pageFailures.join("; ") || "no priced product to read"})`,
    );
  return {
    failures,
    storeCalls,
    productsChecked: slice.offers.length + slice.rejected.length + storeCalls - 1,
  };
}

export const gmgAdapter: ListingAdapter = {
  store: "gmg",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: GMG_REGIONS,
  sweepEveryMs: 6 * HOUR_MS,
  canary: gmgCanary,
  classify: classifyGmg,
  readsDirectly: gmgReadsDirectly,
  productIdPattern: GMG_PRODUCT_ID,
  productUrl: (productId) => gmgProductUrl(productId),
  listingPlan: gmgListingPlan,
  parseListing: parseGmgSlice,
  detailRequest: gmgDetailEntry,
  parseDetail: parseGmgProductPage,
  listingIsSignalOnly: true,
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if (meta.kind !== "game" && meta.kind !== "edition") return { productId };
    if (meta.steamAppId === undefined && meta.title === undefined) return null;
    return { productId, steamAppId: meta.steamAppId, title: meta.title, edition: meta.edition };
  },
  detailsPerPage: GMG_DETAILS_PER_SLICE,
};
