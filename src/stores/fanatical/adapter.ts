import type { EntryAuthorizer } from "../../prices/listing";
import type {
  CanaryResult,
  ListingAdapter,
  ListingParse,
  PlanEntry,
  Region,
  ResponseClass,
} from "../../prices/types";
import {
  parseHits,
  parseKeyEntry,
  parseKeyResponse,
  parseQueries,
  type FanaticalKey,
} from "./parse";
import {
  FANATICAL_PRODUCT_ID,
  FANATICAL_QUERIES_URL,
  FANATICAL_REGIONS,
  entryKind,
  fanaticalProductUrl,
  keyEntry,
  queryEntries,
} from "./plan";

const HOUR_MS = 3_600_000;

export const FANATICAL_SWEEP_EVERY_MS = 6 * HOUR_MS;
export const FANATICAL_HOT_SWEEP_EVERY_MS = 3 * HOUR_MS;

const CANARY_MIN_PRICED = 50;
const CANARY_MIN_ON_SALE = 1000;
const KEY_MIN_REMAINING_MS = 30_000;

function regionOf(code: string): Region {
  const region = FANATICAL_REGIONS.find((candidate) => candidate.code === code);
  if (region === undefined) throw new Error(`not a fanatical region: ${code}`);
  return region;
}

export function fanaticalEntryAuthorizer(now: () => number): EntryAuthorizer {
  let credential: FanaticalKey | undefined;
  return async (entry, read) => {
    if (entry.url !== FANATICAL_QUERIES_URL) return entry;
    if (credential === undefined || credential.validUntil <= now() + KEY_MIN_REMAINING_MS) {
      const body = await read(keyEntry(regionOf("us"), "hot"));
      if (body === null) throw new Error("fanatical key response is empty");
      credential = parseKeyResponse(body);
      if (credential.validUntil <= now() + KEY_MIN_REMAINING_MS) {
        throw new Error("fanatical key response expires too soon");
      }
    }
    return {
      ...entry,
      init: {
        ...entry.init,
        headers: { ...entry.init?.headers, "x-algolia-api-key": credential.key },
      },
    };
  };
}

export async function fanaticalCanary(
  read: (entry: PlanEntry) => Promise<string>,
  now: number,
): Promise<CanaryResult> {
  const us = regionOf("us");
  const [entry] = queryEntries(us, "hot", [{ lo: 0, hi: 4_102_444_800, page: 0 }]);
  const request = await fanaticalEntryAuthorizer(() => now)(
    { ...entry, key: "fanatical:us:hot:canary" },
    read,
  );
  const { results } = JSON.parse(await read(request)) as {
    results?: { hits?: unknown; nbHits?: unknown }[];
  };
  const result = results?.[0];
  const failures: string[] = [];
  if (result === undefined) return { failures: ["no result"], storeCalls: 2, productsChecked: 0 };
  const parsed = parseHits(result.hits, us);
  const priced = parsed.offers.filter((offer) => offer.status === "priced");
  if (typeof result.nbHits !== "number" || result.nbHits < CANARY_MIN_ON_SALE) {
    failures.push(`only ${String(result.nbHits)} on-sale products in the US index`);
  }
  if (priced.length < CANARY_MIN_PRICED)
    failures.push(`only ${priced.length} priced on-sale products on page 1`);
  if (parsed.rejected.length > 0)
    failures.push(`${parsed.rejected.length} rejected: ${parsed.rejected[0].reason}`);
  for (const offer of priced) {
    if (
      offer.finalMinor < offer.initialMinor &&
      typeof offer.saleEndsAt === "number" &&
      offer.saleEndsAt <= now
    ) {
      failures.push(`${offer.productId}: sale ended ${new Date(offer.saleEndsAt).toISOString()}`);
      break;
    }
  }
  return {
    failures,
    storeCalls: 2,
    productsChecked: parsed.offers.length + parsed.rejected.length,
  };
}

/**
 * Algolia answers an expired or wrong key with a 403 JSON message: the read is lost (`broken`),
 * the store is not blocked. Fanatical's own block is a 403 "Request blocked" or a challenge page.
 */
export function classifyFanatical(response: {
  status: number;
  location: string | null;
  body: string;
}): ResponseClass {
  const json = response.body.trimStart().startsWith("{");
  if (response.status === 200) return json ? "ok" : "blocked";
  if (
    response.status === 403 &&
    json &&
    /api key|validuntil|not enough rights/i.test(response.body)
  )
    return "broken";
  if (response.status === 400 && json) return "broken";
  return "blocked";
}

function parseListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const kind = entryKind(entry.key);
  if (kind.region !== region.code)
    throw new Error(`fanatical entry ${entry.key} read for region ${region.code}`);
  return kind.isKey ? parseKeyEntry(body, region, kind.sweep) : parseQueries(body, region, entry);
}

export const fanaticalAdapter: ListingAdapter = {
  store: "fanatical",
  mode: "listing",
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  regions: FANATICAL_REGIONS,
  productIdPattern: FANATICAL_PRODUCT_ID,
  productUrl: (productId) => fanaticalProductUrl(productId),
  classify: classifyFanatical,
  listingPlan: (region) => queryEntries(region, "full"),
  parseListing,
  sweepEveryMs: FANATICAL_SWEEP_EVERY_MS,
  hotListingPlan: (region) => queryEntries(region, "hot"),
  hotSweepEveryMs: FANATICAL_HOT_SWEEP_EVERY_MS,
  canary: fanaticalCanary,
};
