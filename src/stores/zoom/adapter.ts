import type { CanaryResult, ListingAdapter, PlanEntry, PricedOffer } from "../../prices/types";
import { classifyJson, HOUR_MS } from "../shared";
import { parseZoomList, parseZoomProduct } from "./parse";
import {
  ZOOM_LISTS,
  ZOOM_PRODUCT_ID,
  ZOOM_REGIONS,
  zoomListEntry,
  zoomProductEntry,
  zoomProductUrl,
} from "./plan";

const CANARY_LIST = "sale_twelfth";
const CANARY_MIN_PRICED = 100;
const CANARY_PRODUCTS = 2;

export async function zoomCanary(
  read: (entry: PlanEntry) => Promise<string>,
): Promise<CanaryResult> {
  const us = ZOOM_REGIONS[0];
  const failures: string[] = [];
  const list = parseZoomList(
    await read(zoomListEntry(us, CANARY_LIST)),
    us,
    zoomListEntry(us, CANARY_LIST),
  );
  const priced = list.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced products on ${CANARY_LIST}`);
  if (list.rejected.length > 0)
    failures.push(`${list.rejected.length} rejected: ${list.rejected[0].reason}`);
  const samples = [
    ...new Set([...priced.filter((offer) => offer.finalMinor < offer.initialMinor), ...priced]),
  ].slice(0, CANARY_PRODUCTS);
  for (const sample of samples) {
    const own = parseZoomProduct(await read(zoomProductEntry(us, sample.productId)), us);
    if (typeof own === "string") failures.push(`${sample.productId} product: ${own}`);
    else if (own.productId !== sample.productId)
      failures.push(`${sample.productId} product: answered for ${own.productId}`);
    else if (own.status !== "priced") failures.push(`${sample.productId} product: ${own.status}`);
    else if (own.initialMinor !== sample.initialMinor || own.finalMinor !== sample.finalMinor) {
      failures.push(
        `${sample.productId}: card ${sample.finalMinor}/${sample.initialMinor}, product ${own.finalMinor}/${own.initialMinor}`,
      );
    }
  }
  return {
    failures,
    storeCalls: 1 + samples.length,
    productsChecked: list.offers.length + list.rejected.length,
  };
}

export const zoomAdapter: ListingAdapter = {
  store: "zoom",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  classify: classifyJson,
  apiSellable: true,
  regions: ZOOM_REGIONS,
  productIdPattern: ZOOM_PRODUCT_ID,
  productUrl: (productId) => zoomProductUrl(productId),
  listingPlan: (region) => ZOOM_LISTS.map((list) => zoomListEntry(region, list)),
  parseListing: parseZoomList,
  sweepEveryMs: 6 * HOUR_MS,
  canary: zoomCanary,
  catalogHint(productId, meta) {
    if (meta?.title === undefined) return null;
    return { productId, title: meta.title };
  },
};
