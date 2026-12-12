import type {
  CanaryResult,
  ListingAdapter,
  ListingParse,
  PlanEntry,
  PricedOffer,
  Region,
} from "../../prices/types";
import { classifyJson, HOUR_MS, isRecord, parseJson } from "../shared";
import { fortunaOffer, parseFortunaIndex, parseFortunaPrices } from "./parse";
import {
  FORTUNA_PRODUCT_ID,
  FORTUNA_REGIONS,
  fortunaEntryKind,
  fortunaIndexEntry,
  fortunaProductPriceEntry,
  fortunaProductUrl,
} from "./plan";

const CANARY_MIN_INDEXED = 300;
const CANARY_MIN_PRICED = 50;
const CANARY_MIN_ANSWERED_SHARE = 0.8;

export async function fortunaCanary(
  read: (entry: PlanEntry) => Promise<string>,
): Promise<CanaryResult> {
  const us = FORTUNA_REGIONS[0];
  const failures: string[] = [];
  const index = parseFortunaIndex(await read(fortunaIndexEntry(us)), us, fortunaIndexEntry(us));
  const batch = index.next?.find((entry) => fortunaEntryKind(entry.key).kind === "prices");
  if (index.listed === undefined || index.listed < CANARY_MIN_INDEXED)
    failures.push(`only ${String(index.listed)} products indexed`);
  if (index.rejected.length > 0)
    failures.push(`index: ${index.rejected.length} rejected: ${index.rejected[0].reason}`);
  if (batch === undefined)
    return { failures: [...failures, "no titles to price"], storeCalls: 1, productsChecked: 0 };

  const prices = parseFortunaPrices(await read(batch), us, batch);
  const priced = prices.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced products in the first batch`);
  const asked = Object.keys(batch.known ?? {}).length;
  const missing =
    prices.offers.filter((offer) => offer.status === "unavailable").length +
    prices.rejected.filter((entry) => entry.reason === "batch answered empty").length;
  const answered = asked - missing;
  if (answered < CANARY_MIN_ANSWERED_SHARE * asked)
    failures.push(`the first batch answered ${answered} of ${asked} titles`);
  if (prices.rejected.length > 0)
    failures.push(`batch: ${prices.rejected.length} rejected: ${prices.rejected[0].reason}`);
  const sample = priced.find((offer) => offer.finalMinor < offer.initialMinor) ?? priced[0];
  if (sample === undefined)
    return { failures, storeCalls: 2, productsChecked: prices.offers.length };

  const own = parseJson(await read(fortunaProductPriceEntry(us, sample.productId)));
  const product = { id: sample.productId };
  const offer = isRecord(own) ? fortunaOffer(own, product, us) : "unreadable product price";
  if (typeof offer === "string") failures.push(`${sample.productId} product price: ${offer}`);
  else if (offer.initialMinor !== sample.initialMinor || offer.finalMinor !== sample.finalMinor) {
    failures.push(
      `${sample.productId}: batch ${sample.finalMinor}/${sample.initialMinor}, product ${offer.finalMinor}/${offer.initialMinor}`,
    );
  }
  return {
    failures,
    storeCalls: 3,
    productsChecked: prices.offers.length + prices.rejected.length + 1,
  };
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = fortunaEntryKind(entry.key);
  if (kind.region !== region.code)
    throw new Error(`fortuna entry ${entry.key} read for region ${region.code}`);
  return kind.kind === "index"
    ? parseFortunaIndex(body, region, entry)
    : parseFortunaPrices(body, region, entry);
}

export const fortunaAdapter: ListingAdapter = {
  store: "fortuna",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  classify: classifyJson,
  apiSellable: true,
  regions: FORTUNA_REGIONS,
  productIdPattern: FORTUNA_PRODUCT_ID,
  productUrl: (productId) => fortunaProductUrl(productId),
  listingPlan: (region) => [fortunaIndexEntry(region)],
  parseListing,
  sweepEveryMs: 6 * HOUR_MS,
  canary: fortunaCanary,
  catalogHint(productId, meta) {
    if (meta === undefined) return null;
    if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined)
      return { productId };
    return { productId, title: meta.title, edition: meta.edition };
  },
};
