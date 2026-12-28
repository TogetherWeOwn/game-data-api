import type {
  CanaryResult,
  ListingAdapter,
  ListingParse,
  PlanEntry,
  PricedOffer,
  Region,
} from "../../prices/types";
import { selectByIdentity } from "../select";
import { classifyJson, HOUR_MS } from "../shared";
import { parseMuve, parseMuveListing } from "./parse";
import {
  MUVE_PRODUCT_ID,
  MUVE_REGIONS,
  muveEntryKind,
  muveListingEntry,
  muveProductUrl,
} from "./plan";

const CANARY_MIN_LISTED = 500;
const CANARY_MIN_PRICED = 40;

export async function muveCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const de = MUVE_REGIONS[0];
  const failures: string[] = [];
  const body = await read(muveListingEntry(de));
  const page = parseMuveListing(body, de, muveListingEntry(de), 1);
  if (page.listed === undefined || page.listed < CANARY_MIN_LISTED)
    failures.push(`only ${String(page.listed)} PC games in stock`);
  if (page.rejected.length > 0)
    failures.push(`listing: ${page.rejected.length} rejected: ${page.rejected[0].reason}`);
  const pricesEntry = page.next?.find((entry) => muveEntryKind(entry.key).kind === "prices");
  if (pricesEntry === undefined)
    return { failures: [...failures, "no products to price"], storeCalls: 1, productsChecked: 0 };

  const prices = parseMuve(await read(pricesEntry), de, pricesEntry, "prices", 1);
  const priced = prices.offers.filter((offer): offer is PricedOffer => offer.status === "priced");
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced products on page 1`);
  if (prices.rejected.length > 0)
    failures.push(`prices: ${prices.rejected.length} rejected: ${prices.rejected[0].reason}`);
  const compared = priced.flatMap((offer) => {
    const listed = selectByIdentity(
      page.shown ?? [],
      offer.productId,
      (row) => row.sku,
      (a, b) => a.minor === b.minor,
    );
    if (listed.kind === "ambiguous")
      failures.push(`${offer.productId}: conflicting listing prices`);
    return listed.kind === "match" ? [{ ...offer, listed: listed.value.minor }] : [];
  });
  if (compared.length < CANARY_MIN_PRICED)
    failures.push(`only ${compared.length} products comparable with their listing price`);
  const disagree = compared.filter((offer) => offer.listed !== offer.finalMinor);
  if (disagree.length > 0) {
    const first = disagree[0];
    failures.push(
      `${disagree.length} disagree, e.g. ${first.productId}: listed ${first.listed}, priced ${first.finalMinor}`,
    );
  }
  const ended = priced.find(
    (offer) => typeof offer.saleEndsAt === "number" && offer.saleEndsAt <= now,
  );
  if (ended)
    failures.push(`${ended.productId}: sale ended ${new Date(ended.saleEndsAt!).toISOString()}`);
  return {
    failures,
    storeCalls: 2,
    productsChecked: prices.offers.length + prices.rejected.length,
  };
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = muveEntryKind(entry.key);
  if (kind.region !== region.code)
    throw new Error(`muve entry ${entry.key} read for region ${region.code}`);
  return parseMuve(body, region, entry, kind.kind, kind.page);
}

export const muveAdapter: ListingAdapter = {
  store: "muve",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  classify: classifyJson,
  apiSellable: true,
  regions: MUVE_REGIONS,
  productIdPattern: MUVE_PRODUCT_ID,
  productUrl: muveProductUrl,
  listingPlan: (region) => [muveListingEntry(region)],
  parseListing,
  sweepEveryMs: 12 * HOUR_MS,
  canary: muveCanary,
  catalogHint(productId, meta) {
    if (meta?.title === undefined) return null;
    return { productId, title: meta.title };
  },
};
